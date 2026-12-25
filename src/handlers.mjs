// RPC handler support for LegyMock (CONFIG-DESIGN.md): service-name
// resolution from the request path, upstream (real legy) target
// resolution + forwarding, and the plain-struct <-> thrift conversions
// ctx.legy() needs (args replacement re-encode, upstream response
// decode into an RpcResult). Everything here works in the fid-keyed
// plain / RpcResult forms; the typed (field-name-keyed) handler form
// is converted to and from these by src/typed.mjs in the dispatch
// (src/server.mjs), so ctx.legy({ args }) name-keyed replacement
// arrives here already fid-keyed.
//
// The handler registry and chain live on LegyMock (src/server.mjs);
// this module is the stateless helpers around them.

import http from "node:http";
import https from "node:https";
import { decodeThriftTree, encodeThriftTree } from "./codec-thrift.mjs";

/** @typedef {import("./types.mjs").NestedArray} NestedArray */
/** @typedef {import("./types.mjs").ThriftStruct} ThriftStruct */
/** @typedef {import("./types.mjs").RpcResult} RpcResult */
/** @typedef {import("./types.mjs").UpstreamOptions} UpstreamOptions */

// Service name -> RPC paths. The service is decided by path, not by
// method name (sendMessage exists on both Talk and Square). Auth
// covers the QR login paths (/acct/lgn/sq/v1, /acct/lp/lgn/sq/v1; any
// /acct/ prefix, see serviceForPath) and the email-login paths
// (/api/v3p/rs, /api/v4p/rs, /api/v3/TalkService.do) that #rpc's
// login cases answer on. compact is listed for completeness of the
// table; /CA5//ECA5 are a non-thrift binary format and are not
// dispatched to handlers (see #compactMessage in server.mjs).
export const SERVICE_PATHS = Object.freeze({
	talk: Object.freeze(["/S4"]),
	square: Object.freeze(["/SQ1"]),
	sync: Object.freeze(["/SYNC4"]),
	poll: Object.freeze(["/P4"]),
	channel: Object.freeze(["/CH4"]),
	shop: Object.freeze(["/TSHOP4"]),
	bot: Object.freeze(["/BP1"]),
	liff: Object.freeze(["/LIFF1"]),
	auth: Object.freeze([
		"/acct/lgn/sq/v1",
		"/acct/lp/lgn/sq/v1",
		"/api/v3p/rs",
		"/api/v4p/rs",
		"/api/v3/TalkService.do",
	]),
	compact: Object.freeze(["/CA5", "/ECA5"]),
});

/** Path -> service name, the reverse of SERVICE_PATHS.
 * @type {Readonly<Record<string, string>>} */
export const SERVICE_FOR_PATH = Object.freeze(
	Object.fromEntries(
		Object.entries(SERVICE_PATHS).flatMap(([service, paths]) =>
			paths.map((path) => [path, service]),
		),
	),
);

/**
 * Service name for an RPC path. Paths outside SERVICE_PATHS get a
 * mechanical name from the first path segment ("/EXT/auth/..." ->
 * "ext", "/S3" -> "s3"), so a handler key simply never matches unless
 * the user registers that mechanical name on purpose.
 * @param {string} path @returns {string}
 */
export function serviceForPath(path) {
	const pathname = String(path ?? "").split("?")[0];
	const known = SERVICE_FOR_PATH[pathname];
	if (known) return known;
	// Login endpoints live under /acct/ (QR login and its long-poll
	// variant today); treat the whole prefix as auth.
	if (pathname.startsWith("/acct/")) return "auth";
	const segment = pathname.split("/").filter(Boolean)[0] ?? "";
	const mechanical = segment.toLowerCase().replace(/[^a-z0-9]/g, "");
	return mechanical || "unknown";
}

/**
 * Handler key forms: "*" (all RPCs), "service.*" (one service), or
 * "service.method" (exact). Anything else is rejected at registration
 * instead of silently never matching.
 * @param {string} key @returns {void}
 */
