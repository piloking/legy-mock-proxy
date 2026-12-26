// /PUSH/ frame rewriting for the MITM proxy (PUSH-REWRITE-DESIGN.md
// §2-§4): a pair of transport-independent Transform streams inserted
// into the request/response pipes of an upstream-bound /PUSH/ flow.
// Downstream h1 and h2 both reach the same #handleHttp pipe, so the
// pair works for either without knowing which one carried the bytes.
//
// Hooks (proxy.hook, config.js or --hook file):
// - onSync(ctx): called once per completed sign-on response (type 3,
//   reassembled). ctx.result is the whole name-keyed result struct
//   (sync_result / SquareService_fetchMyEvents_result, i.e.
//   { success: { operationResponse: { operations: [...] } } } for
//   Talk), ctx.request the whole name-keyed args struct
//   ({ request: { lastRevision, ... } }) or null, ctx.raw the
//   fid-keyed result. Mutate ctx.result in place, return a
//   replacement result object, return null to drop the response, or
//   return undefined with no mutation to pass the original frames
//   through byte-for-byte. Dropping/injecting operations is removing
//   / adding array elements; revision consistency is the hook's
//   responsibility (an injected/dropped revision moves the client's
//   next sign-on cursor).
// - onPushFrame(ctx): called for every frame in both directions with
//   { host, path, direction, type, payload }. Returning a Buffer
//   replaces the payload and returning null drops the frame, but
//   only for type 4 (push / push ack, e.g. Square wakeup) and
//   unknown types; for the control / sign-on types 0-3 the return
//   value is ignored so ping/ack and the requestId correspondence
//   table cannot be broken from a frame hook. Sign-on requests are
//   observed only (no request-side rewriting).
//
// Failure policy is fail-open throughout: decode failure, oversize
// reassembly and hook exceptions pass the original frames through
// (hook exceptions are always logged; the rest only with --log). An
// unexpected internal error degrades that direction to a raw pipe
// for the rest of the connection instead of disconnecting. Frames
// are processed strictly in arrival order (the Transform callback
// serializes async hooks), so a ping never overtakes a sync response
// that arrived before it; the only reordering is inherent to type-3
// reassembly, where fragments wait for the fin frame.

import { Transform } from "node:stream";
import { decodeThriftTree, encodeThriftTree, treeToPlain } from "./codec-thrift.mjs";
import { decodeTmcTree } from "./codec-tmc.mjs";
import { plainToTreeFields, treeFieldsToNestedArray } from "./handlers.mjs";
import {
	encodePushFrame,
	PushFrameParser,
	PushSignOnTracker,
	splitSignOnResponse,
} from "./push-frame.mjs";
import { nestedToNamed, namedToFid, rpcSchemaFor } from "./typed.mjs";

/** @typedef {object} PushFrameContext
 * @property {string} host
 * @property {string} path
 * @property {"request" | "response"} direction
 * @property {number} type frame type (0 status, 1 ping/ack,
 *   2 sign-on request, 3 sign-on response, 4 push/ack, else unknown)
 * @property {Buffer} payload frame payload (a copy; mutating it has
 *   no effect, return a Buffer to replace it for type 4 / unknown)
 */
/** @typedef {object} PushSyncContext
 * @property {string} host
 * @property {string} path
 * @property {"talk" | "square" | number | null} service
 * @property {number | null} serviceType sign-on service type
 *   (3 Square, 5/8 Talk), null when the request was not observed
 * @property {number} requestId
 * @property {Record<string, any> | null} request name-keyed args
 *   struct, or null when the sign-on request was not observed /
 *   did not decode
 * @property {Record<string, any>} result name-keyed result struct
 *   (fid-keyed when no schema is known for the service)
 * @property {Record<string, any>} raw fid-keyed result struct
 */
/** @typedef {object} PushHook
 * @property {(ctx: PushSyncContext) => any} [onSync]
 * @property {(ctx: PushFrameContext) => any} [onPushFrame]
 */
/** @typedef {object} PushRewriteStats
 * @property {number} frames frames seen, both directions
 * @property {number} bytes bytes emitted, both directions
 * @property {number} rewritten sync responses / frames rewritten
 * @property {number} dropped sync responses / frames dropped
 */

const SERVICE_BY_TYPE = new Map([
	[3, "square"],
	[5, "talk"],
	[8, "talk"],
]);
const METHOD_BY_SERVICE = { talk: "sync", square: "fetchMyEvents" };
const MAX_TRACKED_REQUESTS = 1024;

