// Minimal Thrift Compact (protocol 4) and Binary (protocol 3) codec.
//
// Values use the same NestedArray shape as linejs:
//   [thriftType, fieldId, value]
//   struct: [12, fid, NestedArray]
//   list:   [15, fid, [elemType, items]]   items are NestedArray for struct elems
//   set:    [14, fid, [elemType, items]]
//   map:    [13, fid, [keyType, valueType, object]]
// Reading produces plain objects keyed by field id:
//   struct -> { fid: value }, list/set -> array, map -> { key: value },
//   binary that is not valid UTF-8 -> Buffer, i64 -> number (bigint if unsafe).
//
// Types: src/types.mjs. NestedArray is the write-side shape;
// ThriftStruct (Record<fid, any>) is the generic read-side shape.

/** @typedef {import("./types.mjs").NestedArray} NestedArray */
/** @typedef {import("./types.mjs").ThriftStruct} ThriftStruct */
/** @typedef {import("./types.mjs").ThriftMessage} ThriftMessage */

export const TType = {
	STOP: 0,
	VOID: 1,
	BOOL: 2,
	BYTE: 3,
	DOUBLE: 4,
	I16: 6,
	I32: 8,
	I64: 10,
	STRING: 11,
	STRUCT: 12,
	MAP: 13,
	SET: 14,
	LIST: 15,
};

/** @type {Record<number, number>} */
const COMPACT_OF = { 2: 2, 3: 3, 4: 7, 6: 4, 8: 5, 10: 6, 11: 8, 12: 12, 13: 11, 14: 10, 15: 9 };
/** @type {Record<number, number>} */
const TTYPE_OF_COMPACT = { 1: 2, 2: 2, 3: 3, 4: 6, 5: 8, 6: 10, 7: 4, 8: 11, 9: 15, 10: 14, 11: 13, 12: 12 };

class Writer {
	/** @type {Buffer[]} */
	chunks = [];
	/** @param {Buffer | number[]} b */
	bytes(b) {
		this.chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(b));
	}
	/** @param {number} b */
	byte(b) {
		this.chunks.push(Buffer.from([b & 0xff]));
	}
	/** @param {number | bigint} value */
	varint(value) {
		let v = BigInt(value);
		const out = [];
		do {
			let b = Number(v & 0x7fn);
			v >>= 7n;
			if (v > 0n) b |= 0x80;
			out.push(b);
		} while (v > 0n);
		this.bytes(out);
	}
	/** @param {number | bigint} value */
	zigzag(value) {
		const v = BigInt(value);
		this.varint((v << 1n) ^ (v >> 63n));
	}
	/** @returns {Buffer} */
	buffer() {
		return Buffer.concat(this.chunks);
	}
}

class Reader {
	/** @type {Buffer} */
	buf;
	/** @type {number} */
	pos = 0;
	/** @param {Buffer | Uint8Array} buf */
	constructor(buf) {
		this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
	}
	/** @returns {number} */
	byte() {
		if (this.pos >= this.buf.length) throw new Error("thrift: unexpected end of buffer");
		return this.buf[this.pos++];
	}
	/** @param {number} n @returns {Buffer} */
	bytes(n) {
		if (this.pos + n > this.buf.length) throw new Error("thrift: unexpected end of buffer");
		const out = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}
	/** @returns {bigint} */
	varint() {
		let result = 0n;
		let shift = 0n;
		for (;;) {
			const b = this.byte();
			result |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) return result;
			shift += 7n;
			if (shift > 70n) throw new Error("thrift: varint too long");
		}
	}
	/** @returns {bigint} */
	zigzag() {
		const v = this.varint();
		return (v >> 1n) ^ -(v & 1n);
	}
}

/** @param {bigint} v @returns {number | bigint} */
function toJsInt(v) {
	if (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) {
		return Number(v);
	}
	return v;
}

/** @param {Buffer} buf @returns {string | Buffer} */
function binaryOrString(buf) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return Buffer.from(buf);
	}
}

// ---------- Compact protocol ----------