export function assertHandlerKey(key) {
	if (key === "*") return;
	if (typeof key !== "string" || !/^[^.*\s]+\.(\*|[^.*\s]+)$/.test(key)) {
		throw new TypeError(
			`mock.on: key must be "*", "service.*" or "service.method", got ${JSON.stringify(key)}`,
		);
	}
}

/** @param {string} key @param {string} service @param {string} method
 * @returns {boolean} */
export function handlerKeyMatches(key, service, method) {
	return key === "*" || key === `${service}.*` || key === `${service}.${method}`;
}

// ---------- upstream target resolution ----------

export const DEFAULT_UPSTREAM_HOST = "legy-jp.line-apps.com";
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;

/**
 * Resolved ctx.legy() destination.
 * @typedef {object} UpstreamTarget
 * @property {"http" | "https"} protocol
 * @property {string} host
 * @property {number} port
 * @property {boolean} insecure skip TLS verification (https only)
 * @property {number} timeoutMs
 * @property {string} [hostHeader] Host header to send; defaults to
 *   host[:port]. Set when the target came from the proxy's original
 *   Host header, so the upstream sees the name the client used.
 */

/** @param {string} hostname @returns {boolean} */
export function isLoopbackHost(hostname) {
	const host = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
	return host === "localhost" || host.endsWith(".localhost")
		|| host === "::1" || host === "0.0.0.0" || host.startsWith("127.");
}

/**
 * Split a Host header value into hostname/port. Returns null when the
 * value is missing or unparseable.
 * @param {string | string[] | undefined} value
 * @returns {{ hostname: string, port?: number } | null}
 */
function parseHostHeader(value) {
	const raw = (Array.isArray(value) ? value[0] : value)?.trim();
	if (!raw) return null;
	try {
		const url = new URL(`http://${raw}`);
		return {
			hostname: url.hostname,
			port: url.port ? Number(url.port) : undefined,
		};
	} catch {
		return null;
	}
}

/**
 * Where ctx.legy() forwards, in priority order:
 * 1. explicit createLegyMock({ upstream }) (missing fields fall back
 *    to https / legy-jp.line-apps.com / the protocol's default port),
 * 2. the original Host header the proxy put on the mock-bound request
 *    (proxy forwards mock flows with host: "<original host>:<port>";
 *    a loopback Host means a direct local client, not the proxy, and
 *    is ignored), always https as the original flow was TLS,
 * 3. https://legy-jp.line-apps.com:443.
 * @param {UpstreamOptions | undefined} upstream
 * @param {string | string[] | undefined} hostHeader
 * @returns {UpstreamTarget}
 */
export function resolveUpstreamTarget(upstream, hostHeader) {
	if (upstream) {
		const protocol = upstream.protocol ?? "https";
		return {
			protocol,
			host: upstream.host ?? DEFAULT_UPSTREAM_HOST,
			port: upstream.port ?? (protocol === "https" ? 443 : 80),
			insecure: upstream.insecure ?? false,
			timeoutMs: upstream.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
		};
	}
	const original = parseHostHeader(hostHeader);
	if (original && !isLoopbackHost(original.hostname)) {
		return {
			protocol: "https",
			host: original.hostname,
			port: original.port ?? 443,
			insecure: false,
			timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
			hostHeader: Array.isArray(hostHeader) ? hostHeader[0] : hostHeader,
		};
	}
	return {
		protocol: "https",
		host: DEFAULT_UPSTREAM_HOST,
		port: 443,
		insecure: false,
		timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
	};
}

// Hop-by-hop / framing headers that must not be forwarded as-is;
// content-length is recomputed from the (possibly re-encoded) body
// and host from the target. x-legy-mock-forwarded is our own loop
// guard counter, set below.
const STRIPPED_HEADERS = new Set([
	"host",
	"content-length",
	"connection",
	"keep-alive",
	"proxy-connection",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"x-legy-mock-forwarded",
]);

/**
 * Forward one RPC request to the upstream and return its raw response.
 * Connection failure, timeout, and client abort all throw; there is
 * deliberately no fallback to the builtin mock (the handler decides).
 * @param {{ target: UpstreamTarget, path: string,
 *   headers: Record<string, string | string[] | undefined>,
 *   body: Buffer, signal?: AbortSignal }} input
 * @returns {Promise<{ status: number, body: Buffer }>}
 */