/** Whether a proxy hook opts into /PUSH/ rewriting.
 * @param {PushHook | null | undefined} hook @returns {boolean} */
export function hasPushHook(hook) {
	return Boolean(hook?.onSync || hook?.onPushFrame);
}

/**
 * Create the request/response Transform pair for one /PUSH/ flow.
 * Call when hasPushHook(hook) or a captureSync sink is set; with
 * neither onSync nor captureSync the type-3 frames are not
 * reassembled and pass through frame by frame.
 * @param {object} options
 * @param {PushHook} options.hook
 * @param {string} options.host
 * @param {string} options.path
 * @param {boolean} [options.log] --log: one line per sync response
 * @param {{ record: (entry: Record<string, any>) => any,
 *   captureBodies?: boolean } | ((entry: Record<string, any>) => any)} [options.flowLog]
 *   rewritten/dropped frames are recorded individually as
 *   method "PUSH-FRAME" (aggregate counters ride on stats)
 * @param {string[]} [options.changed] flow changed list to annotate
 * @param {(capture: { host: string, path: string, service: string,
 *   method: string, args: Record<string, any> | null,
 *   result: Record<string, any>, typed: boolean,
 *   durationMs?: number }) => void} [options.captureSync]
 *   thrift capture sink (--capture-thrift-dir): called once per
 *   decoded sync response with the final delivered result, also when
 *   no onSync hook is set (the pair then only observes; frames pass
 *   through byte-for-byte). Dropped responses are not captured.
 * @returns {{ requestTransform: Transform, responseTransform: Transform,
 *   stats: PushRewriteStats }}
 */
export function createPushRewritePair({ hook, host, path, log = false, flowLog, changed, captureSync }) {
	/** @type {PushRewriteStats} */
	const stats = { frames: 0, bytes: 0, rewritten: 0, dropped: 0 };
	const shared = {
		hook,
		host,
		path,
		log,
		flowLog,
		changed,
		captureSync,
		stats,
		tracker: hook.onSync || captureSync ? new PushSignOnTracker() : null,
		/** requestId -> observed sign-on request (for ctx.request)
		 * @type {Map<number, { serviceType: number, thrift: Buffer, at: number }>} */
		requests: new Map(),
		/** type-3 fragments withheld pending reassembly, in arrival
		 * order, so a flush/degrade can still emit them raw.
		 * @type {{ requestId: number, raw: Buffer }[]} */
		withheld: [],
	};
	return {
		requestTransform: makeDirectionTransform("request", shared),
		responseTransform: makeDirectionTransform("response", shared),
		stats,
	};
}

/** @param {"request" | "response"} direction @param {any} shared
 * @returns {Transform} */
function makeDirectionTransform(direction, shared) {
	const parser = new PushFrameParser();
	let degraded = false;
	/** @type {Transform} */
	let transform;
	const emit = (/** @type {Buffer} */ buf) => {
		if (!buf?.length) return;
		shared.stats.bytes += buf.length;
		transform.push(buf);
	};
	const flushWithheld = () => {
		if (direction !== "response") return;
		for (const entry of shared.withheld.splice(0)) emit(entry.raw);
	};
	transform = new Transform({
		transform(chunk, _encoding, callback) {
			(async () => {
				if (degraded) {
					emit(Buffer.from(chunk));
					return;
				}
				/** @type {{ type: number, payload: Buffer, raw: Buffer }[]} */
				let frames;
				try {
					frames = parser.push(chunk);
				} catch (err) {
					// Frame boundary collapse: raw pipe from here on.
					degraded = true;
					if (shared.log) {
						console.error(
							`[legy-proxy] PUSH ${direction} frame parse failed, degrading to raw pipe: ${errMessage(err)}`,
						);
					}
					flushWithheld();
					emit(parser.takeBufferedRaw());
					emit(Buffer.from(chunk));
					return;
				}
				for (let i = 0; i < frames.length; i++) {
					try {
						if (direction === "request") {
							await processRequestFrame(shared, frames[i], emit);
						} else {
							await processResponseFrame(shared, frames[i], emit);
						}
					} catch (err) {
						// Unexpected internal error (hook/decode errors
						// are handled fail-open inside): degrade to a
						// raw pipe, preserving byte order as far as
						// possible, and never disconnect.
						degraded = true;
						if (shared.log) {
							console.error(
								`[legy-proxy] PUSH ${direction} rewrite failed, degrading to raw pipe: ${errMessage(err)}`,
							);
						}
						flushWithheld();
						if (direction === "request") emit(frames[i].raw);
						for (let j = i + 1; j < frames.length; j++) emit(frames[j].raw);
						emit(parser.takeBufferedRaw());
						return;
					}
				}
			})().then(
				() => callback(),
				() => callback(),
			);
		},
		flush(callback) {
			try {
				if (!degraded) {
					// Stream ended mid sign-on / mid frame: emit what
					// was withheld rather than truncating silently.
					flushWithheld();
					emit(parser.takeBufferedRaw());
				}
			} catch {
				// Nothing useful left to do on a closing stream.
			}
			callback();
		},
	});
	return transform;
}

