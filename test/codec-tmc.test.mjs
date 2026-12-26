import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeTmcTree } from "../src/codec-tmc.mjs";
import { decodeThriftTree, encodeThriftTree } from "../src/codec-thrift.mjs";

// Test-side TMC encoder, built from the wire format (linejs tmc.ts):
// [3 skipped bytes][varint headerLen][Huffman field-type sequence]
// [varint tableSize][17-byte string table entries][struct body].
// Field types are listed in read order (preorder); struct bodies are a
// field bitmap varint followed by values in ascending fid order.
const HUFFMAN = {
	2: "1011",
	3: "10101001",
	4: "10101000",
	6: "1010111",
	8: "01",
	10: "00",
	11: "10100",
	12: "1101",
	13: "1010110",
	14: "1010101",
	15: "1100",
	16: "111",
	17: "100",
};

function varint(value) {
	let v = BigInt(value);
	const out = [];
	do {
		let b = Number(v & 0x7fn);
		v >>= 7n;
		if (v > 0n) b |= 0x80;
		out.push(b);
	} while (v > 0n);
	return Buffer.from(out);
}

function zigzag(value) {
	const v = BigInt(value);
	return varint((v << 1n) ^ (v >> 63n));
}

function bitmap(fids) {
	let bits = 0n;
	for (const fid of fids) bits |= 1n << BigInt(fid);
	return varint(bits);
}

function str(value) {
	const body = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
	return Buffer.concat([varint(body.length), body]);
}

// table entries: 33-char strings (prefix char + 32 hex chars) or raw
// 17-byte Buffers.
function encodeTmc(types, table, body, prefix = Buffer.from([1, 2, 3])) {
	const bits = types.map((t) => HUFFMAN[t]).join("");
	const header = Buffer.alloc(Math.ceil(bits.length / 8));
	for (let i = 0; i < bits.length; i++) {
		if (bits[i] === "1") header[i >> 3] |= 0x80 >> (i & 7);
	}
	const tableBytes = table.map((entry) =>
		Buffer.isBuffer(entry)
			? entry
			: Buffer.concat([
					Buffer.from(entry[0], "ascii"),
					Buffer.from(entry.slice(1), "hex"),
				]),
	);
	return Buffer.concat([
		prefix,
		varint(header.length),
		header,
		varint(table.length),
		...tableBytes,
		body,
	]);
}

const MID_A = `u${"a".repeat(32)}`;
const MID_B = `c${"0123456789abcdef".repeat(2)}`;

// sync_result-shaped message: fid0 struct holding a list of operation
// structs (with nested message structs using string-table and string-id
// fields), plus one field of every other type.
function richMessage() {
	const op = (revision, type, from, text, tableIndex, idDelta) =>
		Buffer.concat([
			bitmap([1, 3, 10, 20]),
			zigzag(revision),
			zigzag(type),
			str(from),
			bitmap([1, 2, 3]),
			str(text),
			varint(tableIndex),
			zigzag(idDelta),
		]);
	const double = Buffer.alloc(8);
	double.writeDoubleLE(1.5);
	const body = Buffer.concat([
		bitmap([0]),
		bitmap([1, 2, 3, 4, 5, 6, 7, 8]),
		Buffer.from([(2 << 4) | 12]), // list<struct>, 2 items
		op(1234567890123n, 5, "u-from", "hello", 0, 987654321),
		op(-1n, -2147483648, "", "second", 1, -1000),
		varint(1), // fid2 bool true
		varint(2),
		Buffer.from([(8 << 4) | 5]), // map<string, i32>
		str("k"),
		zigzag(7),
		str("kk"),
		zigzag(-1),
		Buffer.from([(3 << 4) | 5]), // set<i32>, 3 items
		zigzag(1),
		zigzag(-2),
		zigzag(300),
		double, // fid5
		Buffer.from([0xfb]), // fid6 byte -5
		zigzag(-300), // fid7 i16
		str("héllo"), // fid8 string
	]);
	const opTypes = [10, 8, 11, 12, 11, 17, 16];
	const types = [12, 15, ...opTypes, ...opTypes, 2, 13, 14, 4, 3, 6, 11];
	return encodeTmc(types, [MID_A, MID_B], body);
}

const richFields = [
	{
		fid: 0,
		type: 12,
		value: [
			{
				fid: 1,
				type: 15,
				value: {
					elemType: 12,
					items: [
						[
							{ fid: 1, type: 10, value: 1234567890123n },
							{ fid: 3, type: 8, value: 5 },
							{ fid: 10, type: 11, value: Buffer.from("u-from") },
							{
								fid: 20,
								type: 12,
								value: [
									{ fid: 1, type: 11, value: Buffer.from("hello") },
									{ fid: 2, type: 11, value: Buffer.from(MID_A) },
									{ fid: 3, type: 11, value: Buffer.from("987654321") },
								],
							},
						],
						[
							{ fid: 1, type: 10, value: -1n },
							{ fid: 3, type: 8, value: -2147483648 },
							{ fid: 10, type: 11, value: Buffer.alloc(0) },
							{
								fid: 20,
								type: 12,
								value: [
									{ fid: 1, type: 11, value: Buffer.from("second") },
									{ fid: 2, type: 11, value: Buffer.from(MID_B) },
									{ fid: 3, type: 11, value: Buffer.from("987653321") },
								],
							},
						],
					],
				},
			},
			{ fid: 2, type: 2, value: true },
			{
				fid: 3,
				type: 13,
				value: {
					keyType: 11,
					valueType: 8,
					entries: [
						[Buffer.from("k"), 7],
						[Buffer.from("kk"), -1],
					],
				},
			},
			{ fid: 4, type: 14, value: { elemType: 8, items: [1, -2, 300] } },
			{ fid: 5, type: 4, value: 1.5 },
			{ fid: 6, type: 3, value: -5 },
			{ fid: 7, type: 6, value: -300 },
			{ fid: 8, type: 11, value: Buffer.from("héllo", "utf8") },
		],
	},
];

