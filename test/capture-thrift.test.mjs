// Thrift RPC JSON capture tests (--capture-thrift-dir /
// proxy.captureThriftDir): writer unit cases (naming, collision,
// fail-open), proxy integration across passthrough / mock / rewrite
// (upstream role = a second mock instance, client via absolute-form
// plain HTTP ingress), /enc exclusion, /PUSH/ sync capture with no
// hook set, and config-loader plumbing. Self-contained.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	captureServiceForPath,
	captureTimestamp,
	ThriftCaptureWriter,
} from "../src/capture-thrift.mjs";
import { loadConfigFile, resolveSettings } from "../src/config-loader.mjs";
import { LegyProxy } from "../src/proxy.mjs";
import { encodePushFrame, PushFrameParser } from "../src/push-frame.mjs";
import { createLegyMock } from "../src/server.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";

const HOST = "legy-jp.line-apps.com";

function tempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), "legy-capture-thrift-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function readCaptures(dir) {
	return readdirSync(dir).sort().map((name) => ({
		name,
		entry: JSON.parse(readFileSync(join(dir, name), "utf8")),
	}));
}

test("writer: naming, same-millisecond collision suffix, binary/bigint JSON", (t) => {
	const dir = join(tempDir(t), "nested", "rpc"); // created recursively
	const fixed = new Date(2026, 11, 27, 1, 2, 3, 4);
	const writer = new ThriftCaptureWriter({ dir, now: () => fixed });
	const entry = {
		at: fixed.toISOString(), host: HOST, path: "/S4",
		service: "talk", method: "getProfile", status: 200, durationMs: 1,
		typed: true, args: {},
		result: { success: { blob: Buffer.from([1, 2, 3]), big: 9007199254740993n } },
	};
	const first = writer.write(entry);
	const second = writer.write(entry);
	assert.match(first, /20261227T010203\.004_talk\.getProfile\.json$/);
	assert.match(second, /20261227T010203\.004_talk\.getProfile_2\.json$/);
	const parsed = JSON.parse(readFileSync(first, "utf8"));
	assert.deepEqual(parsed.result.success.blob, { $binary: "AQID" });
	assert.equal(parsed.result.success.big, "9007199254740993");
	assert.equal(captureTimestamp(fixed), "20261227T010203.004");
	assert.equal(captureServiceForPath("/RE4"), "relation");
	assert.equal(captureServiceForPath("/S4"), "talk");
	assert.equal(captureServiceForPath("/EXT/auth/tokenrefresh/v1"), "ext");
});

test("writer: unwritable directory fails open", (t) => {
	const dir = tempDir(t);
	const filePath = join(dir, "not-a-dir");
	writeFileSync(filePath, "x");
	const writer = new ThriftCaptureWriter({ dir: filePath, log: true });
	assert.equal(writer.write({ service: "talk", method: "noop", args: {} }), null);
});

/** Absolute-form plain-HTTP request through the CONNECT listener. */
function rpcViaProxy(proxy, path, name, args, token) {
	return new Promise((resolve, reject) => {
		const body = writeMessage(args, name, 4);
		const req = http.request({
			host: "127.0.0.1",
			port: proxy.connectPort,
			method: "POST",
			path: `http://${HOST}${path}`,
			headers: {
				"content-type": "application/x-thrift; protocol=TCOMPACT",
				"content-length": body.length,
				...(token ? { "x-line-access": token } : {}),
			},
		}, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({
				status: res.statusCode,
				body: Buffer.concat(chunks),
			}));
		});
		req.on("error", reject);
		req.end(body);
	});
}

async function setupProxy(t, { rules, captureThriftDir, hook }) {
	const upstreamMock = createLegyMock();
	await upstreamMock.listen(0);
	const mockBackend = createLegyMock();
	await mockBackend.listen(0);
	const proxy = new LegyProxy({
		mockPort: mockBackend.port,
		rules,
		hook,
		captureThriftDir,
		upstreamMap: {
			[HOST]: { protocol: "http", host: "127.0.0.1", port: upstreamMock.port },
		},
	});
	await proxy.listen({ connectPort: 0, tlsPort: 0, host: "127.0.0.1" });
	t.after(async () => {
		await proxy.close();
		await mockBackend.close();
		await upstreamMock.close();
	});
	return { proxy, upstreamMock, mockBackend };
}