export function forwardToUpstream({ target, path, headers, body, signal }) {
	// Loop guard: two mocks defaulting to legy at each other (or a
	// proxy rule sending the forwarded flow back here) would recurse
	// forever. The counter rides an extra header the real legy
	// ignores; past the cap the forward throws instead.
	const forwarded = Number.parseInt(String(headers["x-legy-mock-forwarded"] ?? "0"), 10) || 0;
	if (forwarded >= 5) {
		return Promise.reject(new Error(
			"ctx.legy(): upstream forwarding loop suspected (x-legy-mock-forwarded >= 5)",
		));
	}
	/** @type {Record<string, string | string[]>} */
	const outHeaders = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (value === undefined || STRIPPED_HEADERS.has(name.toLowerCase())) continue;
		outHeaders[name] = value;
	}
	const defaultPort = target.protocol === "https" ? 443 : 80;
	const hostForHeader = target.host.includes(":") && !target.host.startsWith("[")
		? `[${target.host}]`
		: target.host;
	outHeaders.host = target.hostHeader
		?? (target.port === defaultPort ? hostForHeader : `${hostForHeader}:${target.port}`);
	outHeaders["content-length"] = String(body.length);
	outHeaders["x-legy-mock-forwarded"] = String(forwarded + 1);

	const lib = target.protocol === "https" ? https : http;
	return new Promise((resolve, reject) => {
		const abort = new AbortController();
		const timer = setTimeout(() => {
			abort.abort(new Error(
				`ctx.legy(): upstream timed out after ${target.timeoutMs}ms `
				+ `(${target.protocol}://${target.host}:${target.port}${path})`,
			));
		}, target.timeoutMs);
		timer.unref?.();
		const onClientAbort = () => abort.abort(signal?.reason);
		if (signal?.aborted) onClientAbort();
		else signal?.addEventListener("abort", onClientAbort, { once: true });
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onClientAbort);
		};
		const req = lib.request({
			protocol: `${target.protocol}:`,
			host: target.host,
			port: target.port,
			method: "POST",
			path,
			headers: outHeaders,
			signal: abort.signal,
			...(target.protocol === "https"
				? {
					// SNI only for DNS names; an IP literal target
					// (tests, pinned upstream) gets no servername.
					servername: isLoopbackHost(target.host)
						|| /^\d+\.\d+\.\d+\.\d+$/.test(target.host)
						|| target.host.includes(":")
						? undefined
						: target.host,
					rejectUnauthorized: !target.insecure,
				}
				: {}),
		}, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				cleanup();
				resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
			});
			res.on("error", (err) => {
				cleanup();
				reject(wrapForwardError(target, path, err, abort.signal));
			});
		});
		req.on("error", (err) => {
			cleanup();
			reject(wrapForwardError(target, path, err, abort.signal));
		});
		req.end(body);
	});
}

/** @param {UpstreamTarget} target @param {string} path @param {any} err
 * @param {AbortSignal} [signal] @returns {Error} */
function wrapForwardError(target, path, err, signal) {
	// Keep aborts recognizable: http collapses the abort reason into
	// a generic AbortError, so surface the reason itself (our
	// timeout message / the client-disconnect reason). Plain
	// connection failures get wrapped with the destination.
	// Headers/tokens are never included.
	if (signal?.aborted && signal.reason instanceof Error) return signal.reason;
	if (err?.name === "AbortError" || /timed out/.test(err?.message ?? "")) return err;
	return new Error(
		`ctx.legy(): upstream request failed `
		+ `(${target.protocol}://${target.host}:${target.port}${path}): ${err?.message ?? err}`,
		{ cause: err },
	);
}

// ---------- plain struct <-> thrift tree / NestedArray ----------
//
// ctx.args is a decoded struct (field-id-keyed plain object, types
// lost). Re-encoding replacement args for ctx.legy({ args }) recovers
// the wire types from the original request body used as a template:
// a field present in the original keeps its type (i64 stays i64, a
// map keeps its key/value types, ...); fields the handler added get
// an inferred type (boolean 2, integer 8, float 4, bigint 10,
// string/Buffer 11, array 15, numeric-keyed object 12 struct,
// other object 13 map).

