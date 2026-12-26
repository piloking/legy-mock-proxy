// /PUSH/ sync rewriting tests (PUSH-REWRITE-DESIGN.md §2-§4):
// upstream role = a plain http server speaking push frames with
// time-delayed, split sends (the mock backend cannot stream PUSH);
// client goes through the proxy (absolute-form h1 for most cases,
// CONNECT + ALPN h2 for the downstream-h2 case). Talk responses are
// mostly TCompact here (decodeTmcTree returning null for them must
// fall through to TCompact); one case feeds a real TMoreCompact
// sync_result and checks the TCompact re-send.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { loadConfigFile } from "../src/config-loader.mjs";
import { LegyProxy } from "../src/proxy.mjs";
import { encodePushFrame, PushFrameParser } from "../src/push-frame.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";

const HOST = "legy-jp.line-apps.com";
const PUSH_PATH = "/PUSH/1/subs?m=132";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate, label, ms = 5000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
		await sleep(10);
	}
}

// ---------- frame / thrift builders ----------

function signOnRequestFrame(requestId, serviceType, thrift) {
	const head = Buffer.alloc(6);
	head.writeUInt16BE(requestId, 0);
	head[2] = serviceType;
	head.writeUInt16BE(thrift.length, 4);
	return encodePushFrame(2, Buffer.concat([head, thrift]));
}

/** type-3 frames for one sign-on response, fragmented at chunkSize. */
function signOnResponseFrames(requestId, thrift, chunkSize = 65533) {
	const frames = [];
	for (let off = 0; off < thrift.length || off === 0; off += chunkSize) {
		const chunk = thrift.subarray(off, off + chunkSize);
		const isFin = off + chunk.length >= thrift.length;
		const head = Buffer.alloc(2);
		head.writeUInt16BE((isFin ? 0x8000 : 0) | requestId, 0);
		frames.push(encodePushFrame(3, Buffer.concat([head, chunk])));
		if (isFin) break;
	}
	return frames;
}

function syncRequestThrift(lastRevision = 100) {
	return writeMessage(
		[[12, 1, [[10, 1, lastRevision], [8, 2, 100]]]],
		"sync",
		4,
	);
}

function syncResultThrift(ops) {
	return writeMessage(
		[[12, 0, [[12, 1, [
			[15, 1, [12, ops.map((op) => [
				[10, 1, op.revision],
				[10, 2, 1700000000000],
				[8, 3, 26], // RECEIVE_MESSAGE
				[12, 20, [[11, 1, "u123"], [11, 10, op.text]]],
			])]],
			[2, 2, false],
		]]]]],
		"sync",
		4,
		2,
	);
}

/** Reassemble the (single) type-3 response in received frames. */
function reassemble(frames, requestId) {
	const chunks = [];
	for (const frame of frames) {
		if (frame.type !== 3) continue;
		const word = frame.payload.readUInt16BE(0);
		if ((word & 0x7fff) !== requestId) continue;
		chunks.push(frame.payload.subarray(2));
		if (word & 0x8000) return Buffer.concat(chunks);
	}
	return null;
}

function operationsOf(thrift) {
	return readMessage(thrift).data[0][1][1];
}

// ---------- harness ----------

/**
 * Upstream plain-http PUSH server + proxy. onUpstreamFrame(frame, api)
 * scripts the server side; api.send(buf) writes raw bytes (split /
 * delayed sends are the caller's sleep()s), api.end() ends the
 * response stream.
 */
