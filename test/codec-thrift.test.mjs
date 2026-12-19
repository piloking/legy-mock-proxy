import { test } from "node:test";
import assert from "node:assert/strict";
import { writeMessage } from "../src/thrift.mjs";
import {
	decodeThriftTree,
	encodeThriftTree,
	getField,
	setField,
	deleteField,
	treeToPlain,
} from "../src/codec-thrift.mjs";

// Rich message covering every type, nested struct, list of structs, map
// with struct values, set, binary that is not UTF-8, empty collections.
const richFields = [
	[11, 1, "hello"],
	[8, 2, -42],
	[10, 3, 1234567890123],
	[2, 4, true],
	[2, 5, false],
	[12, 6, [[11, 1, "nested"], [15, 2, [11, ["a", "b"]]], [8, 3, 7]]],
	[15, 7, [12, [[[11, 1, "x"]], [[11, 1, "y"], [8, 2, 2]]]]],
	[13, 8, [11, 12, { k: [[8, 1, 1]] }]],
	[13, 9, [8, 11, { 1: "one", "-2": "minus" }]],
	[11, 10, Buffer.from([0, 1, 2, 255])],
	[4, 11, 1.5],
	[14, 12, [11, ["x", "y"]]],
	[3, 13, -5],
	[6, 14, -300],
	[15, 15, [2, [true, false, true]]],
	[15, 16, [11, []]],
	[13, 17, [11, 11, {}]],
	[15, 18, [8, Array.from({ length: 20 }, (_, i) => i - 10)]],
];

for (const protocol of [4, 3]) {
	test(`protocol ${protocol}: writeMessage decode->encode is byte-identical`, () => {
		const buf = writeMessage(richFields, "testMethod", protocol);
		const tree = decodeThriftTree(buf);
		assert.ok(tree, "decode should succeed");
		assert.equal(tree.name, "testMethod");
		assert.equal(tree.protocol, protocol);
		assert.equal(tree.messageType, 1);
		assert.equal(tree.seqId, 0);
		// writeMessage appends one extra 0x00 after the struct STOP.
		assert.deepEqual(tree.trailing, Buffer.from([0]));
		assert.ok(encodeThriftTree(tree).equals(buf));
	});

	test(`protocol ${protocol}: decoded value shapes`, () => {
		const tree = decodeThriftTree(writeMessage(richFields, "m", protocol));
		const f = (fid) => getField(tree.fields, [fid]);
		assert.deepEqual(f(1), { fid: 1, type: 11, value: Buffer.from("hello") });
		assert.equal(f(2).value, -42);
		assert.equal(f(3).value, 1234567890123n);
		assert.equal(typeof f(3).value, "bigint");
		assert.equal(f(4).value, true);
		assert.equal(f(5).value, false);
		// Nested struct is a Field[]; fid path lookup reaches into it.
		assert.ok(Array.isArray(f(6).value));
		assert.deepEqual(getField(tree.fields, [6, 1]).value, Buffer.from("nested"));
		assert.deepEqual(getField(tree.fields, [6, 2]).value, {
			elemType: 11,
			items: [Buffer.from("a"), Buffer.from("b")],
		});
		// List of structs: items are Field[].
		assert.equal(f(7).value.elemType, 12);
		assert.deepEqual(f(7).value.items[0], [{ fid: 1, type: 11, value: Buffer.from("x") }]);
		// Map with struct values: entries are [key, Field[]] pairs.
		assert.equal(f(8).value.keyType, 11);
		assert.equal(f(8).value.valueType, 12);
		assert.deepEqual(f(8).value.entries, [
			[Buffer.from("k"), [{ fid: 1, type: 8, value: 1 }]],
		]);
		assert.deepEqual(f(9).value.entries, [
			[1, Buffer.from("one")],
			[-2, Buffer.from("minus")],
		]);
		assert.deepEqual(f(10).value, Buffer.from([0, 1, 2, 255]));
		assert.equal(f(11).value, 1.5);
		assert.deepEqual(f(12).value, { elemType: 11, items: [Buffer.from("x"), Buffer.from("y")] });
		assert.equal(f(13).value, -5);
		assert.equal(f(14).value, -300);
		assert.deepEqual(f(15).value, { elemType: 2, items: [true, false, true] });
		assert.deepEqual(f(16).value, { elemType: 11, items: [] });
		if (protocol === 4) {
			// Compact empty map carries no key/value types on the wire.
			assert.deepEqual(f(17).value, { keyType: 0, valueType: 0, entries: [] });
		} else {
			assert.deepEqual(f(17).value, { keyType: 11, valueType: 11, entries: [] });
		}
		assert.equal(f(18).value.items.length, 20);
	});
}

