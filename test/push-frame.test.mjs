import { test } from "node:test";
import assert from "node:assert/strict";
import {
	encodePushFrame,
	PushFrameParser,
	parseSignOnRequest,
	buildSignOnRequest,
	PushSignOnTracker,
	splitSignOnResponse,
} from "../src/push-frame.mjs";

test("encodePushFrame lays out [u16be len][u8 type][payload]", () => {
	assert.deepEqual(
		encodePushFrame(1, Buffer.from([2, 0, 7])),
		Buffer.from([0, 3, 1, 2, 0, 7]),
	);
	assert.deepEqual(encodePushFrame(0, Buffer.alloc(0)), Buffer.from([0, 0, 0]));
	const max = encodePushFrame(4, Buffer.alloc(65535, 0xab));
	assert.equal(max.length, 65538);
	assert.equal(max.readUInt16BE(0), 65535);
});

test("encodePushFrame rejects oversize payload and bad type", () => {
	assert.throws(() => encodePushFrame(4, Buffer.alloc(65536)), RangeError);
	assert.throws(() => encodePushFrame(256, Buffer.alloc(0)), RangeError);
	assert.throws(() => encodePushFrame(-1, Buffer.alloc(0)), RangeError);
	assert.throws(() => encodePushFrame(1.5, Buffer.alloc(0)), RangeError);
});

test("PushFrameParser reassembles 1-byte chunks", () => {
	const wire = Buffer.concat([
		encodePushFrame(1, Buffer.from([2, 0, 1])),
		encodePushFrame(4, Buffer.from("hello")),
		encodePushFrame(3, Buffer.alloc(0)),
	]);
	const parser = new PushFrameParser();
	const frames = [];
	for (const byte of wire) {
		frames.push(...parser.push(Buffer.from([byte])));
	}
	assert.equal(parser.bufferedBytes, 0);
	assert.deepEqual(
		frames.map((f) => [f.type, f.payload.toString()]),
		[
			[1, "\x02\x00\x01"],
			[4, "hello"],
			[3, ""],
		],
	);
	// raw is the exact wire slice of each frame.
	assert.deepEqual(Buffer.concat(frames.map((f) => f.raw)), wire);
});

test("PushFrameParser splits coalesced frames and holds the remainder", () => {
	const a = encodePushFrame(2, Buffer.from([0, 1, 8]));
	const b = encodePushFrame(1, Buffer.from([2, 0, 9]));
	const parser = new PushFrameParser();
	const first = parser.push(Buffer.concat([a, b.subarray(0, 4)]));
	assert.equal(first.length, 1);
	assert.equal(first[0].type, 2);
	assert.equal(parser.bufferedBytes, 4);
	const second = parser.push(b.subarray(4));
	assert.equal(second.length, 1);
	assert.deepEqual(second[0].raw, b);
	assert.equal(parser.bufferedBytes, 0);
});

test("PushFrameParser takeBufferedRaw drains partial bytes", () => {
	const parser = new PushFrameParser();
	const frame = encodePushFrame(4, Buffer.from("partial"));
	assert.deepEqual(parser.push(frame.subarray(0, 5)), []);
	assert.equal(parser.bufferedBytes, 5);
	assert.deepEqual(parser.takeBufferedRaw(), frame.subarray(0, 5));
	assert.equal(parser.bufferedBytes, 0);
	assert.deepEqual(parser.takeBufferedRaw(), Buffer.alloc(0));
	// Parser is reusable after draining.
	assert.equal(parser.push(frame).length, 1);
});

test("sign-on request build/parse round trip", () => {
	const thrift = Buffer.from([0x82, 0x21, 0, 4, ...Buffer.from("sync"), 0]);
	const payload = buildSignOnRequest({ requestId: 0x1234, serviceType: 8, thrift });
	assert.deepEqual(
		payload.subarray(0, 6),
		Buffer.from([0x12, 0x34, 8, 0, 0, thrift.length]),
	);
	assert.deepEqual(parseSignOnRequest(payload), {
		requestId: 0x1234,
		serviceType: 8,
		thrift,
	});
	// Empty thrift is representable.
	assert.deepEqual(
		parseSignOnRequest(
			buildSignOnRequest({ requestId: 1, serviceType: 3, thrift: Buffer.alloc(0) }),
		),
		{ requestId: 1, serviceType: 3, thrift: Buffer.alloc(0) },
	);
});

test("parseSignOnRequest rejects malformed payloads", () => {
	assert.equal(parseSignOnRequest(Buffer.alloc(5)), null); // short header
	assert.equal(parseSignOnRequest(Buffer.from([0, 1, 8, 1, 0, 0])), null); // reserved != 0
	assert.equal(parseSignOnRequest(Buffer.from([0, 1, 8, 0, 0, 2, 0xaa])), null); // truncated
	assert.equal(parseSignOnRequest(Buffer.from([0, 1, 8, 0, 0, 1, 0xaa, 0xbb])), null); // extra
	assert.equal(parseSignOnRequest("nope"), null);
});