/** @param {any} shared
 * @param {{ type: number, payload: Buffer, raw: Buffer }} frame
 * @param {(buf: Buffer) => void} emit */
async function processRequestFrame(shared, frame, emit) {
	shared.stats.frames++;
	if (frame.type === 2) {
		shared.tracker?.observeRequest(frame);
		const parsed = parseSignOnRequestPayload(frame.payload);
		if (parsed) {
			if (shared.requests.size >= MAX_TRACKED_REQUESTS) {
				shared.requests.delete(shared.requests.keys().next().value);
			}
			shared.requests.set(parsed.requestId, parsed);
		}
	}
	if (!(await applyPushFrameHook(shared, frame, "request", emit))) {
		emit(frame.raw);
	}
}

/** @param {any} shared
 * @param {{ type: number, payload: Buffer, raw: Buffer }} frame
 * @param {(buf: Buffer) => void} emit */
async function processResponseFrame(shared, frame, emit) {
	shared.stats.frames++;
	if (frame.type !== 3 || !(shared.hook.onSync || shared.captureSync)) {
		if (!(await applyPushFrameHook(shared, frame, "response", emit))) {
			emit(frame.raw);
		}
		return;
	}
	// onPushFrame observes type-3 fragments too; its return value is
	// ignored for sign-on frames (see header).
	await callPushFrameHook(shared, frame, "response");
	const requestId = frame.payload.length >= 2
		? frame.payload.readUInt16BE(0) & 0x7fff
		: -1;
	shared.withheld.push({ requestId, raw: frame.raw });
	const completed = shared.tracker.observeResponse(frame);
	if (!completed) return; // fragment; wait for fin
	shared.withheld = shared.withheld.filter((entry) => entry.requestId !== completed.requestId);
	await handleSyncResponse(shared, completed, emit);
}

/**
 * Run onPushFrame for one frame. Returns true when the hook rewrote
 * or dropped the frame (type 4 / unknown only) and the caller must
 * not emit the original.
 * @param {any} shared
 * @param {{ type: number, payload: Buffer, raw: Buffer }} frame
 * @param {"request" | "response"} direction
 * @param {(buf: Buffer) => void} emit @returns {Promise<boolean>}
 */
async function applyPushFrameHook(shared, frame, direction, emit) {
	const ret = await callPushFrameHook(shared, frame, direction);
	if (ret === undefined) return false;
	if (frame.type >= 0 && frame.type <= 3) return false; // control/sign-on: ignore
	if (ret === null) {
		shared.stats.dropped++;
		markChanged(shared, "hook:onPushFrame");
		recordFrame(shared, {
			direction,
			type: frame.type,
			changed: ["hook:onPushFrame"],
			note: "dropped",
		});
		return true;
	}
	if (Buffer.isBuffer(ret) || ret instanceof Uint8Array) {
		try {
			const raw = encodePushFrame(frame.type, Buffer.from(ret));
			emit(raw);
			shared.stats.rewritten++;
			markChanged(shared, "hook:onPushFrame");
			recordFrame(shared, {
				direction,
				type: frame.type,
				changed: ["hook:onPushFrame"],
				...(direction === "response"
					? { responseBody: Buffer.from(ret).toString("base64") }
					: { requestBody: Buffer.from(ret).toString("base64") }),
			});
			return true;
		} catch (err) {
			console.error(`[legy-proxy] onPushFrame replacement frame failed, passing through: ${errMessage(err)}`);
			return false;
		}
	}
	if (shared.log) {
		console.error(
			`[legy-proxy] onPushFrame returned ${typeof ret} for type ${frame.type}, ignoring (expected undefined, Buffer or null)`,
		);
	}
	return false;
}

