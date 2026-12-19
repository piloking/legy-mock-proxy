// Generic lossless Thrift codec for the legy-mock-proxy MITM proxy (DESIGN.md §5).
//
// Unlike src/thrift.mjs (NestedArray in, plain object out, unknown fields
// dropped on read), this codec decodes a whole message into a field-id tree
// and re-encodes it without dropping anything:
//
//   tree  = { name, protocol, fields, messageType, seqId, trailing? }
//   Field = { fid, type, value }   // type is a Thrift type number
//
// `messageType` / `seqId` are preserved so a rewritten request keeps its
// identity; `trailing` (a Buffer) is present only when bytes follow the
// top-level struct's STOP (src/thrift.mjs writeMessage appends one extra
// 0x00). Field order and duplicate fids are preserved as-is.
//
// Value shapes by type:
//   2 bool -> boolean        3 byte / 6 i16 / 8 i32 / 4 double -> number
//   10 i64 -> bigint         11 string/binary -> Buffer (always; the two
//                            are indistinguishable on the wire)
//   12 struct -> Field[]
//   14 set / 15 list -> { elemType, items }   (struct items are Field[])
//   13 map -> { keyType, valueType, entries: [[key, value], ...] }
//                            (struct values are Field[])
// An empty compact map carries no key/value types on the wire, so it decodes
// as { keyType: 0, valueType: 0, entries: [] } and re-encodes to the same
// single 0x00 byte.
//
// Decode is deliberately strict about non-canonical encodings (overlong
// varints, long-form field headers where a delta would fit, long-form list
// headers for <15 items, bool bytes other than the canonical ones, NaN
// payloads that a JS number cannot carry, unknown type numbers). Anything
// rejected returns null so the proxy can fall back to passthrough instead of
// rewriting a message it cannot reproduce byte-for-byte. For every buffer
// decodeThriftTree accepts, encodeThriftTree(decodeThriftTree(buf)) is
// byte-identical to buf.
//
// Node standard library only; no dependencies.

/** Generic thrift tree node (lossless rewrite codec).
 * @typedef {object} ThriftTreeField
 * @property {number} fid
 * @property {number} type
 * @property {any} value
 */
/** @typedef {object} ThriftTree
 * @property {string} name
 * @property {number} protocol
 * @property {ThriftTreeField[]} fields
 * @property {number} messageType
 * @property {number} seqId
 * @property {Buffer | Uint8Array} [trailing]
 */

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

const VALID_TYPES = new Set([2, 3, 4, 6, 8, 10, 11, 12, 13, 14, 15]);
const MAX_DEPTH = 256;

// Thrift type -> compact type nibble. Bool as a collection element type is
// nibble 2; nibbles 1/2 in a field header mean bool true/false.
const COMPACT_OF = { 2: 2, 3: 3, 4: 7, 6: 4, 8: 5, 10: 6, 11: 8, 12: 12, 13: 11, 14: 10, 15: 9 };
const TTYPE_OF_COMPACT = { 2: 2, 3: 3, 4: 6, 5: 8, 6: 10, 7: 4, 8: 11, 9: 15, 10: 14, 11: 13, 12: 12 };

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

// Canonical NaN (0x7ff8000000000000) as written by Buffer.writeDoubleLE/BE.
const NAN_LE = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x7f]);
const NAN_BE = Buffer.from([0x7f, 0xf8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

class Reader {
	constructor(buf) {
		this.buf = buf;
		this.pos = 0;
	}
	get remaining() {
		return this.buf.length - this.pos;
	}
	byte() {
		if (this.pos >= this.buf.length) throw new Error("thrift: unexpected end of buffer");
		return this.buf[this.pos++];
	}
	bytes(n) {
		if (!Number.isInteger(n) || n < 0 || n > this.remaining) {
			throw new Error("thrift: unexpected end of buffer");
		}
		const out = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}
	// Unsigned varint, canonical (minimal) encoding only, at most 64 bits.
	varint() {
		let result = 0n;
		let shift = 0n;
		for (let i = 0; ; i++) {
			const b = this.byte();
			if (i === 9 && b > 1) throw new Error("thrift: varint too long");
			result |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) {
				// Minimal encoding: the value must need exactly i+1 bytes.
				let v = result;
				let need = 1;
				while (v >= 0x80n) {
					v >>= 7n;
					need++;
				}
				if (need !== i + 1) throw new Error("thrift: non-canonical varint");
				return result;
			}
			shift += 7n;
			if (shift >= 70n) throw new Error("thrift: varint too long");
		}
	}
	zigzag() {
		const v = this.varint();
		return (v >> 1n) ^ -(v & 1n);
	}
}

class Writer {
	constructor() {
		this.chunks = [];
	}
	bytes(b) {
		this.chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(b));
	}
	byte(b) {
		this.chunks.push(Buffer.from([b & 0xff]));
	}
	varint(value) {
		let v = BigInt(value);
		if (v < 0n) throw new Error("thrift: negative varint");
		const out = [];
		do {
			let b = Number(v & 0x7fn);
			v >>= 7n;
			if (v > 0n) b |= 0x80;
			out.push(b);
		} while (v > 0n);
		this.bytes(out);
	}
	zigzag(value) {
		const v = BigInt(value);
		this.varint((v << 1n) ^ (v >> 63n));
	}
	buffer() {
		return Buffer.concat(this.chunks);
	}
}