async function setup(t, { hook, log = false, captureBodies = false, onUpstreamFrame }) {
	const upstreamState = { api: null, frames: [] };
	const upstream = http.createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/octet-stream" });
		res.flushHeaders(); // client waits for headers before sending frames
		const parser = new PushFrameParser();
		const api = {
			send: (buf) => res.write(buf),
			end: () => res.end(),
		};
		upstreamState.api = api;
		req.on("data", (chunk) => {
			for (const frame of parser.push(chunk)) {
				upstreamState.frames.push(frame);
				onUpstreamFrame?.(frame, api);
			}
		});
		req.on("error", () => {});
		res.on("error", () => {});
	});
	await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
	const proxy = new LegyProxy({
		rules: "observe",
		hook,
		log,
		captureBodies,
		upstreamMap: {
			[HOST]: { protocol: "http", host: "127.0.0.1", port: upstream.address().port },
		},
	});
	await proxy.listen({ connectPort: 0, tlsPort: 0, host: "127.0.0.1" });
	const clients = new Set();
	t.after(async () => {
		for (const client of clients) client.destroy();
		upstream.closeAllConnections?.();
		await new Promise((r) => upstream.close(r));
		await proxy.close();
	});
	return { proxy, upstream, upstreamState, clients };
}

/** Frame collector over a readable stream. */
function collect(stream) {
	const chunks = [];
	stream.on("data", (chunk) => chunks.push(chunk));
	const raw = () => Buffer.concat(chunks);
	const frames = () => new PushFrameParser().push(raw());
	return {
		raw,
		frames,
		async waitForFrames(predicate, label) {
			await waitUntil(() => predicate(frames()), label);
			return frames();
		},
	};
}

/** h1 client through the proxy's absolute-form ingress. */
function openPushClient(clients, proxy) {
	const req = http.request({
		host: "127.0.0.1",
		port: proxy.connectPort,
		method: "POST",
		path: `http://${HOST}${PUSH_PATH}`,
		headers: { "content-type": "application/octet-stream" },
	});
	clients.add(req);
	req.on("error", () => {});
	req.flushHeaders(); // send headers now; frames follow incrementally
	const response = new Promise((resolve) => req.once("response", resolve));
	return {
		req,
		response,
		async collector() {
			const res = await response;
			assert.equal(res.statusCode, 200);
			return collect(res);
		},
		send: (buf) => req.write(buf),
		end: () => req.end(),
	};
}

