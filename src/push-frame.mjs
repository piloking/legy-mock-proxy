// /PUSH/ frame layer (PUSH-REWRITE-DESIGN.md §1, §2.1).
//
// Wire format, both directions:
//   [u16be payloadLen][u8 frameType][payload × payloadLen]
// Frame boundaries are unrelated to HTTP chunk / h2 DATA boundaries, so a
// frame may arrive split at any byte or coalesced with its neighbours.
//
// Frame types seen in linejs (base/push/conn.ts, connManager.ts):
//   0 C->S status            1 ping / ping ack
//   2 C->S sign-on request   [u16be requestId][u8 serviceType][u8 0]
//                            [u16be thriftLen][thrift]
//   3 S->C sign-on response  [u16be (isFin<<15 | requestId)][thrift fragment]
//   4 push / push ack
// This module only frames/parses and tracks sign-on request/response
// pairing; it does not interpret thrift payloads or control frames.
//
// Node standard library only; no dependencies.

const MAX_PAYLOAD = 0xffff;
// type 3 payload carries a 2-byte header before the thrift fragment.
const MAX_THRIFT_FRAGMENT = MAX_PAYLOAD - 2;
// type 2 payload carries a 6-byte header before the thrift message.
const SIGN_ON_REQUEST_HEADER = 6;

function asBuffer(value, what) {
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof Uint8Array) {
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError(`${what} must be a Buffer`);
}

function checkIntRange(value, min, max, what) {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new RangeError(`${what} must be an integer in ${min}..${max}`);
	}
}

/**
 * Encode one frame: [u16be payloadLen][u8 type][payload].
 * Throws when type is not a byte or payload exceeds 65535 bytes.
 */
/** @param {number} type @param {Buffer} payload @returns {Buffer} */
export function encodePushFrame(type, payload) {
	checkIntRange(type, 0, 0xff, "push frame type");
	const body = asBuffer(payload, "push frame payload");
	if (body.length > MAX_PAYLOAD) {
		throw new RangeError(`push frame payload too large: ${body.length} > ${MAX_PAYLOAD}`);
	}
	const out = Buffer.allocUnsafe(3 + body.length);
	out.writeUInt16BE(body.length, 0);
	out[2] = type;
	body.copy(out, 3);
	return out;
}

/**
 * Incremental frame parser. Feed arbitrary chunks; each push returns the
 * frames completed by that chunk as { type, payload, raw }, where raw is
 * the exact wire bytes of the frame (header included) and payload/raw are
 * fresh copies the caller may keep. Incomplete trailing bytes are held
 * for the next chunk; bufferedBytes reports how many, and
 * takeBufferedRaw drains them (e.g. when degrading to a raw pipe).
 */
export class PushFrameParser {
	#buffer = Buffer.alloc(0);