test("buildSignOnRequest rejects out-of-range input", () => {
	assert.throws(
		() => buildSignOnRequest({ requestId: 65536, serviceType: 8, thrift: Buffer.alloc(0) }),
		RangeError,
	);
	assert.throws(
		() => buildSignOnRequest({ requestId: 1, serviceType: 256, thrift: Buffer.alloc(0) }),
		RangeError,
	);
	assert.throws(
		() => buildSignOnRequest({ requestId: 1, serviceType: 8, thrift: Buffer.alloc(65530) }),
		RangeError,
	);
});

function frameOf(type, payload) {
	const raw = encodePushFrame(type, payload);
	return { type, payload: Buffer.from(payload), raw };
}

function responseFrame(requestId, isFin, fragment) {
	const payload = Buffer.alloc(2 + fragment.length);
	payload.writeUInt16BE((isFin ? 0x8000 : 0) | requestId, 0);
	fragment.copy(payload, 2);
	return frameOf(3, payload);
}

test("tracker pairs request/response and reassembles isFin fragments", () => {
	const tracker = new PushSignOnTracker();
	const reqPayload = buildSignOnRequest({
		requestId: 7,
		serviceType: 8,
		thrift: Buffer.from([1, 2, 3]),
	});
	assert.deepEqual(tracker.observeRequest(frameOf(2, reqPayload)), {
		requestId: 7,
		serviceType: 8,
		thrift: Buffer.from([1, 2, 3]),
	});
	// Non sign-on frames are ignored both ways.
	assert.equal(tracker.observeRequest(frameOf(1, Buffer.from([2, 0, 1]))), null);
	assert.equal(tracker.observeResponse(frameOf(4, Buffer.from([1, 3, 0, 0, 0, 1]))), null);
	assert.equal(tracker.observeRequest(frameOf(2, Buffer.from([0, 1]))), null);

	const thrift = Buffer.from("0123456789abcdef");
	const f1 = responseFrame(7, false, thrift.subarray(0, 5));
	const f2 = responseFrame(7, false, thrift.subarray(5, 9));
	const f3 = responseFrame(7, true, thrift.subarray(9));
	assert.equal(tracker.observeResponse(f1), null);
	assert.equal(tracker.pendingBytes(), 5);
	assert.equal(tracker.observeResponse(f2), null);
	assert.equal(tracker.pendingBytes(), 9);
	const done = tracker.observeResponse(f3);
	assert.equal(done.requestId, 7);
	assert.equal(done.serviceType, 8);
	assert.deepEqual(done.thrift, thrift);
	assert.deepEqual(done.rawFrames, [f1.raw, f2.raw, f3.raw]);
	assert.equal(tracker.pendingBytes(), 0);
});

test("tracker completes single-frame fin and drops the request mapping", () => {
	const tracker = new PushSignOnTracker();
	tracker.observeRequest(
		frameOf(2, buildSignOnRequest({ requestId: 3, serviceType: 3, thrift: Buffer.alloc(0) })),
	);
	const done = tracker.observeResponse(responseFrame(3, true, Buffer.from("sq")));
	assert.equal(done.serviceType, 3);
	assert.deepEqual(done.thrift, Buffer.from("sq"));
	// Mapping is gone: a stray later response for the same id is unknown.
	const stray = tracker.observeResponse(responseFrame(3, true, Buffer.from("??")));
	assert.equal(stray.serviceType, null);
});

test("tracker reports serviceType null for unobserved requests", () => {
	const tracker = new PushSignOnTracker();
	assert.equal(tracker.observeResponse(responseFrame(9, false, Buffer.from("ab"))), null);
	const done = tracker.observeResponse(responseFrame(9, true, Buffer.from("cd")));
	assert.equal(done.serviceType, null);
	assert.deepEqual(done.thrift, Buffer.from("abcd"));
});

test("tracker keeps concurrent requestIds separate", () => {
	const tracker = new PushSignOnTracker();
	for (const [requestId, serviceType] of [
		[1, 3],
		[2, 8],
	]) {
		tracker.observeRequest(
			frameOf(2, buildSignOnRequest({ requestId, serviceType, thrift: Buffer.alloc(0) })),
		);
	}
	assert.equal(tracker.observeResponse(responseFrame(1, false, Buffer.from("a"))), null);
	assert.equal(tracker.observeResponse(responseFrame(2, false, Buffer.from("x"))), null);
	const two = tracker.observeResponse(responseFrame(2, true, Buffer.from("y")));
	assert.equal(two.serviceType, 8);
	assert.deepEqual(two.thrift, Buffer.from("xy"));
	const one = tracker.observeResponse(responseFrame(1, true, Buffer.from("b")));
	assert.equal(one.serviceType, 3);
	assert.deepEqual(one.thrift, Buffer.from("ab"));
});