test("unknown fids, out-of-order and duplicate fids are preserved", () => {
	for (const protocol of [4, 3]) {
		const fields = [
			[11, 999, "unknown"],
			[8, 2, 1],
			[11, 2, "duplicate fid, different type"],
			[12, 500, [[11, 777, "deep unknown"]]],
			[8, 1, 2],
		];
		const buf = writeMessage(fields, "mystery", protocol);
		const tree = decodeThriftTree(buf);
		assert.ok(tree);
		assert.deepEqual(tree.fields.map((f) => f.fid), [999, 2, 2, 500, 1]);
		assert.ok(encodeThriftTree(tree).equals(buf));
		// First duplicate wins for lookup.
		assert.equal(getField(tree.fields, [2]).value, 1);
	}
});

test("messageType and seqId survive a round-trip", () => {
	// Compact: patch writeMessage output (type byte, seqid varint).
	const compact = Buffer.from(writeMessage([[8, 1, 1]], "m", 4));
	compact[1] = (2 << 5) | 1; // REPLY
	compact[2] = 42; // seqId
	const ct = decodeThriftTree(compact);
	assert.equal(ct.messageType, 2);
	assert.equal(ct.seqId, 42);
	assert.ok(encodeThriftTree(ct).equals(compact));

	// Binary: header 4 + nameLen 4 + name 1 + seqId 4.
	const binary = Buffer.from(writeMessage([[8, 1, 1]], "m", 3));
	binary[3] = 3; // EXCEPTION
	binary.writeInt32BE(-7, 9);
	const bt = decodeThriftTree(binary);
	assert.equal(bt.messageType, 3);
	assert.equal(bt.seqId, -7);
	assert.ok(encodeThriftTree(bt).equals(binary));
});

test("hand-built tree encodes and round-trips (i64 extremes, -0, NaN, empty struct)", () => {
	for (const protocol of [4, 3]) {
		const tree = {
			name: "handBuilt",
			protocol,
			fields: [
				{ fid: 1, type: 10, value: 9223372036854775807n },
				{ fid: 2, type: 10, value: -9223372036854775808n },
				{ fid: 3, type: 4, value: -0 },
				{ fid: 4, type: 4, value: NaN },
				{ fid: 5, type: 12, value: [] },
				{ fid: 6, type: 13, value: { keyType: 10, valueType: 2, entries: [[5n, true]] } },
				{ fid: 7, type: 15, value: { elemType: 13, items: [{ keyType: 11, valueType: 8, entries: [[Buffer.from("a"), 1]] }] } },
			],
		};
		const buf = encodeThriftTree(tree);
		const back = decodeThriftTree(buf);
		assert.ok(back);
		assert.equal(back.trailing, undefined);
		assert.ok(encodeThriftTree(back).equals(buf));
		assert.equal(getField(back.fields, [1]).value, 9223372036854775807n);
		assert.equal(getField(back.fields, [2]).value, -9223372036854775808n);
		assert.ok(Object.is(getField(back.fields, [3]).value, -0));
		assert.ok(Number.isNaN(getField(back.fields, [4]).value));
		assert.deepEqual(getField(back.fields, [5]).value, []);
	}
});

test("decoded buffers are copies, not views into the input", () => {
	const buf = writeMessage([[11, 1, "hello"]], "m", 4);
	const tree = decodeThriftTree(buf);
	buf.fill(0x58);
	assert.deepEqual(getField(tree.fields, [1]).value, Buffer.from("hello"));
});