async function loginViaProxy(proxy) {
	const session = readMessage(
		(await rpcViaProxy(proxy, "/acct/lgn/sq/v1", "createSession", [[12, 1, []]])).body,
	);
	const qr = readMessage((await rpcViaProxy(proxy, "/acct/lgn/sq/v1", "qrCodeLogin", [
		[11, 1, session.data[0][1]], [11, 2, "mock-system"], [11, 3, ""],
	])).body);
	return qr.data[0][2];
}

test("capture: passthrough / mock / rewrite each write one typed JSON file, /enc excluded", async (t) => {
	const captureDir = join(tempDir(t), "rpc");
	const { proxy } = await setupProxy(t, {
		captureThriftDir: captureDir,
		rules: {
			defaultAction: "passthrough",
			rules: [
				{ match: { host: HOST, path: "/S4", thriftMethod: "getProfile" }, action: "mock" },
				{
					match: { thriftMethod: "sendMessage" },
					action: "rewrite",
					rewrite: { request: [{ op: "thriftSet", field: "message.text", value: "[rewritten]" }] },
				},
			],
		},
	});
	const token = await loginViaProxy(proxy);
	// getProfile -> mock backend (does not know the upstream token:
	// declared exception), noop -> passthrough, sendMessage -> rewrite.
	await rpcViaProxy(proxy, "/S4", "getProfile", [[8, 1, 1]], token);
	await rpcViaProxy(proxy, "/S4", "noop", [], token);
	const sent = await rpcViaProxy(proxy, "/S4", "sendMessage", [
		[8, 1, 1],
		[12, 2, [[11, 2, "u00000000000000000000000000000002"], [11, 10, "original"], [8, 15, 0]]],
	], token);
	assert.equal(sent.status, 200);
	// /enc inner body is undecryptable: no capture file.
	await rpcViaProxy(proxy, "/enc", "getProfile", [[8, 1, 1]], token);

	const captures = readCaptures(captureDir);
	const byMethod = new Map(captures.map(({ name, entry }) => [entry.method, { name, entry }]));
	assert.deepEqual(
		[...byMethod.keys()].sort(),
		["createSession", "getProfile", "noop", "qrCodeLogin", "sendMessage"],
	);
	for (const { name } of captures) {
		assert.match(name, /^\d{8}T\d{6}\.\d{3}_[a-z]+\.[A-Za-z]+\.json$/);
	}
	const profile = byMethod.get("getProfile");
	assert.match(profile.name, /_talk\.getProfile\.json$/);
	assert.equal(profile.entry.service, "talk");
	assert.equal(profile.entry.host, HOST);
	assert.equal(profile.entry.path, "/S4");
	assert.equal(profile.entry.status, 200);
	assert.equal(typeof profile.entry.durationMs, "number");
	assert.equal(profile.entry.typed, true);
	assert.deepEqual(profile.entry.args, { syncReason: "UNKNOWN" });
	assert.ok(profile.entry.exception, "mock auth exception captured as exception");
	assert.equal(profile.entry.result, undefined);
	const noop = byMethod.get("noop");
	assert.equal(noop.entry.typed, true);
	assert.ok("result" in noop.entry);
	const send = byMethod.get("sendMessage");
	assert.equal(send.entry.args.message.text, "[rewritten]",
		"capture holds the post-rewrite request");
	// No headers (token or otherwise) in any capture file.
	for (const { name } of captures) {
		const text = readFileSync(join(captureDir, name), "utf8");
		assert.ok(!text.includes("x-line-access"), `${name} has no token header`);
	}
});

test("capture: unwritable dir does not break RPC flow", async (t) => {
	const dir = tempDir(t);
	const filePath = join(dir, "not-a-dir");
	writeFileSync(filePath, "x");
	const { proxy } = await setupProxy(t, {
		rules: "observe",
		captureThriftDir: filePath,
	});
	const token = await loginViaProxy(proxy);
	const res = await rpcViaProxy(proxy, "/S4", "noop", [], token);
	assert.equal(res.status, 200);
});