test("onSync: split arrival, isFin reassembly, mutate/drop/inject, ping order, log + flowLog", async (t) => {
	const seen = [];
	const hook = {
		async onSync(ctx) {
			seen.push(ctx);
			await sleep(30); // async hook: ping must not overtake
			const operations = ctx.result.success.operationResponse.operations;
			operations[0].message.text = "rewritten";
			ctx.result.success.operationResponse.operations = operations.filter(
				(op) => op.message.text !== "drop-me",
			);
			ctx.result.success.operationResponse.operations.push({
				revision: 103,
				createdTime: 1700000001000,
				type: "RECEIVE_MESSAGE",
				message: { from: "u999", text: "injected" },
			});
		},
	};
	const { proxy, upstreamState, clients } = await setup(t, {
		hook,
		log: true,
		captureBodies: true,
		onUpstreamFrame(frame, api) {
			if (frame.type !== 2) return;
			const requestId = frame.payload.readUInt16BE(0);
			const thrift = syncResultThrift([
				{ revision: 101, text: "original" },
				{ revision: 102, text: "drop-me" },
			]);
			const [frag1, frag2] = signOnResponseFrames(requestId, thrift, Math.ceil(thrift.length / 2));
			api.send(encodePushFrame(1, Buffer.from([2, 0, 7]))); // ping id 7
			// Split the first fragment's raw bytes across two writes.
			api.send(frag1.subarray(0, 5));
			setTimeout(() => {
				api.send(frag1.subarray(5));
				api.send(frag2);
				api.send(encodePushFrame(1, Buffer.from([2, 0, 8]))); // ping id 8
			}, 20);
		},
	});
	const logs = [];
	const originalLog = console.log;
	console.log = (...args) => logs.push(args.join(" "));
	t.after(() => { console.log = originalLog; });

	const client = openPushClient(clients, proxy);
	const received = await client.collector();
	// Status + sign-on request, split across writes mid-frame.
	const requestBytes = Buffer.concat([
		encodePushFrame(0, Buffer.from([0, 0, 30])),
		signOnRequestFrame(1, 8, syncRequestThrift(100)),
	]);
	client.send(requestBytes.subarray(0, 4));
	await sleep(20);
	client.send(requestBytes.subarray(4));

	const frames = await received.waitForFrames(
		(fs) => fs.length >= 3,
		"ping + sync + ping",
	);
	// Order preserved: ping 7, reassembled sync, ping 8 (the async
	// onSync did not let ping 8 overtake the sync response).
	assert.deepEqual(frames.map((f) => f.type), [1, 3, 1]);
	assert.equal(frames[0].payload.readUInt16BE(1), 7);
	assert.equal(frames[2].payload.readUInt16BE(1), 8);
	const ops = operationsOf(reassemble(frames, 1));
	assert.deepEqual(
		ops.map((op) => [op[1], op[20][10]]),
		[[101, "rewritten"], [103, "injected"]],
	);
	// ctx shape: typed request/result + fid raw.
	assert.equal(seen.length, 1);
	assert.equal(seen[0].service, "talk");
	assert.equal(seen[0].serviceType, 8);
	assert.equal(seen[0].requestId, 1);
	assert.equal(seen[0].request.request.lastRevision, 100);
	assert.equal(seen[0].raw[0][1][1][0][20][10], "original");

	client.end();
	upstreamState.api.end();
	await waitUntil(
		() => proxy.flowLog.list().some((f) => f.method === "POST"),
		"connection flow recorded",
	);
	console.log = originalLog;
	assert.ok(
		logs.some((line) =>
			/\[legy-proxy\] PUSH sync .* service=talk requestId=1 operations=2 types=RECEIVE_MESSAGE:2 revisions=101-103 rewritten/.test(line)),
		`sync log line in: ${logs.join("\n")}`,
	);
	const flows = proxy.flowLog.list();
	const connection = flows.find((f) => f.method === "POST");
	assert.equal(connection.pushStats.rewritten, 1);
	assert.equal(connection.pushStats.dropped, 0);
	assert.equal(connection.pushStats.frames, 6); // status+sign-on, ping+2 frags+ping
	assert.ok(connection.pushStats.bytes > 0);
	assert.ok(connection.changed.includes("hook:onSync"));
	const frameRecord = flows.find((f) => f.method === "PUSH-FRAME");
	assert.ok(frameRecord, "rewritten frame recorded individually");
	assert.deepEqual(frameRecord.changed, ["hook:onSync"]);
	assert.equal(frameRecord.service, "talk");
	assert.equal(frameRecord.requestId, 1);
	// captureBodies: rewritten body, base64 thrift.
	const captured = Buffer.from(frameRecord.responseBody, "base64");
	assert.deepEqual(
		operationsOf(captured).map((op) => op[20][10]),
		["rewritten", "injected"],
	);
});