	/** @param {Buffer} chunk @returns {{type:number,payload:Buffer,raw:Buffer}[]} */
	push(chunk) {
		const incoming = asBuffer(chunk, "push frame chunk");
		if (incoming.length === 0) return [];
		this.#buffer =
			this.#buffer.length === 0
				? Buffer.from(incoming)
				: Buffer.concat([this.#buffer, incoming]);
		const frames = [];
		let offset = 0;
		for (;;) {
			const available = this.#buffer.length - offset;
			if (available < 3) break;
			const payloadLen = this.#buffer.readUInt16BE(offset);
			if (available < 3 + payloadLen) break;
			const raw = Buffer.from(this.#buffer.subarray(offset, offset + 3 + payloadLen));
			frames.push({
				type: raw[2],
				payload: Buffer.from(raw.subarray(3)),
				raw,
			});
			offset += 3 + payloadLen;
		}
		this.#buffer =
			offset === 0 ? this.#buffer : Buffer.from(this.#buffer.subarray(offset));
		return frames;
	}

	/** Bytes held because they do not yet form a complete frame. */
	get bufferedBytes() {
		return this.#buffer.length;
	}

	/** Drain and return the held partial-frame bytes, resetting the parser. */
	takeBufferedRaw() {
		const out = this.#buffer;
		this.#buffer = Buffer.alloc(0);
		return out;
	}
}

/**
 * Parse a type 2 sign-on request payload:
 * [u16be requestId][u8 serviceType][u8 0][u16be thriftLen][thrift].
 * Returns { requestId, serviceType, thrift } (thrift is a copy), or null
 * when the payload does not match the format exactly (short header,
 * nonzero reserved byte, thriftLen not matching the remaining length).
 */
/** @param {Buffer | Uint8Array} payload @returns {{requestId:number,serviceType:number,thrift:Buffer}|null} */
export function parseSignOnRequest(payload) {
	if (!Buffer.isBuffer(payload) && !(payload instanceof Uint8Array)) return null;
	const buf = asBuffer(payload, "sign-on request payload");
	if (buf.length < SIGN_ON_REQUEST_HEADER) return null;
	if (buf[3] !== 0) return null;
	const thriftLen = buf.readUInt16BE(4);
	if (buf.length !== SIGN_ON_REQUEST_HEADER + thriftLen) return null;
	return {
		requestId: buf.readUInt16BE(0),
		serviceType: buf[2],
		thrift: Buffer.from(buf.subarray(SIGN_ON_REQUEST_HEADER)),
	};
}

/**
 * Build a type 2 sign-on request payload (inverse of parseSignOnRequest).
 * Throws on out-of-range ids or a thrift message that cannot fit in one
 * frame (payload limit 65535, so thrift is at most 65529 bytes).
 */
/** @param {{requestId:number,serviceType:number,thrift:Buffer}} req @returns {Buffer} */
export function buildSignOnRequest({ requestId, serviceType, thrift }) {
	checkIntRange(requestId, 0, 0xffff, "sign-on requestId");
	checkIntRange(serviceType, 0, 0xff, "sign-on serviceType");
	const body = asBuffer(thrift, "sign-on thrift");
	if (body.length > MAX_PAYLOAD - SIGN_ON_REQUEST_HEADER) {
		throw new RangeError(
			`sign-on thrift too large: ${body.length} > ${MAX_PAYLOAD - SIGN_ON_REQUEST_HEADER}`,
		);
	}
	const out = Buffer.allocUnsafe(SIGN_ON_REQUEST_HEADER + body.length);
	out.writeUInt16BE(requestId, 0);
	out[2] = serviceType;
	out[3] = 0;
	out.writeUInt16BE(body.length, 4);
	body.copy(out, SIGN_ON_REQUEST_HEADER);
	return out;
}

/**
 * Split a thrift message into type 3 sign-on response frames. Each frame
 * payload is [u16be (isFin<<15 | requestId)][fragment]; only the last
 * frame has isFin set. An empty thrift message yields a single fin frame
 * with an empty fragment. requestId must fit in 15 bits (the top bit is
 * isFin) and maxFragment in 1..65533; both throw otherwise.
 */
/** @param {number} requestId @param {Buffer} thrift @param {number} [maxFragment] @returns {Buffer[]} */
export function splitSignOnResponse(requestId, thrift, maxFragment = MAX_THRIFT_FRAGMENT) {
	checkIntRange(requestId, 0, 0x7fff, "sign-on response requestId");
	checkIntRange(maxFragment, 1, MAX_THRIFT_FRAGMENT, "sign-on maxFragment");
	const body = asBuffer(thrift, "sign-on response thrift");
	const frames = [];
	let offset = 0;
	for (;;) {
		const end = Math.min(offset + maxFragment, body.length);
		const isFin = end === body.length;
		const payload = Buffer.allocUnsafe(2 + (end - offset));
		payload.writeUInt16BE((isFin ? 0x8000 : 0) | requestId, 0);
		body.copy(payload, 2, offset, end);
		frames.push(encodePushFrame(3, payload));
		if (isFin) return frames;
		offset = end;
	}
}

function frameRaw(frame) {
	if (Buffer.isBuffer(frame.raw)) return frame.raw;
	return encodePushFrame(frame.type, frame.payload);
}

/**
 * Tracks sign-on request/response pairing for one PUSH connection.
 *
 * observeRequest(frame) records type 2 frames (requestId -> serviceType)
 * and returns the parsed request, or null for other/invalid frames.
 *
 * observeResponse(frame) accumulates type 3 fragments per requestId and
 * returns null while a response is incomplete. On the isFin frame it
 * returns { requestId, serviceType, thrift, rawFrames }: serviceType from
 * the recorded request (null when no request was observed), thrift the
 * reassembled message, rawFrames every wire frame that carried it (so the
 * caller can flush the original bytes when it decides not to rewrite).
 * The request mapping is dropped once the response completes.
 *
 * When the accumulated thrift exceeds maxThriftBytes (default 8MiB), the
 * response is abandoned to passthrough: observeResponse returns
 * { requestId, serviceType, oversize: true, rawFrames } with every raw
 * frame accumulated so far, and each later frame for that requestId
 * returns the same shape carrying just that frame, until its isFin frame
 * clears the state. A malformed type 3 frame (payload shorter than the
 * 2-byte header) likewise returns { requestId: null, serviceType: null,
 * oversize: true, invalid: true, rawFrames: [frame] } so the caller
 * flushes it raw instead of holding it forever.
 */
export class PushSignOnTracker {
	#maxThriftBytes;
	#requests = new Map(); // requestId -> serviceType
	#pending = new Map(); // requestId -> { chunks, bytes, rawFrames }
	#oversize = new Set(); // requestIds in passthrough-until-fin state

	constructor({ maxThriftBytes = 8 * 1024 * 1024 } = {}) {
		checkIntRange(maxThriftBytes, 1, Number.MAX_SAFE_INTEGER, "maxThriftBytes");
		this.#maxThriftBytes = maxThriftBytes;
	}

	/** @param {{type:number,payload:Buffer,raw?:Buffer}} frame */
	observeRequest(frame) {
		if (!frame || frame.type !== 2) return null;
		const parsed = parseSignOnRequest(frame.payload);
		if (!parsed) return null;
		// A reused requestId starts fresh: drop any stale partial response.
		this.#pending.delete(parsed.requestId);
		this.#oversize.delete(parsed.requestId);
		this.#requests.set(parsed.requestId, parsed.serviceType);
		return parsed;
	}

	/** @param {{type:number,payload:Buffer,raw?:Buffer}} frame */
	observeResponse(frame) {
		if (!frame || frame.type !== 3) return null;
		const payload = asBuffer(frame.payload, "sign-on response payload");
		if (payload.length < 2) {
			return {
				requestId: null,
				serviceType: null,
				oversize: true,
				invalid: true,
				rawFrames: [frameRaw(frame)],
			};
		}
		const word = payload.readUInt16BE(0);
		const isFin = (word & 0x8000) !== 0;
		const requestId = word & 0x7fff;
		const serviceType = this.#requests.has(requestId)
			? this.#requests.get(requestId)
			: null;
		const fragment = payload.subarray(2);

		if (this.#oversize.has(requestId)) {
			if (isFin) {
				this.#oversize.delete(requestId);
				this.#requests.delete(requestId);
			}
			return { requestId, serviceType, oversize: true, rawFrames: [frameRaw(frame)] };
		}

		let pending = this.#pending.get(requestId);
		if (!pending) {
			pending = { chunks: [], bytes: 0, rawFrames: [] };
			this.#pending.set(requestId, pending);
		}
		pending.chunks.push(Buffer.from(fragment));
		pending.bytes += fragment.length;
		pending.rawFrames.push(frameRaw(frame));

		if (pending.bytes > this.#maxThriftBytes) {
			const rawFrames = pending.rawFrames;
			this.#pending.delete(requestId);
			if (isFin) {
				this.#requests.delete(requestId);
			} else {
				this.#oversize.add(requestId);
			}
			return { requestId, serviceType, oversize: true, rawFrames };
		}

		if (!isFin) return null;

		const thrift = Buffer.concat(pending.chunks, pending.bytes);
		const rawFrames = pending.rawFrames;
		this.#pending.delete(requestId);
		this.#requests.delete(requestId);
		return { requestId, serviceType, thrift, rawFrames };
	}

	/** Total thrift bytes currently held in incomplete responses. */
	pendingBytes() {
		let total = 0;
		for (const pending of this.#pending.values()) total += pending.bytes;
		return total;
	}
}