function checkDepth(depth) {
	if (depth > MAX_DEPTH) throw new Error("thrift: nesting too deep");
}

function toSafeNumber(v, what) {
	if (v < BigInt(Number.MIN_SAFE_INTEGER) || v > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new Error(`thrift: ${what} out of safe integer range`);
	}
	return Number(v);
}

// ---------- Decode ----------

function readValue(r, protocol, type, depth) {
	checkDepth(depth);
	switch (type) {
		case TType.BOOL: {
			const b = r.byte();
			if (protocol === 4) {
				if (b === 1) return true;
				if (b === 2) return false;
			} else {
				if (b === 1) return true;
				if (b === 0) return false;
			}
			throw new Error(`thrift: invalid bool byte ${b}`);
		}
		case TType.BYTE: {
			const b = r.byte();
			return b > 127 ? b - 256 : b;
		}
		case TType.DOUBLE: {
			const raw = r.bytes(8);
			const value = protocol === 4 ? raw.readDoubleLE(0) : raw.readDoubleBE(0);
			// A JS number cannot carry a NaN payload; refuse to lose it.
			if (Number.isNaN(value) && !raw.equals(protocol === 4 ? NAN_LE : NAN_BE)) {
				throw new Error("thrift: non-canonical NaN payload");
			}
			return value;
		}
		case TType.I16:
			return protocol === 4 ? toSafeNumber(r.zigzag(), "i16") : r.bytes(2).readInt16BE(0);
		case TType.I32:
			return protocol === 4 ? toSafeNumber(r.zigzag(), "i32") : r.bytes(4).readInt32BE(0);
		case TType.I64:
			return protocol === 4 ? r.zigzag() : r.bytes(8).readBigInt64BE(0);
		case TType.STRING: {
			const len = protocol === 4 ? r.varint() : BigInt(r.bytes(4).readInt32BE(0));
			if (len < 0n || len > BigInt(r.remaining)) {
				throw new Error("thrift: string length out of range");
			}
			return Buffer.from(r.bytes(Number(len)));
		}
		case TType.STRUCT:
			return readStruct(r, protocol, depth + 1);
		case TType.LIST:
		case TType.SET: {
			let elemType;
			let size;
			if (protocol === 4) {
				const b = r.byte();
				elemType = TTYPE_OF_COMPACT[b & 0x0f];
				if (elemType === undefined) throw new Error("thrift: invalid list element type");
				size = b >> 4;
				if (size === 15) {
					size = r.varint();
					if (size < 15n) throw new Error("thrift: non-canonical list header");
				} else {
					size = BigInt(size);
				}
			} else {
				elemType = r.byte();
				size = BigInt(r.bytes(4).readInt32BE(0));
				if (size < 0n) throw new Error("thrift: negative list size");
				// Some writers emit element type 0 for an empty collection.
				if (!VALID_TYPES.has(elemType) && !(elemType === 0 && size === 0n)) {
					throw new Error("thrift: invalid list element type");
				}
			}
			// Every element occupies at least one byte on the wire.
			if (size > BigInt(r.remaining)) throw new Error("thrift: list size out of range");
			const items = [];
			for (let i = 0n; i < size; i++) items.push(readValue(r, protocol, elemType, depth + 1));
			return { elemType, items };
		}
		case TType.MAP: {
			let keyType;
			let valueType;
			let size;
			if (protocol === 4) {
				size = r.varint();
				if (size === 0n) return { keyType: 0, valueType: 0, entries: [] };
				const kv = r.byte();
				keyType = TTYPE_OF_COMPACT[kv >> 4];
				valueType = TTYPE_OF_COMPACT[kv & 0x0f];
				if (keyType === undefined || valueType === undefined) {
					throw new Error("thrift: invalid map key/value type");
				}
			} else {
				keyType = r.byte();
				valueType = r.byte();
				size = BigInt(r.bytes(4).readInt32BE(0));
				if (size < 0n) throw new Error("thrift: negative map size");
				const okType = (t) => VALID_TYPES.has(t) || (t === 0 && size === 0n);
				if (!okType(keyType) || !okType(valueType)) {
					throw new Error("thrift: invalid map key/value type");
				}
			}
			// Every entry occupies at least two bytes (key + value).
			if (size > BigInt(r.remaining)) throw new Error("thrift: map size out of range");
			const entries = [];
			for (let i = 0n; i < size; i++) {
				const k = readValue(r, protocol, keyType, depth + 1);
				const v = readValue(r, protocol, valueType, depth + 1);
				entries.push([k, v]);
			}
			return { keyType, valueType, entries };
		}
		default:
			throw new Error(`thrift: cannot read type ${type}`);
	}
}