/** Call onPushFrame fail-open; undefined also covers "no hook" and
 * "hook threw" (the frame then passes through unchanged).
 * @param {any} shared
 * @param {{ type: number, payload: Buffer, raw: Buffer }} frame
 * @param {"request" | "response"} direction @returns {Promise<any>} */
async function callPushFrameHook(shared, frame, direction) {
	if (!shared.hook.onPushFrame) return undefined;
	try {
		return await shared.hook.onPushFrame({
			host: shared.host,
			path: shared.path,
			direction,
			type: frame.type,
			payload: Buffer.from(frame.payload),
		});
	} catch (err) {
		console.error(`[legy-proxy] onPushFrame hook error, passing frame through: ${errMessage(err)}`);
		return undefined;
	}
}

/**
 * One completed sign-on response: decode, run onSync, emit the
 * original frames (unchanged / any failure), the re-encoded frames
 * (rewritten), or nothing (dropped).
 * @param {any} shared
 * @param {{ requestId: number, serviceType?: number, thrift?: Buffer,
 *   oversize?: boolean, rawFrames: any[] }} completed
 * @param {(buf: Buffer) => void} emit
 */
async function handleSyncResponse(shared, completed, emit) {
	const { requestId } = completed;
	const rawFrames = (completed.rawFrames ?? []).map(frameRaw);
	const emitRaw = () => {
		for (const raw of rawFrames) emit(raw);
	};
	const observed = shared.requests.get(requestId);
	shared.requests.delete(requestId);
	const serviceType = completed.serviceType ?? observed?.serviceType ?? null;
	const service = SERVICE_BY_TYPE.get(serviceType) ?? serviceType;
	const logLine = (/** @type {any} */ result, /** @type {string} */ status, note = "") => {
		if (!shared.log) return;
		console.log(
			`[legy-proxy] PUSH sync ${shared.host} service=${service} requestId=${requestId} `
			+ `${summarizeSync(result, service)} ${status}${note ? ` (${note})` : ""}`,
		);
	};

	if (completed.oversize || !completed.thrift) {
		emitRaw();
		logLine(null, "passthrough", "oversize");
		return;
	}
	const schema = typeof service === "string"
		? rpcSchemaFor(service, METHOD_BY_SERVICE[service])
		: undefined;
	const decoded = decodeSyncResult(completed.thrift, serviceType, schema, shared);
	if (!decoded) {
		emitRaw();
		logLine(null, "passthrough", "decode failed");
		return;
	}
	const { tree, result, raw } = decoded;
	const ctx = {
		host: shared.host,
		path: shared.path,
		service,
		serviceType,
		requestId,
		request: decodeSyncRequest(observed, schema, shared),
		result,
		raw,
	};
	const capture = (/** @type {any} */ finalResult) => {
		if (!shared.captureSync) return;
		try {
			shared.captureSync({
				host: shared.host,
				path: shared.path,
				service: typeof service === "string" ? service
					: service == null ? "push" : `push${service}`,
				method: METHOD_BY_SERVICE[service] ?? "sync",
				args: ctx.request,
				result: finalResult,
				typed: decoded.typed,
				durationMs: observed?.at ? Date.now() - observed.at : undefined,
			});
		} catch {
			// Capture must never break the stream.
		}
	};
	const before = stableStringify(result);
	/** @type {any} */
	let ret;
	try {
		ret = shared.hook.onSync ? await shared.hook.onSync(ctx) : undefined;
	} catch (err) {
		console.error(`[legy-proxy] onSync hook error, passing sync response through: ${errMessage(err)}`);
		emitRaw();
		capture(result);
		logLine(result, "passthrough", "hook error");
		return;
	}
	if (ret === null) {
		shared.stats.dropped++;
		markChanged(shared, "hook:onSync");
		recordFrame(shared, {
			direction: "response",
			type: 3,
			service,
			requestId,
			changed: ["hook:onSync"],
			note: "dropped",
		});
		logLine(result, "dropped");
		return;
	}
	const newResult = ret === undefined ? ctx.result : ret;
	if (ret === undefined && stableStringify(newResult) === before) {
		// No change: original frames byte-for-byte (also keeps a
		// TMoreCompact Talk response in its original encoding).
		emitRaw();
		capture(result);
		logLine(result, "passthrough");
		return;
	}
	try {
		if (!newResult || typeof newResult !== "object" || Array.isArray(newResult)) {
			throw new TypeError("onSync result must be an object, undefined or null");
		}
		const fid = schema ? namedToFid(schema.result, newResult) : newResult;
		const thrift = encodeThriftTree({
			name: tree.name || METHOD_BY_SERVICE[service] || "",
			protocol: 4, // re-send as TCompact even when input was TMC
			messageType: tree.messageType ?? 2,
			seqId: tree.seqId ?? 0,
			fields: plainToTreeFields(fid, tree.fields, "result"),
		});
		for (const frame of splitFrames(requestId, thrift)) emit(frame);
		shared.stats.rewritten++;
		markChanged(shared, "hook:onSync");
		recordFrame(shared, {
			direction: "response",
			type: 3,
			service,
			requestId,
			changed: ["hook:onSync"],
			// Capture keeps the rewritten body; FlowLog strips it
			// unless captureBodies is on.
			responseBody: thrift.toString("base64"),
		});
		capture(newResult);
		logLine(newResult, "rewritten");
	} catch (err) {
		console.error(`[legy-proxy] onSync rewrite failed, passing sync response through: ${errMessage(err)}`);
		emitRaw();
		capture(result);
		logLine(result, "passthrough", "rewrite failed");
	}
}

