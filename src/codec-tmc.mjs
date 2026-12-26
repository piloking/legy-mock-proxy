// TMoreCompactProtocol (TMC) decoder for Talk sign-on responses
// (PUSH-REWRITE-DESIGN.md §1, §2.3). Decode only: rewritten responses are
// re-sent as TCompact via codec-thrift.mjs encodeThriftTree.
//
// Wire format, as implemented by linejs base/thrift/readwrite/tmc.ts
// (itself a port of CHRLINE's TMoreCompactProtocol); there is no method
// name header and no on-wire marker distinguishing TMC from TCompact:
//
//   [3 bytes: skipped, contents unknown]
//   [varint headerLen][headerLen bytes: Huffman-coded field type sequence]
//   [varint tableSize][tableSize × 17 bytes: string table entries]
//   [struct body]
//
// The Huffman bitstream (MSB first) encodes the thrift type of every
// struct field in the message, in the order fields are read (preorder:
// a struct field's type, then its nested fields when the value is read).
// Collection element / map key / map value types are NOT in the sequence;
// they ride in the body as compact type nibbles, like TCompact.
//
// A struct body is [varint fieldBitmap][field values in ascending fid
// order], bit n of the bitmap meaning fid n is present. The top-level
// message is a bare struct body (for sync, fid 0 = success). Values:
//   bool   varint 0/1            byte   1 raw byte (signed)
//   double float64 little-endian i16/i32/i64  zigzag varint
//   string varint length + bytes
//   struct bitmap + values       list/set  compact-style header byte
//   map    varint size + [compact key/value nibbles] + entries
// plus two string pseudo-types that only appear as field types:
//   16: zigzag varint delta added to a running string id (starts at 0);
//       the value is the decimal string of the resulting id
//   17: varint index into the string table; each entry is 1 prefix byte
//       plus 16 bytes rendered as hex, i.e. a 33-char id like a mid
// Both decode to plain type 11 string fields holding a Buffer, so the
// resulting tree is fully compatible with codec-thrift.mjs:
//   { name: "", protocol: "tmc", fields, messageType: 2, seqId: 0 }
// with fields { fid, type, value } in codec-thrift value shapes (i64 as
// bigint, string/binary as Buffer, list/set { elemType, items }, map
// { keyType, valueType, entries }, struct as Field[]). To re-send, the
// caller replaces protocol with 4 (and name/messageType as needed) and
// calls encodeThriftTree. name is "" because TMC carries no method name.
//
// linejs decides TMC vs TCompact by "does TMC parsing throw", so this
// decoder is deliberately strict where the reference is lax, to avoid
// accepting a TCompact message as TMC: canonical (minimal) varints,
// bool bytes 0/1 only, i16/i32 range checks, exact end-of-buffer after
// the body, string-table prefix bytes alphanumeric, table index and
// string-id sanity, and at most 3 unconsumed Huffman types (the final
// header byte's padding bits can decode to at most 3 spurious codes).
// Anything rejected returns null; decodeTmcTree never throws.
//
// Deviations that widen the reference (which only handles what sync
// responses need): top-level bitmaps with several fields or fids other
// than 0/1, fids >= 31 (bitmap read as BigInt), and i16 fields (the
// reference has a Huffman code for type 6 but no reader; zigzag varint
// is assumed, as in TCompact). i64 values keep full bigint precision
// where the reference loses it through Number.
//
// Node standard library only; no dependencies.

const MAX_DEPTH = 256;

// Huffman codes for field types, as bit strings (format constants; the
// same table linejs/CHRLINE use). Prefix-free; note 16/17 are the string
// pseudo-types described above.
const HUFFMAN_CODES = new Map([
	["1011", 2], // bool
	["10101001", 3], // byte
	["10101000", 4], // double
	["1010111", 6], // i16
	["01", 8], // i32
	["00", 10], // i64
	["10100", 11], // string
	["1101", 12], // struct
	["1010110", 13], // map
	["1010101", 14], // set
	["1100", 15], // list
	["111", 16], // string id delta
	["100", 17], // string table reference
]);
const MAX_CODE_BITS = 8;

// Compact type nibble -> thrift type (bool nibbles 1 and 2 both mean 2),
// for collection element and map key/value types in the body.
const TTYPE_OF_COMPACT = {
	1: 2,
	2: 2,
	3: 3,
	4: 6,
	5: 8,
	6: 10,
	7: 4,
	8: 11,
	9: 15,
	10: 14,
	11: 13,
	12: 12,
};

// Canonical NaN (0x7ff8000000000000) little-endian, as in codec-thrift: a
// JS number cannot carry a NaN payload through re-encoding, so reject it.
const NAN_LE = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x7f]);