test("capture: /PUSH/ sync response saved with no hook set, frames unchanged", async (t) => {
	const captureDir = join(tempDir(t), "rpc");
	// Upstream PUSH server: answers a sign-on with one sync response.
	const upstream = http.createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/octet-stream" });
		res.flushHeaders();
		const parser = new PushFrameParser();
		req.on("data", (chunk) => {
			for (const frame of parser.push(chunk)) {
				if (frame.type !== 2) continue;
				const requestId = frame.payload.readUInt16BE(0);
				const thrift = writeMessage(
					[[12, 0, [[12, 1, [
						[15, 1, [12, [[
							[10, 1, 101],
							[10, 2, 1700000000000],
							[8, 3, 26],
							[12, 20, [[11, 1, "u123"], [11, 10, "hello-push"]]],
						]]]],
						[2, 2, false],
					]]]]],
					"sync", 4, 2,
				);
				const head = Buffer.alloc(2);
				head.writeUInt16BE(0x8000 | requestId, 0);
				res.write(encodePushFrame(3, Buffer.concat([head, thrift])));
			}
		});
		req.on("error", () => {});
		res.on("error", () => {});
	});
	await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
	const proxy = new LegyProxy({
		rules: "observe",
		captureThriftDir: captureDir,
		upstreamMap: {
			[HOST]: { protocol: "http", host: "127.0.0.1", port: upstream.address().port },
		},
	});
	await proxy.listen({ connectPort: 0, tlsPort: 0, host: "127.0.0.1" });
	t.after(async () => {
		upstream.closeAllConnections?.();
		await new Promise((r) => upstream.close(r));
		await proxy.close();
	});

	const received = await new Promise((resolve, reject) => {
		const req = http.request({
			host: "127.0.0.1",
			port: proxy.connectPort,
			method: "POST",
			path: `http://${HOST}/PUSH/1/subs?m=132`,
			headers: { "content-type": "application/octet-stream" },
		});
		req.on("error", reject);
		req.flushHeaders();
		req.once("response", (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("data", () => {
				const frames = new PushFrameParser().push(Buffer.concat(chunks));
				if (frames.some((f) => f.type === 3)) {
					req.destroy();
					resolve(frames);
				}
			});
		});
		// Sign-on request: serviceType 5 (Talk), sync args.
		const thrift = writeMessage([[12, 1, [[10, 1, 100], [8, 2, 100]]]], "sync", 4);
		const head = Buffer.alloc(6);
		head.writeUInt16BE(7, 0);
		head[2] = 5;
		head.writeUInt16BE(thrift.length, 4);
		req.write(encodePushFrame(2, Buffer.concat([head, thrift])));
		setTimeout(() => reject(new Error("PUSH response timeout")), 5000).unref();
	});
	assert.equal(received.filter((f) => f.type === 3).length, 1);

	const captures = readCaptures(captureDir);
	assert.equal(captures.length, 1);
	assert.match(captures[0].name, /_talk\.sync\.json$/);
	const { entry } = captures[0];
	assert.equal(entry.service, "talk");
	assert.equal(entry.method, "sync");
	assert.equal(entry.path, "/PUSH/1/subs?m=132");
	assert.equal(entry.status, null);
	assert.equal(entry.typed, true);
	assert.equal(entry.args.request.lastRevision, 100);
	const operations = entry.result.success.operationResponse.operations;
	assert.equal(operations.length, 1);
	assert.equal(operations[0].message.text, "hello-push");
});

test("config: proxy.captureThriftDir plumbing and validation", async (t) => {
	const dir = tempDir(t);
	const flags = {
		start: true, proxy: false, noProxy: false, log: false,
		acceptQrCertificate: false, forceRefreshOnce: false,
		upstreamInsecure: false, captureBodies: false, unmaskTokens: false,
	};
	const fromConfig = resolveSettings({
		loaded: {
			kind: "js", path: "config.mjs",
			config: { proxy: { captureThriftDir: "rpc-capture" } },
		},
		flags,
		cwd: dir,
		defaultDataDir: dir,
	});
	assert.equal(fromConfig.proxy.captureThriftDir, join(dir, "rpc-capture"));
	const cliWins = resolveSettings({
		loaded: {
			kind: "js", path: "config.mjs",
			config: { proxy: { captureThriftDir: "rpc-capture" } },
		},
		flags: { ...flags, captureThriftDir: "cli-capture" },
		cwd: dir,
		defaultDataDir: dir,
	});
	assert.equal(cliWins.proxy.captureThriftDir, join(dir, "cli-capture"));
	writeFileSync(join(dir, "bad.mjs"),
		"export default { proxy: { captureThriftDir: 42 } };\n");
	await assert.rejects(
		loadConfigFile("bad.mjs", dir),
		/proxy\.captureThriftDir must be a string/,
	);
});
