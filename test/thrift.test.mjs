import { test } from "node:test";
import assert from "node:assert/strict";
import { readMessage, writeMessage } from "../src/thrift.mjs";

const fields = [
	[11, 1, "hello"],
	[8, 2, -42],
	[10, 3, 1234567890123],
	[2, 4, true],
	[12, 5, [[11, 1, "nested"], [15, 2, [11, ["a", "b"]]]]],
	[13, 6, [11, 11, { k: "v" }]],
	[11, 7, Buffer.from([0, 1, 2, 255])],
	[4, 8, 1.5],
	[14, 9, [11, ["x"]]],
	[3, 10, -5],
	[6, 11, -300],
];

for (const protocol of [4, 3]) {
	test(`thrift protocol ${protocol} round-trips`, () => {
		const buf = writeMessage(fields, "testMethod", protocol);
		const parsed = readMessage(buf);
		assert.equal(parsed.name, "testMethod");
		assert.equal(parsed.protocol, protocol);
		assert.equal(parsed.data[1], "hello");
		assert.equal(parsed.data[2], -42);
		assert.equal(parsed.data[3], 1234567890123);
		assert.equal(parsed.data[4], true);
		assert.deepEqual(parsed.data[5], { 1: "nested", 2: ["a", "b"] });
		assert.deepEqual(parsed.data[6], { k: "v" });
		assert.deepEqual([...parsed.data[7]], [0, 1, 2, 255]);
		assert.equal(parsed.data[8], 1.5);
		assert.deepEqual(parsed.data[9], ["x"]);
		assert.equal(parsed.data[10], -5);
		assert.equal(parsed.data[11], -300);
	});
}