class Reader {
	constructor(buf) {
		this.buf = buf;
		this.pos = 0;
	}
	get remaining() {
		return this.buf.length - this.pos;
	}
	byte() {
		if (this.pos >= this.buf.length) throw new Error("tmc: unexpected end of buffer");
		return this.buf[this.pos++];
	}
	bytes(n) {
		if (!Number.isInteger(n) || n < 0 || n > this.remaining) {
			throw new Error("tmc: unexpected end of buffer");
		}
		const out = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}
	// Unsigned varint, canonical (minimal) encoding only. maxBytes bounds
	// the value: 10 bytes for 64-bit quantities, more for field bitmaps
	// (bit n = fid n, so wide fids need a wide bitmap).
	varint(maxBytes = 10) {
		let result = 0n;
		let shift = 0n;
		for (let i = 0; ; i++) {
			if (i >= maxBytes) throw new Error("tmc: varint too long");
			const b = this.byte();
			if (maxBytes === 10 && i === 9 && b > 1) throw new Error("tmc: varint too long");
			result |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) {
				let v = result;
				let need = 1;
				while (v >= 0x80n) {
					v >>= 7n;
					need++;
				}
				if (need !== i + 1) throw new Error("tmc: non-canonical varint");
				return result;
			}
			shift += 7n;
		}
	}
	zigzag() {
		const v = this.varint();
		return (v >> 1n) ^ -(v & 1n);
	}
}

function checkDepth(depth) {
	if (depth > MAX_DEPTH) throw new Error("tmc: nesting too deep");
}

function toRangedNumber(v, min, max, what) {
	if (v < BigInt(min) || v > BigInt(max)) throw new Error(`tmc: ${what} out of range`);
	return Number(v);
}

// Decode the Huffman header into the field type sequence. Trailing bits
// that form only a partial code are final-byte padding and are dropped;
// complete codes decoded from padding bits stay in the sequence and are
// accounted for by the caller's leftover check.
function decodeTypeSequence(headerBytes) {
	const types = [];
	let bits = "";
	for (const byte of headerBytes) {
		for (let mask = 0x80; mask !== 0; mask >>= 1) {
			bits += byte & mask ? "1" : "0";
			const type = HUFFMAN_CODES.get(bits);
			if (type !== undefined) {
				types.push(type);
				bits = "";
			} else if (bits.length >= MAX_CODE_BITS) {
				// Unreachable with the table above (every 8-bit string has
				// a code as a prefix), but keeps the decoder total.
				throw new Error("tmc: invalid Huffman code");
			}
		}
	}
	return types;
}

class Decoder {
	constructor(buf) {
		this.reader = new Reader(buf);
		this.types = [];
		this.typeIndex = 0;
		this.stringTable = [];
		this.lastStringId = 0n;
	}

	nextType() {
		if (this.typeIndex >= this.types.length) {
			throw new Error("tmc: field type sequence exhausted");
		}
		return this.types[this.typeIndex++];
	}

	// Read a value whose thrift type is already known. Field types come
	// from the Huffman sequence (and may be 16/17); collection element and
	// map key/value types come from compact nibbles (never 16/17). The
	// returned { type, value } normalizes 16/17 to type 11.
	readValue(type, depth) {
		checkDepth(depth);
		const r = this.reader;
		switch (type) {
			case 2: {
				const v = r.varint();
				if (v !== 0n && v !== 1n) throw new Error("tmc: invalid bool varint");
				return { type, value: v === 1n };
			}
			case 3: {
				const b = r.byte();
				return { type, value: b > 127 ? b - 256 : b };
			}
			case 4: {
				const raw = r.bytes(8);
				const value = raw.readDoubleLE(0);
				if (Number.isNaN(value) && !raw.equals(NAN_LE)) {
					throw new Error("tmc: non-canonical NaN payload");
				}
				return { type, value };
			}
			case 6:
				return { type, value: toRangedNumber(r.zigzag(), -32768, 32767, "i16") };
			case 8:
				return {
					type,
					value: toRangedNumber(r.zigzag(), -2147483648, 2147483647, "i32"),
				};
			case 10:
				return { type, value: r.zigzag() };
			case 11: {
				const len = r.varint();
				if (len > BigInt(r.remaining)) throw new Error("tmc: string length out of range");
				return { type, value: Buffer.from(r.bytes(Number(len))) };
			}
			case 12:
				return { type, value: this.readStruct(depth + 1) };
			case 14:
			case 15: {
				const header = r.byte();
				const elemType = TTYPE_OF_COMPACT[header & 0x0f];
				if (elemType === undefined) throw new Error("tmc: invalid list element type");
				let size = header >> 4;
				if (size === 15) {
					const wide = r.varint();
					if (wide < 15n) throw new Error("tmc: non-canonical list header");
					size = wide;
				} else {
					size = BigInt(size);
				}
				// Every element occupies at least one byte on the wire.
				if (size > BigInt(r.remaining)) throw new Error("tmc: list size out of range");
				const items = [];
				for (let i = 0n; i < size; i++) {
					items.push(this.readValue(elemType, depth + 1).value);
				}
				return { type, value: { elemType, items } };
			}
			case 13: {
				const size = r.varint();
				if (size === 0n) return { type, value: { keyType: 0, valueType: 0, entries: [] } };
				const kv = r.byte();
				const keyType = TTYPE_OF_COMPACT[kv >> 4];
				const valueType = TTYPE_OF_COMPACT[kv & 0x0f];
				if (keyType === undefined || valueType === undefined) {
					throw new Error("tmc: invalid map key/value type");
				}
				// Every entry occupies at least two bytes (key + value).
				if (size > BigInt(r.remaining)) throw new Error("tmc: map size out of range");
				const entries = [];
				for (let i = 0n; i < size; i++) {
					const k = this.readValue(keyType, depth + 1).value;
					const v = this.readValue(valueType, depth + 1).value;
					entries.push([k, v]);
				}
				return { type, value: { keyType, valueType, entries } };
			}
			case 16: {
				const stringId = this.lastStringId + r.zigzag();
				if (stringId < 0n) throw new Error("tmc: negative string id");
				this.lastStringId = stringId;
				return { type: 11, value: Buffer.from(stringId.toString(), "utf8") };
			}
			case 17: {
				const index = r.varint();
				if (index >= BigInt(this.stringTable.length)) {
					throw new Error("tmc: string table index out of range");
				}
				return { type: 11, value: Buffer.from(this.stringTable[Number(index)], "utf8") };
			}
			default:
				throw new Error(`tmc: cannot read type ${type}`);
		}
	}