const T = {
	BOOL: 2, BYTE: 3, DOUBLE: 4, I16: 6, I32: 8, I64: 10,
	STRING: 11, STRUCT: 12, MAP: 13, SET: 14, LIST: 15,
};

/** @param {any} value @returns {number | undefined} */
function inferType(value) {
	if (typeof value === "boolean") return T.BOOL;
	if (typeof value === "bigint") return T.I64;
	if (typeof value === "string" || Buffer.isBuffer(value) || value instanceof Uint8Array) {
		return T.STRING;
	}
	if (typeof value === "number") return Number.isInteger(value) ? T.I32 : T.DOUBLE;
	if (Array.isArray(value)) return T.LIST;
	if (value && typeof value === "object") {
		const keys = Object.keys(value);
		return keys.every((k) => /^-?\d+$/.test(k)) ? T.STRUCT : T.MAP;
	}
	return undefined;
}

/** @param {any} value @param {string} where @returns {number} */
function requireIntegerNumber(value, where) {
	if (typeof value === "bigint") return Number(value);
	if (typeof value === "number" && Number.isInteger(value)) return value;
	throw new TypeError(`ctx.legy({ args }): ${where} must be an integer, got ${typeof value}`);
}

/**
 * Convert one plain value to the codec-thrift tree value for `type`.
 * `template` is the original tree field (or list/map shape) at the
 * same position, when there is one.
 * @param {number} type @param {any} value @param {any} template
 * @param {string} where @returns {any}
 */
function plainToTreeValue(type, value, template, where) {
	switch (type) {
		case T.BOOL:
			if (typeof value !== "boolean") {
				throw new TypeError(`ctx.legy({ args }): ${where} must be a boolean`);
			}
			return value;
		case T.BYTE:
		case T.I16:
		case T.I32:
			return requireIntegerNumber(value, where);
		case T.I64:
			if (typeof value === "bigint") return value;
			return BigInt(requireIntegerNumber(value, where));
		case T.DOUBLE:
			if (typeof value !== "number" && typeof value !== "bigint") {
				throw new TypeError(`ctx.legy({ args }): ${where} must be a number`);
			}
			return Number(value);
		case T.STRING:
			if (typeof value === "string") return Buffer.from(value, "utf8");
			if (Buffer.isBuffer(value)) return Buffer.from(value);
			if (value instanceof Uint8Array) {
				return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			}
			throw new TypeError(`ctx.legy({ args }): ${where} must be a string or Buffer`);
		case T.STRUCT: {
			if (Array.isArray(value)) {
				// NestedArray form ([type, fid, value] tuples), as
				// handlers build for RpcResult fields.
				return value.map((tuple) => {
					if (!Array.isArray(tuple) || tuple.length < 3) {
						throw new TypeError(`ctx.legy({ args }): ${where} NestedArray entries must be [type, fid, value]`);
					}
					const [tupleType, fid, tupleValue] = tuple;
					return {
						fid,
						type: tupleType,
						value: nestedToTreeValue(tupleType, tupleValue, `${where}.${fid}`),
					};
				});
			}
			if (!value || typeof value !== "object") {
				throw new TypeError(`ctx.legy({ args }): ${where} must be a struct object`);
			}
			return plainToTreeFields(value, Array.isArray(template) ? template : undefined, where);
		}
		case T.LIST:
		case T.SET: {
			if (!Array.isArray(value)) {
				throw new TypeError(`ctx.legy({ args }): ${where} must be an array`);
			}
			const elemType = template?.elemType
				?? (value.length ? inferType(value[0]) : T.STRING);
			if (elemType === undefined) {
				throw new TypeError(`ctx.legy({ args }): cannot infer element type at ${where}`);
			}
			const elemTemplate = template?.items?.[0];
			return {
				elemType,
				items: value.map((item, i) =>
					plainToTreeValue(elemType, item, elemTemplate, `${where}[${i}]`)),
			};
		}
		case T.MAP: {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new TypeError(`ctx.legy({ args }): ${where} must be a map object`);
			}
			const entries = Object.entries(value);
			const keyType = template?.keyType
				?? (entries.every(([k]) => /^-?\d+$/.test(k)) && entries.length ? T.I32 : T.STRING);
			const valueType = template?.valueType
				?? (entries.length ? inferType(entries[0][1]) : T.STRING);
			if (valueType === undefined) {
				throw new TypeError(`ctx.legy({ args }): cannot infer map value type at ${where}`);
			}
			const valueTemplate = template?.entries?.[0]?.[1];
			return {
				keyType,
				valueType,
				entries: entries.map(([k, v]) => [
					plainToTreeValue(keyType, coerceMapKey(keyType, k, where), undefined, where),
					plainToTreeValue(valueType, v, valueTemplate, `${where}[${JSON.stringify(k)}]`),
				]),
			};
		}
		default:
			throw new TypeError(`ctx.legy({ args }): unsupported thrift type ${type} at ${where}`);
	}
}