/**
 * Decode a sign-on response thrift body. Talk (5/8) tries
 * TMoreCompact first, Square (3) TCompact first, unknown service
 * types try both (TCompact first). A candidate that decodes but
 * does not convert under the schema falls through to the next.
 * With no schema the result stays fid-keyed (the typed converter's
 * existing no-schema policy); a schema conversion failure also
 * falls back to fid form instead of failing the response.
 * @param {Buffer} thrift @param {number | null} serviceType
 * @param {{ args: string, result: string } | undefined} schema
 * @param {any} shared
 * @returns {{ tree: any, result: Record<string, any>,
 *   raw: Record<string, any>, typed: boolean } | null}
 */
function decodeSyncResult(thrift, serviceType, schema, shared) {
	const compact = () => decodeThriftTree(thrift);
	const tmc = () => decodeTmcTree(thrift);
	const order = serviceType === 5 || serviceType === 8 ? [tmc, compact] : [compact, tmc];
	/** @type {{ tree: any, raw: Record<string, any> } | null} */
	let fidFallback = null;
	for (const decode of order) {
		/** @type {any} */
		let tree;
		try {
			tree = decode();
		} catch {
			tree = null;
		}
		if (!tree || !Array.isArray(tree.fields)) continue;
		const raw = treeToPlain(tree.fields);
		if (!schema) return { tree, result: raw, raw, typed: false };
		try {
			const result = nestedToNamed(schema.result, treeFieldsToNestedArray(tree.fields));
			return { tree, result, raw, typed: true };
		} catch (err) {
			if (shared.log) {
				console.error(
					`[legy-proxy] PUSH sync typed conversion failed (${errMessage(err)}), trying next decoder / fid form`,
				);
			}
			fidFallback ??= { tree, raw };
		}
	}
	return fidFallback ? { ...fidFallback, result: fidFallback.raw, typed: false } : null;
}

/** Observed sign-on request -> name-keyed args struct (fid-keyed
 * with no schema), or null when unobserved / undecodable.
 * @param {{ thrift: Buffer } | undefined} observed
 * @param {{ args: string, result: string } | undefined} schema
 * @param {any} shared @returns {Record<string, any> | null} */
function decodeSyncRequest(observed, schema, shared) {
	if (!observed) return null;
	try {
		const tree = decodeThriftTree(observed.thrift);
		if (!tree) return null;
		if (!schema) return treeToPlain(tree.fields);
		return nestedToNamed(schema.args, treeFieldsToNestedArray(tree.fields));
	} catch (err) {
		if (shared.log) {
			console.error(`[legy-proxy] PUSH sign-on request decode failed: ${errMessage(err)}`);
		}
		return null;
	}
}

/** Parse a type-2 payload ([u16be requestId][u8 serviceType][u8 0]
 * [u16be thriftLen][thrift]) for ctx.request; the tracker keeps its
 * own correspondence table for the response side.
 * @param {Buffer} payload
 * @returns {{ requestId: number, serviceType: number, thrift: Buffer,
 *   at: number } | null} */
