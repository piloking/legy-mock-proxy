// Thrift RPC capture to individual JSON files (--capture-thrift-dir /
// config proxy.captureThriftDir): one file per RPC call named
// "YYYYMMDDTHHMMSS.mmm_<service>.<method>.json" (local time) in the
// given directory, holding the decoded args/result in typed
// (field-name-keyed) form when the RPC has a schema, fid-keyed form
// otherwise. Independent of --capture/--capture-bodies (NDJSON flow
// log with base64 bodies); both may be enabled at once.
//
// Failure policy is fail-open: a directory that cannot be created or
// a file that cannot be written never breaks the proxy flow. The
// first failure is reported on stderr, later ones only with --log.
//
// File content:
//   { at, host, path, service, method, status, durationMs,
//     typed, args, result }        // success
//   { ..., typed, args, exception } // declared / app exception
//   { ..., typed, args, result: null, error } // no thrift response
// Token-like headers are never included (no headers at all).
// Binary fields become { "$binary": "<base64>" }; i64 values that do
// not fit a safe integer become decimal strings. There is no size
// limit: a large result is written as-is (and held in memory while
// the response streams through), so a busy capture directory can
// grow quickly.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeThriftTree, treeToPlain } from "./codec-thrift.mjs";
import { decodeRpcResultBody, serviceForPath, treeFieldsToNestedArray } from "./handlers.mjs";
import { nestedToNamed, rpcResultToNamed, rpcSchemaFor } from "./typed.mjs";

// Display service names that differ from the schema/handler service
// name serviceForPath returns: /RE4 is "re4" for mock.on keys and
// the typed schema map, but "relation" reads better in a file name.
// Schema lookup still uses the serviceForPath name.
const DISPLAY_SERVICE_FOR_PATH = { "/RE4": "relation" };

/** Service name shown in capture file names / content for a path.
 * @param {string} path @returns {string} */
export function captureServiceForPath(path) {
	const pathname = String(path ?? "").split("?")[0];
	return DISPLAY_SERVICE_FOR_PATH[pathname] ?? serviceForPath(path);
}

/** Local-time timestamp for file names: YYYYMMDDTHHMMSS.mmm
 * @param {Date} date @returns {string} */