function readStruct(r, protocol, depth) {
	checkDepth(depth);
	const fields = [];
	if (protocol === 4) {
		let lastFid = 0;
		for (;;) {
			const b = r.byte();
			if (b === 0) break; // STOP
			const ctype = b & 0x0f;
			if (ctype === 0) throw new Error("thrift: invalid compact field header");
			const delta = b >> 4;
			let fid;
			if (delta === 0) {
				fid = toSafeNumber(r.zigzag(), "field id");
				const d = fid - lastFid;
				if (d > 0 && d <= 15) throw new Error("thrift: non-canonical field header");
			} else {
				fid = lastFid + delta;
			}
			lastFid = fid;
			if (ctype === 1 || ctype === 2) {
				fields.push({ fid, type: TType.BOOL, value: ctype === 1 });
			} else {
				const type = TTYPE_OF_COMPACT[ctype];
				if (type === undefined) throw new Error(`thrift: invalid compact type ${ctype}`);
				fields.push({ fid, type, value: readValue(r, protocol, type, depth) });
			}
		}
	} else {
		for (;;) {
			const type = r.byte();
			if (type === 0) break; // STOP
			if (!VALID_TYPES.has(type)) throw new Error(`thrift: invalid binary type ${type}`);
			const fid = r.bytes(2).readInt16BE(0);
			fields.push({ fid, type, value: readValue(r, protocol, type, depth) });
		}
	}
	return fields;
}

/**
 * Decode a Thrift message (compact protocol 4 or binary protocol 3) into a
 * field-id tree. Returns { name, protocol, fields, messageType, seqId }
 * (plus `trailing` Buffer when bytes follow the top-level struct), or null
 * when the buffer is not a message this codec can reproduce losslessly.
 */
/** @param {Buffer | Uint8Array | ArrayBuffer} buffer @returns {ThriftTree | null} */
export function decodeThriftTree(buffer) {
	try {
		let buf;
		if (Buffer.isBuffer(buffer)) buf = buffer;
		else if (buffer instanceof Uint8Array) {
			buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		} else if (buffer instanceof ArrayBuffer) buf = Buffer.from(buffer);
		else return null;
		if (buf.length === 0) return null;

		const r = new Reader(buf);
		const first = r.byte();
		let protocol;
		let messageType;
		let seqId;
		let name;
		if (first === 0x82) {
			protocol = 4;
			const versionType = r.byte();
			if ((versionType & 0x1f) !== 1) return null; // compact version 1 only
			messageType = versionType >> 5;
			if (messageType < 1 || messageType > 4) return null;
			const seq = r.varint();
			if (seq > 0xffffffffn) return null;
			seqId = Number(seq);
			const nameLen = r.varint();
			if (nameLen > BigInt(r.remaining)) return null;
			name = new TextDecoder("utf-8", { fatal: true }).decode(r.bytes(Number(nameLen)));
		} else if (first === 0x80) {
			protocol = 3;
			// Strict binary framing: 0x8001_00xx, xx = message type.
			if (r.byte() !== 0x01 || r.byte() !== 0x00) return null;
			messageType = r.byte();
			if (messageType < 1 || messageType > 4) return null;
			const nameLen = r.bytes(4).readInt32BE(0);
			if (nameLen < 0 || nameLen > r.remaining) return null;
			name = new TextDecoder("utf-8", { fatal: true }).decode(r.bytes(nameLen));
			seqId = r.bytes(4).readInt32BE(0);
		} else {
			return null;
		}

		const fields = readStruct(r, protocol, 0);
		const tree = { name, protocol, fields, messageType, seqId };
		if (r.remaining > 0) tree.trailing = Buffer.from(r.bytes(r.remaining));
		return tree;
	} catch {
		return null;
	}
}