/** @param {Writer} w @param {number} type @param {any} value */
function writeCompactValue(w, type, value) {
	switch (type) {
		case TType.BOOL:
			w.byte(value ? 1 : 2);
			break;
		case TType.BYTE:
			w.byte(value);
			break;
		case TType.I16:
		case TType.I32:
		case TType.I64:
			w.zigzag(value);
			break;
		case TType.DOUBLE: {
			const b = Buffer.alloc(8);
			b.writeDoubleLE(value);
			w.bytes(b);
			break;
		}
		case TType.STRING: {
			const b = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
			w.varint(b.length);
			w.bytes(b);
			break;
		}
		case TType.STRUCT:
			writeCompactStruct(w, value);
			break;
		case TType.LIST:
		case TType.SET: {
			const [elemType, items] = value;
			const list = items ?? [];
			if (list.length < 15) {
				w.byte((list.length << 4) | COMPACT_OF[elemType]);
			} else {
				w.byte(0xf0 | COMPACT_OF[elemType]);
				w.varint(list.length);
			}
			for (const item of list) writeCompactValue(w, elemType, item);
			break;
		}
		case TType.MAP: {
			const [keyType, valueType, obj] = value;
			const entries = Object.entries(obj ?? {});
			if (entries.length === 0) {
				w.byte(0);
				break;
			}
			w.varint(entries.length);
			w.byte((COMPACT_OF[keyType] << 4) | COMPACT_OF[valueType]);
			for (const [k, v] of entries) {
				writeCompactValue(w, keyType, coerceKey(keyType, k));
				writeCompactValue(w, valueType, v);
			}
			break;
		}
		default:
			throw new Error(`thrift: cannot write type ${type}`);
	}
}

/** @param {number} keyType @param {string} k @returns {string | number | boolean} */
function coerceKey(keyType, k) {
	if (keyType === TType.I32 || keyType === TType.I64 || keyType === TType.BYTE || keyType === TType.I16) {
		return Number(k);
	}
	if (keyType === TType.BOOL) return k === "true";
	return k;
}

/**
 * Empty structs are written as-is (header + STOP): union slots like
 * friendDetail.notFriend and empty success structs are present-but-
 * empty on the real wire, and dropping them loses the slot. Omit a
 * field with an undefined/null value instead.
 * @param {Writer} w @param {NestedArray} [fields]
 */
function writeCompactStruct(w, fields) {
	let lastFid = 0;
	for (const field of fields ?? []) {
		if (!field) continue;
		const [type, fid, value] = field;
		if (value === undefined || value === null) continue;
		if ((type === TType.LIST || type === TType.SET) && (!value || value[1] === undefined)) continue;
		if (type === TType.MAP && (!value || value[2] === undefined)) continue;
		const ctype = type === TType.BOOL ? (value ? 1 : 2) : COMPACT_OF[type];
		if (ctype === undefined) throw new Error(`thrift: unknown type ${type}`);
		const delta = fid - lastFid;
		if (delta > 0 && delta <= 15) {
			w.byte((delta << 4) | ctype);
		} else {
			w.byte(ctype);
			w.zigzag(fid);
		}
		lastFid = fid;
		if (type !== TType.BOOL) writeCompactValue(w, type, value);
	}
	w.byte(0);
}

/** @param {Reader} r @param {number} type @returns {any} */
function readCompactValue(r, type) {
	switch (type) {
		case TType.BOOL:
			return r.byte() === 1;
		case TType.BYTE: {
			const b = r.byte();
			return b > 127 ? b - 256 : b;
		}
		case TType.I16:
		case TType.I32:
			return Number(r.zigzag());
		case TType.I64:
			return toJsInt(r.zigzag());
		case TType.DOUBLE:
			return r.bytes(8).readDoubleLE(0);
		case TType.STRING: {
			const len = Number(r.varint());
			return binaryOrString(r.bytes(len));
		}
		case TType.STRUCT:
			return readCompactStruct(r);
		case TType.LIST:
		case TType.SET: {
			const b = r.byte();
			let size = b >> 4;
			const elemType = TTYPE_OF_COMPACT[b & 0x0f];
			if (size === 15) size = Number(r.varint());
			const out = [];
			for (let i = 0; i < size; i++) out.push(readCompactValue(r, elemType));
			return out;
		}
		case TType.MAP: {
			const size = Number(r.varint());
			const out = {};
			if (size === 0) return out;
			const kv = r.byte();
			const keyType = TTYPE_OF_COMPACT[kv >> 4];
			const valueType = TTYPE_OF_COMPACT[kv & 0x0f];
			for (let i = 0; i < size; i++) {
				const k = readCompactValue(r, keyType);
				out[k] = readCompactValue(r, valueType);
			}
			return out;
		}
		default:
			throw new Error(`thrift: cannot read type ${type}`);
	}
}