test("onSync: no-change byte-identical, null drops, hook exception and decode failure pass through", async (t) => {
	const sentByRequest = new Map();
	let syncCalls = 0;
	const hook = {
		onSync(ctx) {
			syncCalls++;
			if (ctx.requestId === 2) return null; // drop this response
			if (ctx.requestId === 3) throw new Error("hook boom");
			return undefined; // no mutation
		},
	};
	const { proxy, upstreamState, clients } = await setup(t, {
		hook,
		onUpstreamFrame(frame, api) {
			if (frame.type !== 2) return;
			const requestId = frame.payload.readUInt16BE(0);
			const thrift = requestId === 4
				? Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0xfb]) // undecodable
				: syncResultThrift([{ revision: 200 + requestId, text: `op-${requestId}` }]);
			const frames = signOnResponseFrames(requestId, thrift);
			sentByRequest.set(requestId, Buffer.concat(frames));
			for (const f of frames) api.send(f);
			api.send(encodePushFrame(1, Buffer.from([2, 0, requestId]))); // ping marker
		},
	});
	const errors = [];
	const originalError = console.error;
	console.error = (...args) => errors.push(args.join(" "));
	t.after(() => { console.error = originalError; });

	const client = openPushClient(clients, proxy);
	const received = await client.collector();
	for (const requestId of [1, 2, 3, 4]) {
		client.send(signOnRequestFrame(requestId, 5, syncRequestThrift()));
		await sleep(20);
	}
	// 3 sync responses (2 dropped) + 4 pings.
	const frames = await received.waitForFrames((fs) => fs.length >= 7, "3 sync + 4 ping");
	console.error = originalError;
	assert.deepEqual(
		frames.map((f) => (f.type === 1 ? `ping${f.payload[2]}` : `sync${f.payload.readUInt16BE(0) & 0x7fff}`)),
		["sync1", "ping1", "ping2", "sync3", "ping3", "sync4", "ping4"],
	);
	// Unchanged / hook-error / decode-failure responses are the exact
	// bytes upstream sent.
	for (const requestId of [1, 3, 4]) {
		const got = Buffer.concat(
			frames.filter((f) => f.type === 3 && (f.payload.readUInt16BE(0) & 0x7fff) === requestId)
				.map((f) => f.raw),
		);
		assert.ok(got.equals(sentByRequest.get(requestId)), `requestId ${requestId} byte-identical`);
	}
	assert.equal(syncCalls, 3, "onSync not called for the undecodable response");
	assert.ok(errors.some((line) => line.includes("onSync hook error")), errors.join("\n"));

	client.end();
	upstreamState.api.end();
	await waitUntil(
		() => proxy.flowLog.list().some((f) => f.method === "POST"),
		"connection flow recorded",
	);
	const connection = proxy.flowLog.list().find((f) => f.method === "POST");
	assert.equal(connection.pushStats.dropped, 1);
	assert.equal(connection.pushStats.rewritten, 0);
});

test("onPushFrame: type4 drop/replace, control-frame returns ignored", async (t) => {
	const seenTypes = [];
	const hook = {
		onPushFrame(ctx) {
			seenTypes.push(`${ctx.direction}:${ctx.type}`);
			if (ctx.type === 4 && ctx.payload[0] === 1) return null; // drop wakeup
			if (ctx.type === 4 && ctx.payload[0] === 2) {
				return Buffer.from([2, 3, 0, 0, 0, 99]); // replaced payload
			}
			if (ctx.type === 1 || ctx.type === 2) return null; // must be ignored
			return undefined;
		},
	};
	const { proxy, upstreamState, clients } = await setup(t, {
		hook,
		onUpstreamFrame(frame, api) {
			if (frame.type !== 2) return;
			api.send(encodePushFrame(4, Buffer.from([1, 3, 0, 0, 0, 1]))); // dropped
			api.send(encodePushFrame(4, Buffer.from([2, 3, 0, 0, 0, 1]))); // replaced
			api.send(encodePushFrame(1, Buffer.from([2, 0, 9]))); // ping, kept
			for (const f of signOnResponseFrames(1, syncResultThrift([{ revision: 1, text: "x" }]))) {
				api.send(f);
			}
		},
	});
	const client = openPushClient(clients, proxy);
	const received = await client.collector();
	client.send(signOnRequestFrame(1, 8, syncRequestThrift()));
	const frames = await received.waitForFrames((fs) => fs.length >= 3, "type4 + ping + sync");
	assert.deepEqual(frames.map((f) => f.type), [4, 1, 3]);
	assert.deepEqual([...frames[0].payload], [2, 3, 0, 0, 0, 99]);
	// The sign-on request reached upstream despite onPushFrame
	// returning null for type 2.
	assert.ok(upstreamState.frames.some((f) => f.type === 2));
	assert.ok(seenTypes.includes("request:2"));
	assert.ok(seenTypes.includes("response:4"));
	client.end();
	upstreamState.api.end();
});