// ---------- Encode ----------

function requireInteger(value, what) {
	if (typeof value === "bigint") return value;
	if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
	throw new Error(`thrift: ${what} must be an integer`);
}

function writeValue(w, protocol, type, value, depth) {
	checkDepth(depth);
	switch (type) {
		case TType.BOOL: {
			if (typeof value !== "boolean") throw new Error("thrift: bool value must be a boolean");
			w.byte(protocol === 4 ? (value ? 1 : 2) : value ? 1 : 0);
			break;
		}
		case TType.BYTE: {
			const v = requireInteger(value, "byte");
			if (v < -128n || v > 127n) throw new Error("thrift: byte out of range");
			w.byte(Number(v));
			break;
		}
		case TType.DOUBLE: {
			if (typeof value !== "number") throw new Error("thrift: double value must be a number");
			const b = Buffer.alloc(8);
			if (protocol === 4) b.writeDoubleLE(value);
			else b.writeDoubleBE(value);
			w.bytes(b);
			break;
		}
		case TType.I16:
		case TType.I32: {
			const v = requireInteger(value, type === TType.I16 ? "i16" : "i32");
			if (protocol === 4) {
				// Compact zigzag carries any safe integer; decode is equally
				// permissive so an out-of-range value round-trips.
				toSafeNumber(v, "integer");
				w.zigzag(v);
			} else if (type === TType.I16) {
				if (v < -32768n || v > 32767n) throw new Error("thrift: i16 out of range");
				const b = Buffer.alloc(2);
				b.writeInt16BE(Number(v));
				w.bytes(b);
			} else {
				if (v < -2147483648n || v > 2147483647n) throw new Error("thrift: i32 out of range");
				const b = Buffer.alloc(4);
				b.writeInt32BE(Number(v));
				w.bytes(b);
			}
			break;
		}
		case TType.I64: {
			const v = requireInteger(value, "i64");
			if (v < I64_MIN || v > I64_MAX) throw new Error("thrift: i64 out of range");
			if (protocol === 4) {
				w.zigzag(v);
			} else {
				const b = Buffer.alloc(8);
				b.writeBigInt64BE(v);
				w.bytes(b);
			}
			break;
		}
		case TType.STRING: {
			let b;
			if (Buffer.isBuffer(value)) b = value;
			else if (value instanceof Uint8Array) {
				b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			} else if (typeof value === "string") b = Buffer.from(value, "utf8");
			else throw new Error("thrift: string/binary value must be a Buffer or string");
			if (protocol === 4) {
				w.varint(b.length);
			} else {
				const len = Buffer.alloc(4);
				len.writeInt32BE(b.length);
				w.bytes(len);
			}
			w.bytes(b);
			break;
		}
		case TType.STRUCT: {
			if (!Array.isArray(value)) throw new Error("thrift: struct value must be a Field[]");
			writeStruct(w, protocol, value, depth + 1);
			break;
		}
		case TType.LIST:
		case TType.SET: {
			if (!value || typeof value !== "object" || !Array.isArray(value.items)) {
				throw new Error("thrift: list/set value must be { elemType, items }");
			}
			const { elemType, items } = value;
			if (protocol === 4) {
				const ctype = COMPACT_OF[elemType];
				if (ctype === undefined) throw new Error(`thrift: invalid list element type ${elemType}`);
				if (items.length < 15) {
					w.byte((items.length << 4) | ctype);
				} else {
					w.byte(0xf0 | ctype);
					w.varint(items.length);
				}
			} else {
				if (!VALID_TYPES.has(elemType) && !(elemType === 0 && items.length === 0)) {
					throw new Error(`thrift: invalid list element type ${elemType}`);
				}
				w.byte(elemType);
				const len = Buffer.alloc(4);
				len.writeInt32BE(items.length);
				w.bytes(len);
			}
			for (const item of items) writeValue(w, protocol, elemType, item, depth + 1);
			break;
		}
		case TType.MAP: {
			if (!value || typeof value !== "object" || !Array.isArray(value.entries)) {
				throw new Error("thrift: map value must be { keyType, valueType, entries }");
			}
			const { keyType, valueType, entries } = value;
			if (protocol === 4) {
				if (entries.length === 0) {
					// Compact empty maps carry no key/value types on the wire.
					w.byte(0);
					break;
				}
				const ck = COMPACT_OF[keyType];
				const cv = COMPACT_OF[valueType];
				if (ck === undefined || cv === undefined) {
					throw new Error(`thrift: invalid map key/value type ${keyType}/${valueType}`);
				}
				w.varint(entries.length);
				w.byte((ck << 4) | cv);
			} else {
				const okType = (t) => VALID_TYPES.has(t) || (t === 0 && entries.length === 0);
				if (!okType(keyType) || !okType(valueType)) {
					throw new Error(`thrift: invalid map key/value type ${keyType}/${valueType}`);
				}
				w.byte(keyType);
				w.byte(valueType);
				const len = Buffer.alloc(4);
				len.writeInt32BE(entries.length);
				w.bytes(len);
			}
			for (const entry of entries) {
				if (!Array.isArray(entry) || entry.length !== 2) {
					throw new Error("thrift: map entries must be [key, value] pairs");
				}
				writeValue(w, protocol, keyType, entry[0], depth + 1);
				writeValue(w, protocol, valueType, entry[1], depth + 1);
			}
			break;
		}
		default:
			throw new Error(`thrift: cannot write type ${type}`);
	}
}