/** NestedArray value (list/map tuple shapes) -> tree value.
 * @param {number} type @param {any} value @param {string} where @returns {any} */
function nestedToTreeValue(type, value, where) {
	if (type === T.LIST || type === T.SET) {
		const [elemType, items] = value ?? [];
		return {
			elemType,
			items: (items ?? []).map((item, i) =>
				nestedToTreeValue(elemType, item, `${where}[${i}]`)),
		};
	}
	if (type === T.MAP) {
		const [keyType, valueType, obj] = value ?? [];
		return {
			keyType,
			valueType,
			entries: Object.entries(obj ?? {}).map(([k, v]) => [
				plainToTreeValue(keyType, coerceMapKey(keyType, k, where), undefined, where),
				nestedToTreeValue(valueType, v, `${where}[${JSON.stringify(k)}]`),
			]),
		};
	}
	if (type === T.STRUCT) return plainToTreeValue(type, value, undefined, where);
	return plainToTreeValue(type, value, undefined, where);
}

/** @param {number} keyType @param {string} key @param {string} where @returns {any} */
function coerceMapKey(keyType, key, where) {
	switch (keyType) {
		case T.STRING: return key;
		case T.BOOL: return key === "true";
		case T.I64: return BigInt(key);
		case T.BYTE:
		case T.I16:
		case T.I32:
		case T.DOUBLE: {
			const n = Number(key);
			if (!Number.isFinite(n)) {
				throw new TypeError(`ctx.legy({ args }): map key ${JSON.stringify(key)} at ${where} is not numeric`);
			}
			return n;
		}
		default:
			throw new TypeError(`ctx.legy({ args }): unsupported map key type ${keyType} at ${where}`);
	}
}

/**
 * Plain struct object -> codec-thrift Field[], using the original
 * request's fields as the type template where fids line up.
 * @param {ThriftStruct} struct
 * @param {any[] | undefined} templateFields
 * @param {string} [where]
 * @returns {any[]}
 */
export function plainToTreeFields(struct, templateFields, where = "args") {
	if (!struct || typeof struct !== "object" || Array.isArray(struct)) {
		throw new TypeError(`ctx.legy({ args }): ${where} must be a field-id-keyed struct object`);
	}
	const fields = [];
	const entries = Object.entries(struct)
		.filter(([, value]) => value !== undefined && value !== null)
		.sort(([a], [b]) => Number(a) - Number(b));
	for (const [fidKey, value] of entries) {
		const fid = Number(fidKey);
		if (!Number.isInteger(fid)) {
			throw new TypeError(`ctx.legy({ args }): ${where} key ${JSON.stringify(fidKey)} is not a field id`);
		}
		const template = templateFields?.find((f) => f.fid === fid);
		const type = template?.type ?? inferType(value);
		if (type === undefined) {
			throw new TypeError(`ctx.legy({ args }): cannot infer thrift type at ${where}.${fid}`);
		}
		fields.push({
			fid,
			type,
			value: plainToTreeValue(type, value, template?.value, `${where}.${fid}`),
		});
	}
	return fields;
}