test("tracker oversize: flushes accumulated raw, then passes through until fin", () => {
	const tracker = new PushSignOnTracker({ maxThriftBytes: 10 });
	tracker.observeRequest(
		frameOf(2, buildSignOnRequest({ requestId: 5, serviceType: 8, thrift: Buffer.alloc(0) })),
	);
	const f1 = responseFrame(5, false, Buffer.alloc(6, 0x61));
	const f2 = responseFrame(5, false, Buffer.alloc(6, 0x62)); // 12 > 10
	const f3 = responseFrame(5, false, Buffer.alloc(4, 0x63));
	const f4 = responseFrame(5, true, Buffer.alloc(2, 0x64));
	assert.equal(tracker.observeResponse(f1), null);
	assert.equal(tracker.pendingBytes(), 6);
	const over = tracker.observeResponse(f2);
	assert.equal(over.requestId, 5);
	assert.equal(over.serviceType, 8);
	assert.equal(over.oversize, true);
	assert.equal(over.thrift, undefined);
	assert.deepEqual(over.rawFrames, [f1.raw, f2.raw]);
	assert.equal(tracker.pendingBytes(), 0);
	// Later frames pass through one by one, still marked oversize.
	assert.deepEqual(tracker.observeResponse(f3), {
		requestId: 5,
		serviceType: 8,
		oversize: true,
		rawFrames: [f3.raw],
	});
	assert.deepEqual(tracker.observeResponse(f4), {
		requestId: 5,
		serviceType: 8,
		oversize: true,
		rawFrames: [f4.raw],
	});
	// State cleared at fin: the id can be reused for a fresh response.
	const again = tracker.observeResponse(responseFrame(5, true, Buffer.from("ok")));
	assert.equal(again.serviceType, null);
	assert.deepEqual(again.thrift, Buffer.from("ok"));
});

test("tracker oversize on a single fin frame", () => {
	const tracker = new PushSignOnTracker({ maxThriftBytes: 4 });
	tracker.observeRequest(
		frameOf(2, buildSignOnRequest({ requestId: 6, serviceType: 3, thrift: Buffer.alloc(0) })),
	);
	const big = responseFrame(6, true, Buffer.alloc(5));
	const over = tracker.observeResponse(big);
	assert.equal(over.oversize, true);
	assert.equal(over.serviceType, 3);
	assert.deepEqual(over.rawFrames, [big.raw]);
	assert.equal(tracker.pendingBytes(), 0);
	// Exactly at the limit is not oversize.
	const exact = tracker.observeResponse(responseFrame(6, true, Buffer.alloc(4)));
	assert.equal(exact.oversize, undefined);
	assert.equal(exact.thrift.length, 4);
});

test("tracker flushes malformed type 3 frames raw instead of holding them", () => {
	const tracker = new PushSignOnTracker();
	const bad = frameOf(3, Buffer.from([0x80]));
	const result = tracker.observeResponse(bad);
	assert.equal(result.requestId, null);
	assert.equal(result.serviceType, null);
	assert.equal(result.oversize, true);
	assert.equal(result.invalid, true);
	assert.deepEqual(result.rawFrames, [bad.raw]);
});

test("splitSignOnResponse fragments with isFin only on the last frame", () => {
	const thrift = Buffer.from("0123456789");
	const frames = splitSignOnResponse(0x123, thrift, 4);
	assert.equal(frames.length, 3);
	const parser = new PushFrameParser();
	const parsed = parser.push(Buffer.concat(frames));
	assert.deepEqual(
		parsed.map((f) => f.payload.readUInt16BE(0)),
		[0x123, 0x123, 0x8123],
	);
	assert.deepEqual(
		Buffer.concat(parsed.map((f) => f.payload.subarray(2))),
		thrift,
	);
	// Round trip through the tracker.
	const tracker = new PushSignOnTracker();
	tracker.observeRequest(
		frameOf(
			2,
			buildSignOnRequest({ requestId: 0x123, serviceType: 8, thrift: Buffer.alloc(0) }),
		),
	);
	let done = null;
	for (const frame of parsed) done = tracker.observeResponse(frame) ?? done;
	assert.equal(done.serviceType, 8);
	assert.deepEqual(done.thrift, thrift);
	assert.deepEqual(done.rawFrames, frames);
});

test("splitSignOnResponse default fragment size and empty thrift", () => {
	const thrift = Buffer.alloc(65533 + 1, 0x5a);
	const frames = splitSignOnResponse(1, thrift);
	assert.equal(frames.length, 2);
	assert.equal(frames[0].readUInt16BE(0), 65535); // payload: 2 header + 65533
	assert.equal(frames[0][2], 3);
	assert.equal(frames[1].readUInt16BE(0), 3);
	const empty = splitSignOnResponse(2, Buffer.alloc(0));
	assert.equal(empty.length, 1);
	assert.deepEqual(empty[0], Buffer.from([0, 2, 3, 0x80, 2]));
});

test("splitSignOnResponse rejects bad requestId and maxFragment", () => {
	assert.throws(() => splitSignOnResponse(0x8000, Buffer.alloc(0)), RangeError);
	assert.throws(() => splitSignOnResponse(-1, Buffer.alloc(0)), RangeError);
	assert.throws(() => splitSignOnResponse(1, Buffer.alloc(0), 0), RangeError);
	assert.throws(() => splitSignOnResponse(1, Buffer.alloc(0), 65534), RangeError);
});