function writeStruct(w, protocol, fields, depth) {
	checkDepth(depth);
	if (!Array.isArray(fields)) throw new Error("thrift: fields must be a Field[]");
	let lastFid = 0;
	for (const field of fields) {
		if (!field || typeof field !== "object") throw new Error("thrift: field must be an object");
		const { fid, type, value } = field;
		if (!Number.isInteger(fid)) throw new Error("thrift: field id must be an integer");
		if (!VALID_TYPES.has(type)) throw new Error(`thrift: cannot write type ${type}`);
		if (value === undefined) throw new Error(`thrift: field ${fid} has no value`);
		if (protocol === 4) {
			const ctype = type === TType.BOOL ? (value ? 1 : 2) : COMPACT_OF[type];
			if (type === TType.BOOL && typeof value !== "boolean") {
				throw new Error("thrift: bool value must be a boolean");
			}
			const delta = fid - lastFid;
			if (delta > 0 && delta <= 15) {
				w.byte((delta << 4) | ctype);
			} else {
				w.byte(ctype);
				w.zigzag(fid);
			}
			lastFid = fid;
			if (type !== TType.BOOL) writeValue(w, protocol, type, value, depth);
		} else {
			if (fid < -32768 || fid > 32767) throw new Error("thrift: field id out of i16 range");
			w.byte(type);
			const b = Buffer.alloc(2);
			b.writeInt16BE(fid);
			w.bytes(b);
			writeValue(w, protocol, type, value, depth);
		}
	}
	w.byte(0); // STOP
}

/**
 * Re-encode a tree produced by decodeThriftTree (or built by hand) in its
 * original protocol. `messageType` defaults to 1 (CALL) and `seqId` to 0
 * when absent; `trailing`, when present, is appended verbatim. Throws on a
 * malformed tree rather than silently dropping fields.
 */