/**
 * Re-encode replacement args into a thrift message body, keeping the
 * original request's protocol/seqId and per-field wire types.
 * @param {{ name: string, protocol: number, args: ThriftStruct,
 *   originalBody?: Buffer }} input
 * @returns {Buffer}
 */
export function encodeArgsBody({ name, protocol, args, originalBody }) {
	const template = originalBody ? decodeThriftTree(originalBody) : null;
	return encodeThriftTree({
		name,
		protocol,
		messageType: 1,
		seqId: template?.seqId ?? 0,
		fields: plainToTreeFields(args, template?.fields),
	});
}

/** Buffer -> utf8 string when valid, else the Buffer (same rule as
 * src/thrift.mjs decoding). @param {Buffer} buf @returns {string | Buffer} */
function binaryOrString(buf) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return Buffer.from(buf);
	}
}

/** Tree value -> NestedArray value for `type`.
 * @param {number} type @param {any} value @returns {any} */
function treeValueToNested(type, value) {
	switch (type) {
		case T.STRING:
			return binaryOrString(value);
		case T.I64:
			return value >= BigInt(Number.MIN_SAFE_INTEGER)
				&& value <= BigInt(Number.MAX_SAFE_INTEGER)
				? Number(value)
				: value;
		case T.STRUCT:
			return treeFieldsToNestedArray(value);
		case T.LIST:
		case T.SET:
			return [value.elemType, value.items.map((item) =>
				treeValueToNested(value.elemType, item))];
		case T.MAP: {
			// An empty compact map carries no key/value types on the
			// wire (decoded as 0/0); normalize so the NestedArray
			// re-encodes cleanly in either protocol.
			const keyType = value.keyType || T.STRING;
			const valueType = value.valueType || T.STRING;
			const obj = {};
			for (const [k, v] of value.entries) {
				obj[String(treeValueToNested(keyType, k))] =
					treeValueToNested(valueType, v);
			}
			return [keyType, valueType, obj];
		}
		default:
			return value;
	}
}

/** Codec-thrift Field[] -> NestedArray (handler-facing result form).
 * @param {any[]} fields @returns {NestedArray} */
export function treeFieldsToNestedArray(fields) {
	return (fields ?? []).map((field) => [
		field.type,
		field.fid,
		treeValueToNested(field.type, field.value),
	]);
}

/**
 * Decode an upstream thrift response body into an RpcResult:
 * { fields } on success, { exception: [code, reason],
 * exceptionFields } for a declared service exception (result field
 * 1 with no field 0, the shape #thriftRpc assembles), and
 * { appException: [message, type] } for a TApplicationException
 * (message type 3). A non-thrift body throws.
 * @param {Buffer} body @returns {RpcResult}
 */
export function decodeRpcResultBody(body) {
	const tree = decodeThriftTree(body);
	if (!tree) {
		throw new Error(
			`ctx.legy(): upstream returned a non-thrift response (${body.length} bytes)`,
		);
	}
	if (tree.messageType === 3) {
		const message = tree.fields.find((f) => f.fid === 1);
		const type = tree.fields.find((f) => f.fid === 2);
		return {
			appException: [
				message ? String(binaryOrString(message.value)) : "",
				type ? Number(type.value) : 0,
			],
		};
	}
	const exceptionField = tree.fields.find((f) => f.fid === 1 && f.type === T.STRUCT);
	const hasSuccess = tree.fields.some((f) => f.fid === 0);
	if (exceptionField && !hasSuccess) {
		const inner = exceptionField.value;
		const code = inner.find((f) => f.fid === 1);
		// Reason is field 2 on Talk/Channel/Bot exceptions, field 3
		// on SquareException; take whichever string is present.
		const reason = inner.find((f) => f.fid === 2 && f.type === T.STRING)
			?? inner.find((f) => f.fid === 3 && f.type === T.STRING);
		return {
			exception: [
				code ? Number(code.value) : 0,
				reason ? String(binaryOrString(reason.value)) : "",
			],
			exceptionFields: treeFieldsToNestedArray(inner),
		};
	}
	return { fields: treeFieldsToNestedArray(tree.fields) };
}