test("onSync: Square fetchMyEvents rewrite", async (t) => {
	const seen = [];
	const hook = {
		onSync(ctx) {
			seen.push(ctx);
			ctx.result.success.events = ctx.result.success.events.filter(
				(event) => event.syncToken !== "tok-drop",
			);
			ctx.result.success.syncToken = "tok-next";
		},
	};
	const { proxy, upstreamState, clients } = await setup(t, {
		hook,
		onUpstreamFrame(frame, api) {
			if (frame.type !== 2) return;
			const event = (syncToken) => [[10, 2, 1700000000000], [8, 3, 0], [11, 5, syncToken]];
			const thrift = writeMessage(
				[[12, 0, [
					[15, 2, [12, [event("tok-keep"), event("tok-drop")]]],
					[11, 3, "tok-old"],
				]]],
				"fetchMyEvents",
				4,
				2,
			);
			for (const f of signOnResponseFrames(1, thrift)) api.send(f);
		},
	});
	const client = openPushClient(clients, proxy);
	const received = await client.collector();
	const requestThrift = writeMessage(
		[[12, 1, [[10, 1, 42], [11, 2, "tok0"], [8, 3, 100]]]],
		"fetchMyEvents",
		4,
	);
	client.send(signOnRequestFrame(1, 3, requestThrift));
	const frames = await received.waitForFrames((fs) => fs.length >= 1, "square sync");
	const data = readMessage(reassemble(frames, 1)).data;
	assert.equal(data[0][2].length, 1);
	assert.equal(data[0][2][0][5], "tok-keep");
	assert.equal(data[0][3], "tok-next");
	assert.equal(seen[0].service, "square");
	assert.equal(seen[0].request.request.subscriptionId, 42);
	assert.equal(seen[0].request.request.syncToken, "tok0");
	client.end();
	upstreamState.api.end();
});

test("onSync over downstream HTTP/2 (CONNECT + ALPN h2)", async (t) => {
	const hook = {
		onSync(ctx) {
			ctx.result.success.operationResponse.operations[0].message.text = "h2-rewritten";
		},
	};
	const { proxy, upstreamState } = await setup(t, {
		hook,
		onUpstreamFrame(frame, api) {
			if (frame.type !== 2) return;
			for (const f of signOnResponseFrames(1, syncResultThrift([{ revision: 1, text: "plain" }]))) {
				api.send(f);
			}
		},
	});
	// CONNECT tunnel, then TLS with ALPN h2, then an h2 session over it
	// (same shape as test/http2.test.mjs).
	const socket = await new Promise((resolve, reject) => {
		const s = net.connect(proxy.connectPort, "127.0.0.1", () => {
			s.write(`CONNECT ${HOST}:443 HTTP/1.1\r\nhost: ${HOST}:443\r\n\r\n`);
		});
		let buf = Buffer.alloc(0);
		const onData = (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			const idx = buf.indexOf("\r\n\r\n");
			if (idx === -1) return;
			s.removeListener("data", onData);
			const rest = buf.subarray(idx + 4);
			if (rest.length) s.unshift(rest);
			resolve(s);
		};
		s.on("data", onData);
		s.on("error", reject);
	});
	const tlsSocket = await new Promise((resolve, reject) => {
		const s = tls.connect(
			{ socket, servername: HOST, ca: proxy.ca.caCertPem, ALPNProtocols: ["h2", "http/1.1"] },
			() => resolve(s),
		);
		s.once("error", reject);
	});
	assert.equal(tlsSocket.alpnProtocol, "h2");
	const session = http2.connect(`https://${HOST}`, { createConnection: () => tlsSocket });
	session.on("error", () => {});
	t.after(() => {
		session.destroy();
		tlsSocket.destroy();
	});
	const stream = session.request({ ":method": "POST", ":path": PUSH_PATH });
	stream.on("error", () => {});
	const received = collect(stream);
	stream.write(signOnRequestFrame(1, 8, syncRequestThrift()));
	const frames = await received.waitForFrames((fs) => fs.length >= 1, "h2 sync response");
	assert.equal(operationsOf(reassemble(frames, 1))[0][20][10], "h2-rewritten");
	stream.end();
	upstreamState.api.end();
});