/** @param {ThriftTree} tree @returns {Buffer} */
export function encodeThriftTree(tree) {
	if (!tree || typeof tree !== "object") throw new Error("thrift: tree must be an object");
	const { name, protocol, fields } = tree;
	if (typeof name !== "string") throw new Error("thrift: tree.name must be a string");
	if (protocol !== 3 && protocol !== 4) throw new Error("thrift: tree.protocol must be 3 or 4");
	const messageType = tree.messageType ?? 1;
	if (!Number.isInteger(messageType) || messageType < 1 || messageType > 4) {
		throw new Error("thrift: tree.messageType must be 1..4");
	}
	const seqId = tree.seqId ?? 0;
	const w = new Writer();
	const nameBuf = Buffer.from(name, "utf8");
	if (protocol === 4) {
		const seq = requireInteger(seqId, "seqId");
		if (seq < -2147483648n || seq > 4294967295n) throw new Error("thrift: seqId out of range");
		w.bytes([0x82, (messageType << 5) | 1]);
		w.varint(seq < 0n ? seq + 4294967296n : seq);
		w.varint(nameBuf.length);
		w.bytes(nameBuf);
	} else {
		const seq = requireInteger(seqId, "seqId");
		if (seq < -2147483648n || seq > 4294967295n) throw new Error("thrift: seqId out of range");
		w.bytes([0x80, 0x01, 0x00, messageType]);
		const len = Buffer.alloc(4);
		len.writeInt32BE(nameBuf.length);
		w.bytes(len);
		w.bytes(nameBuf);
		const s = Buffer.alloc(4);
		s.writeInt32BE(Number(seq > 2147483647n ? seq - 4294967296n : seq));
		w.bytes(s);
	}
	writeStruct(w, protocol, fields, 0);
	if (tree.trailing !== undefined) {
		if (Buffer.isBuffer(tree.trailing)) w.bytes(tree.trailing);
		else if (tree.trailing instanceof Uint8Array) {
			w.bytes(Buffer.from(tree.trailing.buffer, tree.trailing.byteOffset, tree.trailing.byteLength));
		} else {
			throw new Error("thrift: tree.trailing must be a Buffer");
		}
	}
	return w.buffer();
}

// ---------- Field path access ----------

function isValidPath(fidPath) {
	return Array.isArray(fidPath) && fidPath.length > 0 && fidPath.every((f) => Number.isInteger(f));
}

// Resolve all but the last path element; returns the Field[] that should
// contain the final fid, or undefined when a parent struct is missing.
function parentFields(fields, fidPath) {
	let current = fields;
	for (let i = 0; i < fidPath.length - 1; i++) {
		if (!Array.isArray(current)) return undefined;
		const field = current.find((f) => f && f.fid === fidPath[i]);
		if (!field || field.type !== TType.STRUCT || !Array.isArray(field.value)) return undefined;
		current = field.value;
	}
	return Array.isArray(current) ? current : undefined;
}

/** Look up a field by fid path, e.g. getField(tree.fields, [2, 10]). */
/** @param {ThriftTreeField[]} fields @param {number[]} fidPath @returns {ThriftTreeField | null} */
export function getField(fields, fidPath) {
	if (!isValidPath(fidPath)) return undefined;
	const parent = parentFields(fields, fidPath);
	if (!parent) return undefined;
	return parent.find((f) => f && f.fid === fidPath[fidPath.length - 1]);
}

const CONVERT_FAIL = Symbol("convert-fail");

function inferType(value) {
	if (typeof value === "boolean") return TType.BOOL;
	if (typeof value === "bigint") return TType.I64;
	if (typeof value === "string" || Buffer.isBuffer(value) || value instanceof Uint8Array) {
		return TType.STRING;
	}
	if (typeof value === "number") return Number.isInteger(value) ? TType.I32 : TType.DOUBLE;
	if (Array.isArray(value)) return TType.STRUCT;
	if (value && typeof value === "object") {
		if (Array.isArray(value.entries)) return TType.MAP;
		if (Array.isArray(value.items)) return TType.LIST;
	}
	return undefined;
}