/** @param {Reader} r @returns {ThriftStruct} */
function readCompactStruct(r) {
	/** @type {ThriftStruct} */
	const out = {};
	let lastFid = 0;
	for (;;) {
		const b = r.byte();
		const ctype = b & 0x0f;
		if (ctype === 0) break;
		const delta = b >> 4;
		const fid = delta === 0 ? Number(r.zigzag()) : lastFid + delta;
		lastFid = fid;
		if (ctype === 1 || ctype === 2) {
			out[fid] = ctype === 1;
		} else {
			out[fid] = readCompactValue(r, TTYPE_OF_COMPACT[ctype]);
		}
	}
	return out;
}

// ---------- Binary protocol ----------

/** @param {Writer} w @param {number} type @param {any} value */
function writeBinaryValue(w, type, value) {
	switch (type) {
		case TType.BOOL:
			w.byte(value ? 1 : 0);
			break;
		case TType.BYTE:
			w.byte(value);
			break;
		case TType.I16: {
			const b = Buffer.alloc(2);
			b.writeInt16BE(value);
			w.bytes(b);
			break;
		}
		case TType.I32: {
			const b = Buffer.alloc(4);
			b.writeInt32BE(value);
			w.bytes(b);
			break;
		}
		case TType.I64: {
			const b = Buffer.alloc(8);
			b.writeBigInt64BE(BigInt(value));
			w.bytes(b);
			break;
		}
		case TType.DOUBLE: {
			const b = Buffer.alloc(8);
			b.writeDoubleBE(value);
			w.bytes(b);
			break;
		}
		case TType.STRING: {
			const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
			const len = Buffer.alloc(4);
			len.writeInt32BE(buf.length);
			w.bytes(len);
			w.bytes(buf);
			break;
		}
		case TType.STRUCT:
			writeBinaryStruct(w, value);
			break;
		case TType.LIST:
		case TType.SET: {
			const [elemType, items] = value;
			const list = items ?? [];
			w.byte(elemType);
			const len = Buffer.alloc(4);
			len.writeInt32BE(list.length);
			w.bytes(len);
			for (const item of list) writeBinaryValue(w, elemType, item);
			break;
		}
		case TType.MAP: {
			const [keyType, valueType, obj] = value;
			const entries = Object.entries(obj ?? {});
			w.byte(keyType);
			w.byte(valueType);
			const len = Buffer.alloc(4);
			len.writeInt32BE(entries.length);
			w.bytes(len);
			for (const [k, v] of entries) {
				writeBinaryValue(w, keyType, coerceKey(keyType, k));
				writeBinaryValue(w, valueType, v);
			}
			break;
		}
		default:
			throw new Error(`thrift: cannot write type ${type}`);
	}
}

/** @param {Writer} w @param {NestedArray} [fields] */
function writeBinaryStruct(w, fields) {
	for (const field of fields ?? []) {
		if (!field) continue;
		const [type, fid, value] = field;
		if (value === undefined || value === null) continue;
		if ((type === TType.LIST || type === TType.SET) && (!value || value[1] === undefined)) continue;
		if (type === TType.MAP && (!value || value[2] === undefined)) continue;
		w.byte(type);
		const b = Buffer.alloc(2);
		b.writeInt16BE(fid);
		w.bytes(b);
		writeBinaryValue(w, type, value);
	}
	w.byte(0);
}