test("getField / setField / deleteField", () => {
	const tree = decodeThriftTree(
		writeMessage(
			[
				[11, 1, "before"],
				[12, 2, [[8, 10, 1], [11, 11, "inner"]]],
			],
			"m",
			4,
		),
	);
	assert.equal(getField(tree.fields, [2, 10]).value, 1);
	assert.equal(getField(tree.fields, [2, 99]), undefined);
	assert.equal(getField(tree.fields, [99, 1]), undefined);
	assert.equal(getField(tree.fields, [1, 1]), undefined); // not a struct
	assert.equal(getField(tree.fields, []), undefined);

	// Replace existing (type kept, string -> Buffer).
	assert.equal(setField(tree.fields, [1], "after"), true);
	assert.deepEqual(getField(tree.fields, [1]), { fid: 1, type: 11, value: Buffer.from("after") });
	// Replace nested.
	assert.equal(setField(tree.fields, [2, 10], 99), true);
	assert.equal(getField(tree.fields, [2, 10]).value, 99);
	// Create missing field at the end of the containing struct.
	assert.equal(setField(tree.fields, [2, 12], "new", 11), true);
	assert.deepEqual(getField(tree.fields, [2]).value.map((f) => f.fid), [10, 11, 12]);
	assert.deepEqual(getField(tree.fields, [2, 12]).value, Buffer.from("new"));
	// Create top-level with inferred types.
	assert.equal(setField(tree.fields, [3], 123n), true);
	assert.deepEqual(getField(tree.fields, [3]), { fid: 3, type: 10, value: 123n });
	assert.equal(setField(tree.fields, [4], true), true);
	assert.equal(getField(tree.fields, [4]).type, 2);
	assert.equal(setField(tree.fields, [5], 1.25), true);
	assert.equal(getField(tree.fields, [5]).type, 4);
	// Explicit type change on an existing field.
	assert.equal(setField(tree.fields, [3], "now a string", 11), true);
	assert.deepEqual(getField(tree.fields, [3]), { fid: 3, type: 11, value: Buffer.from("now a string") });
	// Number for an i64 field is converted to bigint.
	assert.equal(setField(tree.fields, [6], 7, 10), true);
	assert.equal(getField(tree.fields, [6]).value, 7n);
	// Missing parent struct / non-struct parent / bad value: false, no mutation.
	assert.equal(setField(tree.fields, [99, 1], "x", 11), false);
	assert.equal(setField(tree.fields, [1, 1], "x", 11), false);
	assert.equal(setField(tree.fields, [1], 42), false); // number into string field
	assert.deepEqual(getField(tree.fields, [1]).value, Buffer.from("after"));
	assert.equal(setField(tree.fields, [], "x"), false);

	// The mutated tree still encodes and decodes to the same values.
	const back = decodeThriftTree(encodeThriftTree(tree));
	assert.deepEqual(getField(back.fields, [1]).value, Buffer.from("after"));
	assert.equal(getField(back.fields, [2, 10]).value, 99);
	assert.deepEqual(getField(back.fields, [2, 12]).value, Buffer.from("new"));

	// Delete.
	assert.equal(deleteField(tree.fields, [2, 11]), true);
	assert.equal(getField(tree.fields, [2, 11]), undefined);
	assert.equal(deleteField(tree.fields, [2, 11]), false);
	assert.equal(deleteField(tree.fields, [99]), false);
	assert.equal(deleteField(tree.fields, []), false);
	assert.equal(deleteField(tree.fields, [4]), true);
	assert.equal(getField(tree.fields, [4]), undefined);
});

test("setField collection conveniences", () => {
	const tree = decodeThriftTree(
		writeMessage(
			[
				[15, 1, [11, ["a"]]],
				[13, 2, [11, 8, { a: 1 }]],
			],
			"m",
			4,
		),
	);
	// Bare array reuses the existing element type; strings become Buffers.
	assert.equal(setField(tree.fields, [1], ["x", "y"]), true);
	assert.deepEqual(getField(tree.fields, [1]).value, {
		elemType: 11,
		items: [Buffer.from("x"), Buffer.from("y")],
	});
	// Plain object reuses the existing map key/value types.
	assert.equal(setField(tree.fields, [2], { b: 2 }), true);
	assert.deepEqual(getField(tree.fields, [2]).value.entries, [[Buffer.from("b"), 2]]);
	// Full shape for a new field.
	assert.equal(
		setField(tree.fields, [3], { elemType: 8, items: [1, 2] }, 14),
		true,
	);
	assert.equal(getField(tree.fields, [3]).type, 14);
	assert.ok(decodeThriftTree(encodeThriftTree(tree)));
});