	// Struct body: field bitmap varint, then each present field's value in
	// ascending fid order, taking field types from the Huffman sequence.
	readStruct(depth) {
		checkDepth(depth);
		const bitmap = this.reader.varint(32);
		const fields = [];
		for (let fid = 0; bitmap >> BigInt(fid) !== 0n; fid++) {
			if (((bitmap >> BigInt(fid)) & 1n) === 0n) continue;
			const { type, value } = this.readValue(this.nextType(), depth);
			fields.push({ fid, type, value });
		}
		return fields;
	}

	decode() {
		const r = this.reader;
		// 3 leading bytes of unknown meaning, skipped like the reference.
		// A 4-byte buffer is invalid there too (header length alone).
		if (r.remaining <= 4) throw new Error("tmc: buffer too short");
		r.bytes(3);
		const headerLen = r.varint();
		if (headerLen > BigInt(r.remaining)) throw new Error("tmc: header length out of range");
		this.types = decodeTypeSequence(r.bytes(Number(headerLen)));

		const tableSize = r.varint();
		if (tableSize > BigInt(Math.floor(r.remaining / 17))) {
			throw new Error("tmc: string table size out of range");
		}
		for (let i = 0n; i < tableSize; i++) {
			const entry = r.bytes(17);
			const prefix = entry[0];
			const alnum =
				(prefix >= 0x30 && prefix <= 0x39) ||
				(prefix >= 0x41 && prefix <= 0x5a) ||
				(prefix >= 0x61 && prefix <= 0x7a);
			if (!alnum) throw new Error("tmc: invalid string table prefix");
			this.stringTable.push(
				String.fromCharCode(prefix) + entry.subarray(1).toString("hex"),
			);
		}

		const fields = this.readStruct(0);
		if (r.remaining !== 0) throw new Error("tmc: trailing bytes after message body");
		// Padding bits in the final header byte decode to at most 3 extra
		// codes (7 bits, shortest code 2 bits); more leftovers mean the
		// header did not describe this body.
		if (this.types.length - this.typeIndex > 3) {
			throw new Error("tmc: unconsumed field types in header");
		}
		return { name: "", protocol: "tmc", fields, messageType: 2, seqId: 0 };
	}
}

/**
 * Decode a TMoreCompactProtocol message into a codec-thrift-compatible
 * tree { name: "", protocol: "tmc", fields, messageType: 2, seqId: 0 },
 * or null when the buffer is not a well-formed TMC message. Never throws.
 */
/** @param {Buffer | Uint8Array | ArrayBuffer} buffer @returns {object | null} */
export function decodeTmcTree(buffer) {
	try {
		let buf;
		if (Buffer.isBuffer(buffer)) buf = buffer;
		else if (buffer instanceof Uint8Array) {
			buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		} else if (buffer instanceof ArrayBuffer) buf = Buffer.from(buffer);
		else return null;
		return new Decoder(buf).decode();
	} catch {
		return null;
	}
}