test("decodes a sync-shaped TMC message into a codec-thrift tree", () => {
	const tree = decodeTmcTree(richMessage());
	assert.ok(tree, "decode should succeed");
	assert.equal(tree.name, "");
	assert.equal(tree.protocol, "tmc");
	assert.equal(tree.messageType, 2);
	assert.equal(tree.seqId, 0);
	assert.deepEqual(tree.fields, richFields);
});

test("re-sending as TCompact (protocol 4) preserves fields", () => {
	const tree = decodeTmcTree(richMessage());
	const wire = encodeThriftTree({ ...tree, name: "sync", protocol: 4 });
	const back = decodeThriftTree(wire);
	assert.ok(back, "TCompact re-decode should succeed");
	assert.equal(back.name, "sync");
	assert.equal(back.protocol, 4);
	assert.deepEqual(back.fields, richFields);
});

test("empty message and multiple top-level fields", () => {
	const empty = decodeTmcTree(encodeTmc([], [], bitmap([])));
	assert.deepEqual(empty.fields, []);

	const two = decodeTmcTree(
		encodeTmc([8, 11], [], Buffer.concat([bitmap([0, 1]), zigzag(42), str("e")])),
	);
	assert.deepEqual(two.fields, [
		{ fid: 0, type: 8, value: 42 },
		{ fid: 1, type: 11, value: Buffer.from("e") },
	]);
});

test("fids beyond 31 via wide bitmap", () => {
	const tree = decodeTmcTree(
		encodeTmc([8], [], Buffer.concat([bitmap([40]), zigzag(-7)])),
	);
	assert.deepEqual(tree.fields, [{ fid: 40, type: 8, value: -7 }]);
});

test("wide list header, empty collections, bool elements", () => {
	const items = Array.from({ length: 20 }, (_, i) => i - 10);
	const body = Buffer.concat([
		bitmap([1, 2, 3, 4]),
		Buffer.from([0xf5]), // list<i32>, count follows as varint
		varint(20),
		...items.map(zigzag),
		varint(0), // empty map
		Buffer.from([0x08]), // list<string>, 0 items
		Buffer.from([(3 << 4) | 1]), // list<bool> (compact nibble 1), 3 items
		varint(1),
		varint(0),
		varint(1),
	]);
	const tree = decodeTmcTree(encodeTmc([15, 13, 15, 15], [], body));
	assert.deepEqual(tree.fields, [
		{ fid: 1, type: 15, value: { elemType: 8, items } },
		{ fid: 2, type: 13, value: { keyType: 0, valueType: 0, entries: [] } },
		{ fid: 3, type: 15, value: { elemType: 11, items: [] } },
		{ fid: 4, type: 15, value: { elemType: 2, items: [true, false, true] } },
	]);
});

test("rejects truncated, trailing, and non-TMC input", () => {
	const wire = richMessage();
	assert.equal(decodeTmcTree(wire.subarray(0, wire.length - 1)), null);
	assert.equal(decodeTmcTree(Buffer.concat([wire, Buffer.from([0])])), null);
	assert.equal(decodeTmcTree(Buffer.alloc(0)), null);
	assert.equal(decodeTmcTree(Buffer.from([1, 2, 3, 4])), null);
	assert.equal(decodeTmcTree(null), null);
	assert.equal(decodeTmcTree("sync"), null);
	// A TCompact sync_result must not be accepted as TMC (the caller
	// falls back to TCompact when this returns null).
	const compact = encodeThriftTree({
		name: "sync",
		protocol: 4,
		messageType: 2,
		seqId: 0,
		fields: richFields,
	});
	assert.equal(decodeTmcTree(compact), null);
});

test("rejects invalid field values", () => {
	// String table index out of range.
	assert.equal(
		decodeTmcTree(encodeTmc([17], [MID_A], Buffer.concat([bitmap([1]), varint(1)]))),
		null,
	);
	// Bool varint other than 0/1.
	assert.equal(
		decodeTmcTree(encodeTmc([2], [], Buffer.concat([bitmap([1]), varint(2)]))),
		null,
	);
	// i32 out of range.
	assert.equal(
		decodeTmcTree(encodeTmc([8], [], Buffer.concat([bitmap([1]), zigzag(2147483648)]))),
		null,
	);
	// String id going negative.
	assert.equal(
		decodeTmcTree(encodeTmc([16], [], Buffer.concat([bitmap([1]), zigzag(-5)]))),
		null,
	);
	// Non-alphanumeric string table prefix.
	const badEntry = Buffer.concat([Buffer.from("!"), Buffer.alloc(16)]);
	assert.equal(
		decodeTmcTree(encodeTmc([17], [badEntry], Buffer.concat([bitmap([1]), varint(0)]))),
		null,
	);
	// Header describing far more fields than the body holds.
	assert.equal(
		decodeTmcTree(
			encodeTmc([8, 8, 8, 8, 8], [], Buffer.concat([bitmap([1]), zigzag(1)])),
		),
		null,
	);
	// Non-canonical (overlong) varint for the header length.
	const overlong = Buffer.concat([
		Buffer.from([1, 2, 3, 0x81, 0x00]), // headerLen 1 in 2 bytes
		Buffer.from([0x40]), // one i32 code + padding
		varint(0),
		bitmap([1]),
		zigzag(1),
	]);
	assert.equal(decodeTmcTree(overlong), null);
});