// Coerce a caller-supplied value into the tree representation for `type`.
// `existing` is the field being replaced (for element/key types when a bare
// array/object is given for a collection). Returns CONVERT_FAIL when the
// value cannot represent that type.
function convertValue(type, value, existing, depth = 0) {
	if (depth > MAX_DEPTH) return CONVERT_FAIL;
	switch (type) {
		case TType.BOOL:
			return typeof value === "boolean" ? value : CONVERT_FAIL;
		case TType.BYTE:
		case TType.I16:
		case TType.I32: {
			const range = type === TType.BYTE ? 127 : type === TType.I16 ? 32767 : 2147483647;
			let v;
			if (typeof value === "bigint") {
				if (value < BigInt(-range - 1) || value > BigInt(range)) return CONVERT_FAIL;
				v = Number(value);
			} else if (typeof value === "number" && Number.isInteger(value)) {
				v = value;
			} else return CONVERT_FAIL;
			return v >= -range - 1 && v <= range ? v : CONVERT_FAIL;
		}
		case TType.DOUBLE:
			if (typeof value === "number") return value;
			if (typeof value === "bigint") return Number(value);
			return CONVERT_FAIL;
		case TType.I64: {
			let v;
			if (typeof value === "bigint") v = value;
			else if (typeof value === "number" && Number.isInteger(value)) v = BigInt(value);
			else return CONVERT_FAIL;
			return v >= I64_MIN && v <= I64_MAX ? v : CONVERT_FAIL;
		}
		case TType.STRING:
			if (typeof value === "string") return Buffer.from(value, "utf8");
			if (Buffer.isBuffer(value)) return Buffer.from(value);
			if (value instanceof Uint8Array) {
				return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			}
			return CONVERT_FAIL;
		case TType.STRUCT: {
			if (!Array.isArray(value)) return CONVERT_FAIL;
			for (const f of value) {
				if (!f || typeof f !== "object" || !Number.isInteger(f.fid) || !VALID_TYPES.has(f.type)) {
					return CONVERT_FAIL;
				}
				if (convertValue(f.type, f.value, undefined, depth + 1) === CONVERT_FAIL) {
					return CONVERT_FAIL;
				}
			}
			return value;
		}
		case TType.LIST:
		case TType.SET: {
			let elemType;
			let items;
			if (Array.isArray(value)) {
				// Bare array: take the element type from the existing field,
				// or infer it from the first item.
				elemType = existing?.value?.elemType;
				if (!VALID_TYPES.has(elemType)) {
					if (value.length === 0) return CONVERT_FAIL;
					elemType = inferType(value[0]);
					if (elemType === undefined) return CONVERT_FAIL;
				}
				items = value;
			} else if (value && typeof value === "object" && Array.isArray(value.items)) {
				elemType = value.elemType;
				if (!VALID_TYPES.has(elemType) && !(elemType === 0 && value.items.length === 0)) {
					return CONVERT_FAIL;
				}
				items = value.items;
			} else return CONVERT_FAIL;
			const converted = [];
			for (const item of items) {
				const c = elemType === 0 ? CONVERT_FAIL : convertValue(elemType, item, undefined, depth + 1);
				if (c === CONVERT_FAIL) return CONVERT_FAIL;
				converted.push(c);
			}
			return { elemType, items: converted };
		}
		case TType.MAP: {
			let keyType;
			let valueType;
			let entries;
			if (value && typeof value === "object" && Array.isArray(value.entries)) {
				({ keyType, valueType, entries } = value);
				if (!VALID_TYPES.has(keyType) || !VALID_TYPES.has(valueType)) {
					if (!(entries.length === 0 && (keyType === 0 || valueType === 0))) return CONVERT_FAIL;
					if (!VALID_TYPES.has(keyType) && keyType !== 0) return CONVERT_FAIL;
					if (!VALID_TYPES.has(valueType) && valueType !== 0) return CONVERT_FAIL;
				}
			} else if (value && typeof value === "object" && !Array.isArray(value)) {
				// Plain object: key/value types come from the existing field.
				keyType = existing?.value?.keyType;
				valueType = existing?.value?.valueType;
				if (!VALID_TYPES.has(keyType) || !VALID_TYPES.has(valueType)) return CONVERT_FAIL;
				entries = Object.entries(value).map(([k, v]) => [coerceMapKey(keyType, k), v]);
				if (entries.some(([k]) => k === CONVERT_FAIL)) return CONVERT_FAIL;
			} else return CONVERT_FAIL;
			const converted = [];
			for (const entry of entries) {
				if (!Array.isArray(entry) || entry.length !== 2) return CONVERT_FAIL;
				const k = convertValue(keyType, entry[0], undefined, depth + 1);
				const v = convertValue(valueType, entry[1], undefined, depth + 1);
				if (k === CONVERT_FAIL || v === CONVERT_FAIL) return CONVERT_FAIL;
				converted.push([k, v]);
			}
			return { keyType, valueType, entries: converted };
		}
		default:
			return CONVERT_FAIL;
	}
}

function coerceMapKey(keyType, k) {
	switch (keyType) {
		case TType.STRING:
			return k;
		case TType.BOOL:
			if (k === "true") return true;
			if (k === "false") return false;
			return CONVERT_FAIL;
		case TType.BYTE:
		case TType.I16:
		case TType.I32:
		case TType.DOUBLE: {
			const n = Number(k);
			return k.trim() !== "" && Number.isFinite(n) ? n : CONVERT_FAIL;
		}
		case TType.I64:
			try {
				return BigInt(k);
			} catch {
				return CONVERT_FAIL;
			}
		default:
			return CONVERT_FAIL;
	}
}