function parseSignOnRequestPayload(payload) {
	if (!payload || payload.length < 6) return null;
	const thriftLen = payload.readUInt16BE(4);
	if (6 + thriftLen > payload.length) return null;
	return {
		requestId: payload.readUInt16BE(0),
		serviceType: payload[2],
		thrift: Buffer.from(payload.subarray(6, 6 + thriftLen)),
		at: Date.now(),
	};
}

/** Normalize a raw frame entry (Buffer, or { raw }) to a Buffer.
 * @param {any} entry @returns {Buffer} */
function frameRaw(entry) {
	if (Buffer.isBuffer(entry)) return entry;
	if (entry instanceof Uint8Array) return Buffer.from(entry);
	if (Buffer.isBuffer(entry?.raw)) return entry.raw;
	return Buffer.alloc(0);
}

/** splitSignOnResponse output normalized to encoded frame Buffers.
 * @param {number} requestId @param {Buffer} thrift @returns {Buffer[]} */
function splitFrames(requestId, thrift) {
	const out = splitSignOnResponse(requestId, thrift);
	if (Buffer.isBuffer(out) || out instanceof Uint8Array) return [Buffer.from(out)];
	return (out ?? []).map(frameRaw).filter((buf) => buf.length);
}

/** @param {any} shared @param {string} label */
function markChanged(shared, label) {
	if (Array.isArray(shared.changed) && !shared.changed.includes(label)) {
		shared.changed.push(label);
	}
}

/** Individual flowLog record for a rewritten/dropped frame only;
 * everything else is aggregate counters on the connection flow.
 * @param {any} shared @param {Record<string, any>} entry */
function recordFrame(shared, entry) {
	const flowLog = shared.flowLog;
	if (!flowLog) return;
	const record = {
		method: "PUSH-FRAME",
		host: shared.host,
		path: shared.path,
		...entry,
	};
	try {
		if (typeof flowLog === "function") flowLog(record);
		else flowLog.record(record);
	} catch {
		// Logging must never break the stream.
	}
}

/** One-line sync summary for --log: operation/event count plus
 * type distribution (and revision range for Talk).
 * @param {any} result @param {any} service @returns {string} */
function summarizeSync(result, service) {
	if (service === "talk") {
		const operations = result?.success?.operationResponse?.operations
			?? result?.[0]?.[1]?.[1]
			?? [];
		const list = Array.isArray(operations) ? operations : [];
		const types = new Map();
		/** @type {number[]} */
		const revisions = [];
		for (const op of list) {
			const type = op?.type ?? op?.[3];
			if (type !== undefined) types.set(String(type), (types.get(String(type)) ?? 0) + 1);
			const revision = Number(op?.revision ?? op?.[1]);
			if (Number.isFinite(revision)) revisions.push(revision);
		}
		const typeText = [...types.entries()].map(([t, n]) => `${t}:${n}`).join(",");
		const revisionText = revisions.length
			? ` revisions=${Math.min(...revisions)}-${Math.max(...revisions)}`
			: "";
		return `operations=${list.length}${typeText ? ` types=${typeText}` : ""}${revisionText}`;
	}
	if (service === "square") {
		const events = result?.success?.events ?? result?.[0]?.[2] ?? [];
		const list = Array.isArray(events) ? events : [];
		const types = new Map();
		for (const event of list) {
			const type = event?.type ?? event?.[3];
			if (type !== undefined) types.set(String(type), (types.get(String(type)) ?? 0) + 1);
		}
		const typeText = [...types.entries()].map(([t, n]) => `${t}:${n}`).join(",");
		return `events=${list.length}${typeText ? ` types=${typeText}` : ""}`;
	}
	return "operations=?";
}

/** JSON snapshot for in-place mutation detection; BigInt/Buffer
 * safe, null when the value cannot be serialized (then any
 * post-hook value counts as changed and encoding decides).
 * @param {any} value @returns {string | null} */
function stableStringify(value) {
	try {
		return JSON.stringify(value, (_key, v) => {
			if (typeof v === "bigint") return { __bigint: v.toString() };
			if (Buffer.isBuffer(v)) return { __buffer: v.toString("base64") };
			if (v instanceof Uint8Array) return { __buffer: Buffer.from(v).toString("base64") };
			return v;
		}) ?? null;
	} catch {
		return null;
	}
}

/** @param {any} err @returns {string} */
function errMessage(err) {
	return err?.message ?? String(err);
}