test("treeToPlain", () => {
	const tree = decodeThriftTree(writeMessage(richFields, "m", 4));
	const plain = treeToPlain(tree.fields);
	assert.equal(plain[1], "hello");
	assert.equal(plain[2], -42);
	assert.equal(plain[3], 1234567890123); // safe bigint -> number
	assert.equal(plain[4], true);
	assert.deepEqual(plain[6], { 1: "nested", 2: ["a", "b"], 3: 7 });
	assert.deepEqual(plain[7], [{ 1: "x" }, { 1: "y", 2: 2 }]);
	assert.deepEqual(plain[8], { k: { 1: 1 } });
	assert.deepEqual(plain[9], { 1: "one", "-2": "minus" });
	assert.equal(plain[10], Buffer.from([0, 1, 2, 255]).toString("base64")); // not UTF-8
	assert.equal(plain[11], 1.5);
	assert.deepEqual(plain[12], ["x", "y"]);
	assert.deepEqual(plain[16], []);
	assert.deepEqual(plain[17], {});

	// Unsafe bigint stays a bigint; duplicate fids aggregate into an array.
	const manual = treeToPlain([
		{ fid: 1, type: 10, value: 9223372036854775807n },
		{ fid: 2, type: 8, value: 1 },
		{ fid: 2, type: 8, value: 2 },
		{ fid: 3, type: 11, value: Buffer.from("日本語") },
	]);
	assert.equal(manual[1], 9223372036854775807n);
	assert.deepEqual(manual[2], [1, 2]);
	assert.equal(manual[3], "日本語");
	assert.deepEqual(treeToPlain([]), {});
});

test("broken buffers decode to null", () => {
	const good = writeMessage(richFields, "testMethod", 4);
	const goodBinary = writeMessage(richFields, "testMethod", 3);
	const cases = [
		null,
		undefined,
		"not a buffer",
		42,
		Buffer.alloc(0),
		Buffer.from([0x00]),
		Buffer.from([0x82]), // truncated compact header
		Buffer.from([0x82, 0x21]), // truncated before seqid/name
		Buffer.from([0x82, 0x02, 0x00, 0x00, 0x00]), // bad compact version
		Buffer.from([0x80, 0x01, 0x00]), // truncated binary header
		Buffer.from([0x80, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // bad binary version
		Buffer.from("{\"json\":true}"),
		Buffer.from([0xff, 0xfe, 0xfd]),
	];
	// Every proper prefix of a valid message is broken (the last byte of
	// writeMessage output is the trailing 0x00, so exclude that prefix).
	for (let n = 1; n < good.length - 1; n++) cases.push(good.subarray(0, n));
	for (let n = 1; n < goodBinary.length - 1; n++) cases.push(goodBinary.subarray(0, n));
	for (const buf of cases) {
		assert.equal(decodeThriftTree(buf), null, `expected null for ${String(buf).slice(0, 40)}`);
	}
});

test("non-canonical encodings decode to null instead of losing bytes", () => {
	// Compact message "m", one field fid=1 i32=0, but the field header uses
	// the long form (delta 0 + zigzag fid) where a delta would fit.
	const longFormField = Buffer.from([
		0x82, 0x21, 0x00, 0x01, 0x6d, // header, name "m"
		0x05, 0x02, 0x00, // long-form header: ctype i32, fid zigzag(1)=2, value 0
		0x00, // STOP
	]);
	assert.equal(decodeThriftTree(longFormField), null);
	// Overlong varint for seqId (0 encoded in two bytes).
	const overlongVarint = Buffer.from([0x82, 0x21, 0x80, 0x00, 0x01, 0x6d, 0x00]);
	assert.equal(decodeThriftTree(overlongVarint), null);
	// Unknown compact field type nibble 13.
	const badType = Buffer.from([0x82, 0x21, 0x00, 0x01, 0x6d, 0x1d, 0x00, 0x00]);
	assert.equal(decodeThriftTree(badType), null);
	// Unknown binary field type 99.
	const badBinaryType = Buffer.from([
		0x80, 0x01, 0x00, 0x01, 0, 0, 0, 1, 0x6d, 0, 0, 0, 0, 99, 0, 1, 0,
	]);
	assert.equal(decodeThriftTree(badBinaryType), null);
});

test("encodeThriftTree rejects malformed trees", () => {
	assert.throws(() => encodeThriftTree(null));
	assert.throws(() => encodeThriftTree({ name: "m", protocol: 5, fields: [] }));
	assert.throws(() => encodeThriftTree({ name: "m", protocol: 4, fields: [{ fid: 1, type: 99, value: 1 }] }));
	assert.throws(() => encodeThriftTree({ name: "m", protocol: 4, fields: [{ fid: 1, type: 11, value: 42 }] }));
	assert.throws(() => encodeThriftTree({ name: "m", protocol: 3, fields: [{ fid: 40000, type: 8, value: 1 }] }));
	assert.throws(() => encodeThriftTree({ name: "m", protocol: 4, fields: [{ fid: 1, type: 8 }] }));
});