/**
 * Replace the value at fidPath, or append a new field at the end of the
 * containing struct when it does not exist yet. `type` defaults to the
 * existing field's type, or is inferred from the value for a new field
 * (string/Buffer -> 11, boolean -> 2, bigint -> 10, integer -> 8,
 * non-integer number -> 4, Field[] -> 12, {items} -> 15, {entries} -> 13).
 * A string value for type 11 is stored as a UTF-8 Buffer. Returns false
 * without mutating when a parent struct is missing or the value cannot
 * represent the type.
 */
/** @param {ThriftTreeField[]} fields @param {number[]} fidPath @param {any} value @param {number} [type] @returns {boolean} */
export function setField(fields, fidPath, value, type) {
	if (!isValidPath(fidPath)) return false;
	if (type !== undefined && !VALID_TYPES.has(type)) return false;
	const parent = parentFields(fields, fidPath);
	if (!parent) return false;
	const fid = fidPath[fidPath.length - 1];
	const existing = parent.find((f) => f && f.fid === fid);
	const effectiveType = type ?? existing?.type ?? inferType(value);
	if (effectiveType === undefined || !VALID_TYPES.has(effectiveType)) return false;
	const converted = convertValue(effectiveType, value, existing);
	if (converted === CONVERT_FAIL) return false;
	if (existing) {
		existing.type = effectiveType;
		existing.value = converted;
	} else {
		parent.push({ fid, type: effectiveType, value: converted });
	}
	return true;
}

/** Remove the first field at fidPath. Returns whether one was removed. */
/** @param {ThriftTreeField[]} fields @param {number[]} fidPath @returns {boolean} */
export function deleteField(fields, fidPath) {
	if (!isValidPath(fidPath)) return false;
	const parent = parentFields(fields, fidPath);
	if (!parent) return false;
	const fid = fidPath[fidPath.length - 1];
	const index = parent.findIndex((f) => f && f.fid === fid);
	if (index === -1) return false;
	parent.splice(index, 1);
	return true;
}

// ---------- Display ----------

function bufferToPlain(buf) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return buf.toString("base64");
	}
}

function plainValue(type, value) {
	switch (type) {
		case TType.STRING:
			if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
				return bufferToPlain(Buffer.isBuffer(value) ? value : Buffer.from(value));
			}
			return value;
		case TType.I64:
			if (typeof value === "bigint") {
				return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
					value <= BigInt(Number.MAX_SAFE_INTEGER)
					? Number(value)
					: value;
			}
			return value;
		case TType.STRUCT:
			return treeToPlain(value);
		case TType.LIST:
		case TType.SET:
			if (!value || !Array.isArray(value.items)) return value;
			return value.items.map((item) => plainValue(value.elemType, item));
		case TType.MAP: {
			if (!value || !Array.isArray(value.entries)) return value;
			const out = {};
			const aggregated = new Set();
			for (const [k, v] of value.entries) {
				const key = plainMapKey(value.keyType, k);
				assignPlain(out, aggregated, key, plainValue(value.valueType, v));
			}
			return out;
		}
		default:
			return value;
	}
}

function plainMapKey(keyType, key) {
	const plain = plainValue(keyType, key);
	if (typeof plain === "string") return plain;
	if (typeof plain === "bigint") return plain.toString();
	if (plain && typeof plain === "object") {
		return JSON.stringify(plain, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
	}
	return String(plain);
}

// Duplicate keys (duplicate fids / map keys) aggregate into an array rather
// than overwriting, so the display form does not silently drop a value.
function assignPlain(out, aggregated, key, value) {
	if (!Object.hasOwn(out, key)) {
		out[key] = value;
	} else if (aggregated.has(key)) {
		out[key].push(value);
	} else {
		out[key] = [out[key], value];
		aggregated.add(key);
	}
}

/**
 * Convert a Field[] to a plain object keyed by fid, for display/logging.
 * Buffers become UTF-8 strings when valid, else base64; i64 bigints become
 * numbers when safely representable (otherwise the bigint is kept); structs
 * become nested objects, lists/sets arrays, maps objects keyed by the
 * stringified key.
 */
/** @param {ThriftTreeField[]} fields @returns {Record<number, any>} */
export function treeToPlain(fields) {
	/** @type {Record<number, any>} */
	const out = {};
	if (!Array.isArray(fields)) return out;
	const aggregated = new Set();
	for (const field of fields) {
		if (!field || typeof field !== "object") continue;
		assignPlain(out, aggregated, String(field.fid), plainValue(field.type, field.value));
	}
	return out;
}