/** @param {Reader} r @param {number} type @returns {any} */
function readBinaryValue(r, type) {
	switch (type) {
		case TType.BOOL:
			return r.byte() !== 0;
		case TType.BYTE: {
			const b = r.byte();
			return b > 127 ? b - 256 : b;
		}
		case TType.I16:
			return r.bytes(2).readInt16BE(0);
		case TType.I32:
			return r.bytes(4).readInt32BE(0);
		case TType.I64:
			return toJsInt(r.bytes(8).readBigInt64BE(0));
		case TType.DOUBLE:
			return r.bytes(8).readDoubleBE(0);
		case TType.STRING: {
			const len = r.bytes(4).readInt32BE(0);
			return binaryOrString(r.bytes(len));
		}
		case TType.STRUCT:
			return readBinaryStruct(r);
		case TType.LIST:
		case TType.SET: {
			const elemType = r.byte();
			const size = r.bytes(4).readInt32BE(0);
			const out = [];
			for (let i = 0; i < size; i++) out.push(readBinaryValue(r, elemType));
			return out;
		}
		case TType.MAP: {
			const keyType = r.byte();
			const valueType = r.byte();
			const size = r.bytes(4).readInt32BE(0);
			const out = {};
			for (let i = 0; i < size; i++) {
				const k = readBinaryValue(r, keyType);
				out[k] = readBinaryValue(r, valueType);
			}
			return out;
		}
		default:
			throw new Error(`thrift: cannot read type ${type}`);
	}
}

/** @param {Reader} r @returns {ThriftStruct} */
function readBinaryStruct(r) {
	/** @type {ThriftStruct} */
	const out = {};
	for (;;) {
		const type = r.byte();
		if (type === 0) break;
		const fid = r.bytes(2).readInt16BE(0);
		out[fid] = readBinaryValue(r, type);
	}
	return out;
}

// ---------- Message framing (same shape as linejs writeThrift) ----------

/**
 * Encode a thrift message. protocol: 4 = compact, 3 = binary.
 * `fields` is a NestedArray for the args/result struct.
 * @param {NestedArray} fields
 * @param {string} name
 * @param {number} [protocol]
 * @param {number} [mtype] thrift message type (1 call, 2 reply, 3 exception)
 * @returns {Buffer}
 */
export function writeMessage(fields, name, protocol = 4, mtype = 1) {
	const w = new Writer();
	const nameBuf = Buffer.from(name, "utf8");
	if (protocol === 4) {
		w.bytes([0x82, (mtype << 5) | 0x01, 0x00, nameBuf.length]);
		w.bytes(nameBuf);
		writeCompactStruct(w, fields);
	} else {
		w.bytes([0x80, 0x01, 0x00, mtype, 0x00, 0x00, 0x00, nameBuf.length]);
		w.bytes(nameBuf);
		w.bytes([0x00, 0x00, 0x00, 0x00]);
		writeBinaryStruct(w, fields);
	}
	w.byte(0);
	return w.buffer();
}

/**
 * Decode a thrift message. Returns { name, protocol, data } where data is
 * keyed by field id.
 * @param {Buffer | Uint8Array} buf
 * @returns {ThriftMessage}
 */
export function readMessage(buf) {
	const r = new Reader(buf);
	const first = r.byte();
	if (first === 0x82) {
		r.byte(); // version/type
		r.varint(); // seqid
		const nameLen = Number(r.varint());
		const name = r.bytes(nameLen).toString("utf8");
		const data = readCompactStruct(r);
		return { name, protocol: 4, data };
	}
	if (first === 0x80) {
		r.bytes(3); // version + message type
		const nameLen = r.bytes(4).readInt32BE(0);
		const name = r.bytes(nameLen).toString("utf8");
		r.bytes(4); // seqid
		const data = readBinaryStruct(r);
		return { name, protocol: 3, data };
	}
	throw new Error(`thrift: unknown message header byte 0x${first.toString(16)}`);
}

/** Encode a bare struct (no message header), e.g. an E2EE keychain.
 * @param {NestedArray} fields @param {number} [protocol] @returns {Buffer} */
export function writeStruct(fields, protocol = 4) {
	const w = new Writer();
	if (protocol === 4) writeCompactStruct(w, fields);
	else writeBinaryStruct(w, fields);
	return w.buffer();
}

/** @param {Buffer | Uint8Array} buf @param {number} [protocol] @returns {ThriftStruct} */
export function readStruct(buf, protocol = 4) {
	const r = new Reader(buf);
	return protocol === 4 ? readCompactStruct(r) : readBinaryStruct(r);
}