test("config.js proxy.hook accepts onSync/onPushFrame, rejects non-functions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "legy-mock-proxy-push-config-"));
	const okPath = join(dir, "config.mjs");
	writeFileSync(okPath, `export default {
		proxy: { hook: { onSync() {}, onPushFrame() {} } },
	};\n`);
	const loaded = await loadConfigFile(okPath);
	assert.equal(typeof loaded.config.proxy.hook.onSync, "function");
	assert.equal(typeof loaded.config.proxy.hook.onPushFrame, "function");

	const badPath = join(dir, "bad.mjs");
	writeFileSync(badPath, `export default {
		proxy: { hook: { onSync: "nope" } },
	};\n`);
	await assert.rejects(loadConfigFile(badPath), /proxy\.hook\.onSync must be a function/);
});

// Minimal TMoreCompact encoder for one sync_result (bare struct, no
// message header): fid0 success { fid1 operationResponse {
// fid1 operations: list<op>, fid2 hasMoreOps }, op { fid1 revision,
// fid3 type, fid20 message { fid1 from, fid10 text } }.
function tmcSyncResultThrift(text) {
	const HUFFMAN = { 2: "1011", 8: "01", 10: "00", 11: "10100", 12: "1101", 15: "1100" };
	const types = [12, 12, 15, 10, 8, 12, 11, 11, 2];
	const bits = types.map((t) => HUFFMAN[t]).join("");
	const header = Buffer.alloc(Math.ceil(bits.length / 8));
	for (let i = 0; i < bits.length; i++) {
		if (bits[i] === "1") header[i >> 3] |= 0x80 >> (i & 7);
	}
	const varint = (value) => {
		let v = BigInt(value);
		const out = [];
		do {
			let b = Number(v & 0x7fn);
			v >>= 7n;
			if (v > 0n) b |= 0x80;
			out.push(b);
		} while (v > 0n);
		return Buffer.from(out);
	};
	const zigzag = (value) => {
		const v = BigInt(value);
		return varint((v << 1n) ^ (v >> 63n));
	};
	const bitmap = (fids) => varint(fids.reduce((bits, fid) => bits | (1n << BigInt(fid)), 0n));
	const str = (value) => Buffer.concat([varint(Buffer.byteLength(value)), Buffer.from(value)]);
	const body = Buffer.concat([
		bitmap([0]),
		bitmap([1]),
		bitmap([1, 2]),
		Buffer.from([(1 << 4) | 12]), // operations: list<struct>, 1 item
		bitmap([1, 3, 20]),
		zigzag(101),
		zigzag(26),
		bitmap([1, 10]),
		str("u123"),
		str(text),
		varint(0), // hasMoreOps false
	]);
	return Buffer.concat([
		Buffer.from([1, 2, 3]),
		varint(header.length),
		header,
		varint(0), // empty string table
		body,
	]);
}

test("onSync: TMoreCompact Talk response is decoded and re-sent as TCompact", async (t) => {
	const seen = [];
	const hook = {
		onSync(ctx) {
			seen.push(ctx);
			ctx.result.success.operationResponse.operations[0].message.text = "tmc-rewritten";
		},
	};
	const { proxy, upstreamState, clients } = await setup(t, {
		hook,
		onUpstreamFrame(frame, api) {
			if (frame.type === 2) {
				for (const f of signOnResponseFrames(1, tmcSyncResultThrift("hello"))) api.send(f);
			}
		},
	});
	const client = openPushClient(clients, proxy);
	const received = await client.collector();
	client.send(signOnRequestFrame(1, 8, syncRequestThrift()));
	const frames = await received.waitForFrames((fs) => fs.length >= 1, "tmc sync response");
	assert.equal(seen.length, 1);
	assert.equal(seen[0].service, "talk");
	// Re-sent as TCompact: readable by the plain thrift reader.
	assert.equal(operationsOf(reassemble(frames, 1))[0][20][10], "tmc-rewritten");
	client.end();
	upstreamState.api.end();
});