export function captureTimestamp(date) {
	const pad = (/** @type {number} */ n, /** @type {number} */ w = 2) =>
		String(n).padStart(w, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
		+ `T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
		+ `.${pad(date.getMilliseconds(), 3)}`;
}

/** @param {any} value @returns {string} file-name-safe segment */
function sanitizeSegment(value) {
	const cleaned = String(value ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
	return cleaned || "unknown";
}

/** JSON replacer: bigint -> number (safe) / decimal string, binary ->
 * { $binary: base64 }. Reads the original value off `this` because
 * Buffer.toJSON runs before the replacer sees the value.
 * @this {Record<string, any>} @param {string} key @param {any} value */
function captureReplacer(key, value) {
	const original = key === "" ? value : this?.[key];
	if (Buffer.isBuffer(original)) return { $binary: original.toString("base64") };
	if (original instanceof Uint8Array) {
		return { $binary: Buffer.from(original.buffer, original.byteOffset, original.byteLength).toString("base64") };
	}
	if (typeof value === "bigint") {
		return value >= BigInt(Number.MIN_SAFE_INTEGER)
			&& value <= BigInt(Number.MAX_SAFE_INTEGER)
			? Number(value)
			: value.toString();
	}
	return value;
}

export class ThriftCaptureWriter {
	/** @type {string} */
	dir;
	/** @type {boolean} */
	log;
	/** @type {() => Date} */
	now;
	/** @type {boolean} */
	#warned = false;

	/** @param {{ dir: string, log?: boolean, now?: () => Date }} options */
	constructor({ dir, log = false, now = () => new Date() }) {
		this.dir = dir;
		this.log = log;
		this.now = now;
		try {
			mkdirSync(dir, { recursive: true });
		} catch (err) {
			this.#report(err);
		}
	}

	/** @param {any} err */
	#report(err) {
		if (this.log || !this.#warned) {
			console.error(
				`[legy-proxy] thrift capture to ${this.dir} failed: ${err?.message ?? err}`,
			);
		}
		this.#warned = true;
	}

	/**
	 * Write one capture entry as its own JSON file. Same-millisecond
	 * name collisions get a _2, _3, ... suffix (exclusive create, so
	 * concurrent flows cannot overwrite each other). Returns the file
	 * path, or null when the write failed (fail-open).
	 * @param {Record<string, any>} entry must carry service + method
	 * @returns {string | null}
	 */
	write(entry) {
		try {
			const text = JSON.stringify(entry, captureReplacer, "\t") + "\n";
			mkdirSync(this.dir, { recursive: true });
			const base = `${captureTimestamp(this.now())}_`
				+ `${sanitizeSegment(entry.service)}.${sanitizeSegment(entry.method)}`;
			for (let n = 1; ; n++) {
				const name = n === 1 ? `${base}.json` : `${base}_${n}.json`;
				const filePath = join(this.dir, name);
				try {
					writeFileSync(filePath, text, { flag: "wx" });
					return filePath;
				} catch (err) {
					if (err?.code !== "EEXIST" || n >= 10000) throw err;
				}
			}
		} catch (err) {
			this.#report(err);
			return null;
		}
	}

	/**
	 * Decode one RPC request/response body pair and write its capture
	 * file. Returns null (no file) when the request body is not a
	 * thrift message. A missing/undecodable response still writes the
	 * args with result: null and an error note.
	 * @param {object} input
	 * @param {string} input.host
	 * @param {string} input.path
	 * @param {Buffer} input.requestBody final (post-rewrite) body
	 * @param {Buffer} [input.responseBody] final response body
	 * @param {number} [input.status]
	 * @param {number} [input.durationMs]
	 * @param {string} [input.error] upstream error, when any
	 * @returns {string | null}
	 */
	writeRpc({ host, path, requestBody, responseBody, status, durationMs, error }) {
		/** @type {any} */
		let requestTree;
		try {
			requestTree = requestBody?.length ? decodeThriftTree(requestBody) : null;
		} catch {
			requestTree = null;
		}
		if (!requestTree?.name) return null;
		const method = requestTree.name;
		const schema = rpcSchemaFor(serviceForPath(path), method);
		const entry = {
			at: this.now().toISOString(),
			host,
			path,
			service: captureServiceForPath(path),
			method,
			status: status ?? null,
			durationMs: durationMs ?? null,
		};

		/** @type {any} */
		let responseTree = null;
		/** @type {any} */
		let rpcResult = null;
		if (responseBody?.length) {
			try {
				responseTree = decodeThriftTree(responseBody);
				rpcResult = responseTree ? decodeRpcResultBody(responseBody) : null;
			} catch {
				responseTree = null;
				rpcResult = null;
			}
		}
		const isException = Boolean(rpcResult?.exception || rpcResult?.appException);

		let typed = false;
		if (schema) {
			try {
				entry.args = nestedToNamed(
					schema.args, treeFieldsToNestedArray(requestTree.fields),
				);
				if (rpcResult) {
					const named = rpcResultToNamed(schema.result, rpcResult);
					if (isException) entry.exception = named;
					else entry.result = named;
				}
				typed = true;
			} catch {
				// Wire data disagreeing with the schema: fid form below.
				delete entry.args;
				delete entry.result;
				delete entry.exception;
			}
		}
		if (!typed) {
			entry.args = treeToPlain(requestTree.fields);
			if (responseTree) {
				if (isException) entry.exception = treeToPlain(responseTree.fields);
				else entry.result = treeToPlain(responseTree.fields);
			}
		}
		entry.typed = typed;
		if (!rpcResult) {
			entry.result = null;
			entry.error = error ?? "no thrift response";
		} else if (error) {
			entry.error = error;
		}
		// Stable key order for reading: typed before args.
		const { args, result, exception, error: entryError, ...head } = entry;
		return this.write({
			...head,
			args,
			...(exception !== undefined ? { exception } : { result }),
			...(entryError !== undefined ? { error: entryError } : {}),
		});
	}

	/**
	 * Write one /PUSH/ sync response capture (already decoded by the
	 * push rewriter; args is the observed sign-on request or null).
	 * @param {object} input
	 * @param {string} input.host
	 * @param {string} input.path
	 * @param {string} input.service "talk" | "square" | other label
	 * @param {string} input.method "sync" | "fetchMyEvents" | ...
	 * @param {Record<string, any> | null} input.args
	 * @param {Record<string, any>} input.result final delivered result
	 * @param {boolean} input.typed
	 * @param {number} [input.durationMs] sign-on request -> response
	 * @returns {string | null}
	 */
	writeSync({ host, path, service, method, args, result, typed, durationMs }) {
		return this.write({
			at: this.now().toISOString(),
			host,
			path,
			service,
			method,
			status: null,
			durationMs: durationMs ?? null,
			typed,
			args: args ?? null,
			result,
		});
	}
}
