// mock.on handler chain / ctx.mock / ctx.legy / default routing.
// Self-contained raw-thrift tests: the "upstream legy" is always a
// second LegyMock instance on loopback, never a real server.
//
// These tests pin the fid-keyed handler form, so start() defaults to
// typed: false; the typed (name-keyed, default-on) form is covered by
// test/typed.test.mjs, including typed equivalents of the ctx.mock /
// ctx.legy加工 and args差し替え cases below.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	createLegyMock,
	defineConfig,
	SERVICE_FOR_PATH,
	SERVICE_PATHS,
	serviceForPath,
} from "../src/server.mjs";
import { resolveUpstreamTarget } from "../src/handlers.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";
import {
	decryptLegyResponse,
	encryptLegyRequest,
	newLegyAesKey,
} from "../src/legy.mjs";
import { fetchLegyPublicKey } from "../src/client-fetch.mjs";

async function start(t, options) {
	const mock = await createLegyMock({ typed: false, ...options }).listen(0);
	t.after(() => mock.close());
	return mock;
}

const upstreamOf = (mock, extra = {}) => ({
	protocol: "http",
	host: "127.0.0.1",
	port: mock.port,
	...extra,
});

/** Raw thrift RPC; returns { status, data } (data undefined non-200). */
async function rpc(mock, path, name, args = [], { token, headers = {} } = {}) {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift",
			...(token ? { "x-line-access": token } : {}),
			...headers,
		},
		body: writeMessage(args, name, 4),
	});
	const body = Buffer.from(await res.arrayBuffer());
	return {
		status: res.status,
		data: res.status === 200 && body.length ? readMessage(body).data : undefined,
	};
}

/** Legacy token via the builtin QR login (no handler involved). */
async function loginToken(mock) {
	const { status, data } = await rpc(
		mock, "/acct/lgn/sq/v1", "qrCodeLoginV2", [[12, 1, []]],
	);
	assert.equal(status, 200);
	return data[0][2];
}

const createSession = (mock) =>
	rpc(mock, "/acct/lgn/sq/v1", "createSession", [[12, 1, []]]);

test("serviceForPath: table, auth prefixes, mechanical fallback", () => {
	assert.equal(serviceForPath("/S4"), "talk");
	assert.equal(serviceForPath("/SQ1"), "square");
	assert.equal(serviceForPath("/SYNC4"), "sync");
	assert.equal(serviceForPath("/P4"), "poll");
	assert.equal(serviceForPath("/CH4"), "channel");
	assert.equal(serviceForPath("/TSHOP4"), "shop");
	assert.equal(serviceForPath("/BP1"), "bot");
	assert.equal(serviceForPath("/LIFF1"), "liff");
	assert.equal(serviceForPath("/acct/lgn/sq/v1"), "auth");
	assert.equal(serviceForPath("/acct/lp/lgn/sq/v1"), "auth");
	assert.equal(serviceForPath("/api/v3p/rs"), "auth");
	assert.equal(serviceForPath("/api/v4p/rs"), "auth");
	assert.equal(serviceForPath("/api/v3/TalkService.do"), "auth");
	assert.equal(serviceForPath("/CA5"), "compact");
	assert.equal(serviceForPath("/ECA5"), "compact");
	// Outside the table: first segment, mechanically.
	assert.equal(serviceForPath("/EXT/auth/tokenrefresh/v1"), "ext");
	assert.equal(serviceForPath("/S3"), "s3");
	assert.equal(serviceForPath("/S4?x=1"), "talk");
	assert.equal(serviceForPath("/"), "unknown");
	// The exported tables agree with each other.
	for (const [service, paths] of Object.entries(SERVICE_PATHS)) {
		for (const path of paths) assert.equal(SERVICE_FOR_PATH[path], service);
	}
});

test("defineConfig is the identity function", () => {
	const config = { default: "legy", setup() {} };
	assert.equal(defineConfig(config), config);
});

test("upstream resolution: explicit > proxy Host header > default", () => {
	assert.deepEqual(
		resolveUpstreamTarget({ protocol: "http", host: "127.0.0.1", port: 9999 }, "legy-jp.line-apps.com:443"),
		{ protocol: "http", host: "127.0.0.1", port: 9999, insecure: false, timeoutMs: 120000 },
	);
	// Partial explicit upstream fills the defaults.
	assert.equal(resolveUpstreamTarget({ host: "example.invalid" }).port, 443);
	// Proxy flow: original Host wins over the built-in default.
	const proxied = resolveUpstreamTarget(undefined, "gd2.line.naver.jp:443");
	assert.equal(proxied.protocol, "https");
	assert.equal(proxied.host, "gd2.line.naver.jp");
	assert.equal(proxied.port, 443);
	assert.equal(proxied.hostHeader, "gd2.line.naver.jp:443");
	// Loopback Host = direct local client, not the proxy: default.
	for (const host of ["127.0.0.1:8917", "localhost:8917", undefined]) {
		const target = resolveUpstreamTarget(undefined, host);
		assert.equal(target.host, "legy-jp.line-apps.com", String(host));
		assert.equal(target.port, 443);
	}
});

test("handler overrides with an exception; ctx shape", async (t) => {
	const mock = await start(t);
	let seen;
	mock.on("talk.getProfile", (ctx) => {
		seen = ctx;
		return ctx.exception(404, "mock: blocked by handler");
	});
	const token = await loginToken(mock);
	const { status, data } = await rpc(mock, "/S4", "getProfile", [], { token });
	assert.equal(status, 200);
	assert.equal(data[1][1], 404);
	assert.equal(data[1][2], "mock: blocked by handler");
	assert.equal(seen.service, "talk");
	assert.equal(seen.method, "getProfile");
	assert.equal(seen.path, "/S4");
	assert.equal(seen.enc, false);
	assert.deepEqual(seen.args, {});
	assert.deepEqual(seen.arg1, {});
	assert.equal(seen.typed, false);
	assert.equal(seen.rawArgs, seen.args);
	assert.equal(typeof seen.mockRaw, "function");
	assert.equal(typeof seen.legyRaw, "function");
	assert.equal(typeof seen.nextRaw, "function");
	assert.equal(seen.authToken, token);
	assert.equal(seen.state, mock.state);
	assert.equal(seen.instance, mock);
	assert.equal(typeof seen.mock, "function");
	assert.equal(typeof seen.legy, "function");
	assert.equal(typeof seen.next, "function");
	assert.ok(seen.signal instanceof AbortSignal);
	assert.equal(seen.headers["x-line-access"], token);
	// Handler-answered RPCs still land in the request log.
	const entry = mock.state.requestLog.find((r) => r.rpc === "getProfile");
	assert.equal(entry.exception, "mock: blocked by handler");
});

test("ctx.exception uses the service wire shape (square reason is fid 3)", async (t) => {
	const mock = await start(t);
	mock.on("square.sendMessage", (ctx) => ctx.exception(404, "mock: square blocked"));
	const { data } = await rpc(mock, "/SQ1", "sendMessage", [[12, 1, []]]);
	assert.equal(data[1][1], 404);
	assert.equal(data[1][3], "mock: square blocked");
	assert.equal(data[1][2], undefined);
});

test("wrap: ctx.mock() result加工", async (t) => {
	const mock = await start(t);
	mock.on("talk.getProfile", async (ctx) => {
		const result = await ctx.mock();
		const profile = result.fields[0][2];
		profile.find((f) => f[1] === 20)[2] += "（handler加工）";
		return result;
	});
	const token = await loginToken(mock);
	const { data } = await rpc(mock, "/S4", "getProfile", [], { token });
	assert.equal(data[0][20], "モック 自分（handler加工）");
});

test("ctx.legy() delegates to the upstream mock and加工s its response", async (t) => {
	const upstream = await start(t);
	let upstreamCtx;
	upstream.on("talk.getProfile", (ctx) => {
		upstreamCtx = ctx;
		return ctx.result([[12, 0, [[11, 20, "upstream profile"]]]]);
	});
	const mock = await start(t, { upstream: upstreamOf(upstream) });
	mock.on("talk.getProfile", async (ctx) => {
		const result = await ctx.legy();
		result.fields[0][2][0][2] += " + front";
		return result;
	});
	const { data } = await rpc(
		mock, "/S4", "getProfile", [], { headers: { "x-custom": "kept" } },
	);
	assert.equal(data[0][20], "upstream profile + front");
	// Original path/headers reached the upstream.
	assert.equal(upstreamCtx.path, "/S4");
	assert.equal(upstreamCtx.headers["x-custom"], "kept");
});

test("ctx.mock() and ctx.legy() both callable, results合成", async (t) => {
	const upstream = await start(t);
	upstream.on("auth.createSession", (ctx) =>
		ctx.result([[12, 0, [[11, 1, "upstream-session"]]]]));
	const mock = await start(t, { upstream: upstreamOf(upstream) });
	mock.on("auth.createSession", async (ctx) => {
		const [mine, theirs] = await Promise.all([ctx.mock(), ctx.legy()]);
		return ctx.result([[12, 0, [[
			11, 1,
			`${mine.fields[0][2][0][2]}+${theirs.fields[0][2][0][2]}`,
		]]]]);
	});
	const { data } = await createSession(mock);
	assert.match(data[0][1], /^mock-auth-session-.+\+upstream-session$/);
});

test("args差し替え: ctx.mock({ args }) and ctx.legy({ args })", async (t) => {
	const upstream = await start(t);
	let upstreamArgs;
	upstream.on("talk.someMethod", (ctx) => {
		upstreamArgs = ctx.args;
		return ctx.result([[11, 0, "ok"]]);
	});
	const mock = await start(t, { upstream: upstreamOf(upstream) });
	mock.on("auth.createQrCode", (ctx) =>
		ctx.mock({ args: { 1: { 1: "replaced-session" } } }));
	mock.on("talk.someMethod", (ctx) => ctx.legy({
		args: {
			1: {
				1: "replaced",
				2: 9999999999999, // i64 in the original: stays i64
				3: ["b", "c"], // list<string> in the original
				4: { k: 8, j: 9 }, // map<string,i32> in the original
				5: true, // added field: type inferred
			},
		},
	}));

	const qr = await rpc(mock, "/acct/lgn/sq/v1", "createQrCode",
		[[12, 1, [[11, 1, "original-session"]]]]);
	assert.match(qr.data[0][1], /session=replaced-session$/);

	const some = await rpc(mock, "/S4", "someMethod", [[12, 1, [
		[11, 1, "original"],
		[10, 2, 1234567890123],
		[15, 3, [11, ["a"]]],
		[13, 4, [11, 8, { k: 7 }]],
	]]]);
	assert.equal(some.data[0], "ok");
	assert.deepEqual(upstreamArgs, {
		1: { 1: "replaced", 2: 9999999999999, 3: ["b", "c"], 4: { k: 8, j: 9 }, 5: true },
	});
});

test("upstream exception / appException decode into RpcResult", async (t) => {
	const upstream = await start(t);
	upstream.on("square.sendMessage", (ctx) => ctx.exception(403, "upstream square error"));
	upstream.on("talk.getProfile", () => ({ appException: ["upstream boom", 7] }));
	const mock = await start(t, { upstream: upstreamOf(upstream) });
	let seenException;
	let seenAppException;
	mock.on("square.sendMessage", async (ctx) => {
		seenException = await ctx.legy();
		return seenException;
	});
	mock.on("talk.getProfile", async (ctx) => {
		seenAppException = await ctx.legy();
		return seenAppException;
	});

	const square = await rpc(mock, "/SQ1", "sendMessage", [[12, 1, []]]);
	assert.deepEqual(seenException.exception, [403, "upstream square error"]);
	// exceptionFields preserved: reason stays on fid 3 end to end.
	assert.equal(square.data[1][3], "upstream square error");

	const profile = await rpc(mock, "/S4", "getProfile", []);
	assert.deepEqual(seenAppException.appException, ["upstream boom", 7]);
	assert.equal(profile.data[1], "upstream boom");
	assert.equal(profile.data[2], 7);
});

test("wildcards talk.* and *, undefined素通し, registration order", async (t) => {
	const mock = await start(t);
	const calls = [];
	mock.on("*", (ctx) => { calls.push(`*:${ctx.service}.${ctx.method}`); });
	mock.on("talk.*", (ctx) => { calls.push(`talk.*:${ctx.method}`); });
	mock.on("square.*", (ctx) => { calls.push(`square.*:${ctx.method}`); });
	const token = await loginToken(mock);
	calls.length = 0; // login RPCs also matched "*"
	const { status, data } = await rpc(mock, "/S4", "getProfile", [], { token });
	assert.equal(status, 200);
	assert.equal(data[0][20], "モック 自分"); // builtin answered
	assert.deepEqual(calls, ["*:talk.getProfile", "talk.*:getProfile"]);
});

test("multiple handlers chain; next() twice runs the rest once", async (t) => {
	const mock = await start(t);
	let downstream = 0;
	mock.on("auth.createSession", async (ctx) => {
		const [a, b] = await Promise.all([ctx.next(), ctx.next()]);
		assert.equal(a, b); // same promise, same result object
		return a;
	});
	mock.on("auth.createSession", (ctx) => {
		downstream++;
		return ctx.next();
	});
	const { data } = await createSession(mock);
	assert.match(data[0][1], /^mock-auth-session-/);
	assert.equal(downstream, 1);
	assert.equal(mock.state.sessions.size, 1); // builtin ran once
});

test("unsubscribe function and off()", async (t) => {
	const mock = await start(t);
	const handler = (ctx) => ctx.exception(500, "blocked");
	const unsubscribe = mock.on("auth.createSession", handler);
	assert.equal((await createSession(mock)).data[1][2], "blocked");
	unsubscribe();
	unsubscribe(); // idempotent
	assert.match((await createSession(mock)).data[0][1], /^mock-auth-session-/);

	mock.on("auth.createSession", handler);
	assert.equal(mock.off("auth.createSession", handler), true);
	assert.equal(mock.off("auth.createSession", handler), false);
	assert.match((await createSession(mock)).data[0][1], /^mock-auth-session-/);

	assert.throws(() => mock.on("getProfile", handler), TypeError);
	assert.throws(() => mock.on("talk.*.x", handler), TypeError);
	assert.throws(() => mock.on("talk.getProfile", "nope"), TypeError);
});

test("handler throw answers 500 and logs", async (t) => {
	const mock = await start(t);
	mock.on("auth.createSession", () => { throw new Error("handler exploded"); });
	const { status } = await createSession(mock);
	assert.equal(status, 500);
	const entry = mock.state.requestLog.find((r) => r.rpc === "createSession");
	assert.match(entry.error, /handler exploded/);

	// An invalid return shape is a 500 too, not an empty success.
	mock.on("auth.createPinCode", () => ({}));
	const pin = await rpc(mock, "/acct/lgn/sq/v1", "createPinCode", [[12, 1, []]]);
	assert.equal(pin.status, 500);
});

test("handlers survive reset()", async (t) => {
	const mock = await start(t);
	mock.on("auth.createSession", (ctx) =>
		ctx.result([[12, 0, [[11, 1, "still-registered"]]]]));
	mock.reset();
	const res = await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	assert.equal(res.status, 200);
	assert.equal((await createSession(mock)).data[0][1], "still-registered");
});

test("default \"legy\": unregistered RPCs forward, handlers intercept", async (t) => {
	const upstream = await start(t);
	upstream.on("auth.createSession", (ctx) =>
		ctx.result([[12, 0, [[11, 1, "from-upstream"]]]]));
	upstream.on("auth.createPinCode", (ctx) =>
		ctx.result([[12, 0, [[11, 1, "upstream-pin"]]]]));
	const mock = await start(t, {
		default: "legy",
		upstream: upstreamOf(upstream),
	});
	// No handler: forwarded.
	assert.equal((await createSession(mock)).data[0][1], "from-upstream");
	// Handler + ctx.next() at the chain end: still legy.
	mock.on("auth.createPinCode", (ctx) => ctx.next());
	const pin = await rpc(mock, "/acct/lgn/sq/v1", "createPinCode", [[12, 1, []]]);
	assert.equal(pin.data[0][1], "upstream-pin");
	// Handler + ctx.mock(): builtin, despite default legy.
	mock.on("auth.createSession", (ctx) => ctx.mock());
	assert.match((await createSession(mock)).data[0][1], /^mock-auth-session-/);
});

test("defaults: method > service > default", async (t) => {
	const upstream = await start(t);
	let upstreamCalls = 0;
	upstream.on("*", (ctx) => {
		upstreamCalls++;
		return ctx.result([[12, 0, [[11, 1, "from-upstream"]]]]);
	});
	const mock = await start(t, {
		default: "mock",
		defaults: { auth: "legy", "auth.createSession": "mock" },
		upstream: upstreamOf(upstream),
	});
	// Method override beats the service default.
	assert.match((await createSession(mock)).data[0][1], /^mock-auth-session-/);
	assert.equal(upstreamCalls, 0);
	// Service default forwards the rest of auth.
	const pin = await rpc(mock, "/acct/lgn/sq/v1", "createPinCode", [[12, 1, []]]);
	assert.equal(pin.data[0][1], "from-upstream");
	assert.equal(upstreamCalls, 1);
	// Other services keep the overall default (builtin; auth error
	// here because no token, but crucially not forwarded).
	const profile = await rpc(mock, "/S4", "getProfile", []);
	assert.equal(profile.data[1][1], 1);
	assert.equal(upstreamCalls, 1);
});

test("legy forward failure throws; handler can catch and substitute", async (t) => {
	const dead = await start(t);
	const mock = await start(t, { upstream: upstreamOf(dead) });
	await dead.close(); // now a closed port (front port differs)
	let caught;
	mock.on("auth.createSession", async (ctx) => {
		try {
			return await ctx.legy();
		} catch (err) {
			caught = err;
			return ctx.result([[12, 0, [[11, 1, "fallback-session"]]]]);
		}
	});
	assert.equal((await createSession(mock)).data[0][1], "fallback-session");
	assert.match(caught.message, /upstream request failed/);

	// Uncaught, the same failure is a 500 (no silent mock fallback).
	mock.on("auth.createPinCode", (ctx) => ctx.legy());
	const pin = await rpc(mock, "/acct/lgn/sq/v1", "createPinCode", [[12, 1, []]]);
	assert.equal(pin.status, 500);
});

test("legy forward timeout throws", async (t) => {
	const upstream = await start(t);
	upstream.on("auth.createSession", async (ctx) => {
		await new Promise((r) => setTimeout(r, 300));
		return ctx.result([[12, 0, [[11, 1, "too-late"]]]]);
	});
	const mock = await start(t, {
		upstream: upstreamOf(upstream, { timeoutMs: 50 }),
	});
	let caught;
	mock.on("auth.createSession", async (ctx) => {
		try {
			return await ctx.legy();
		} catch (err) {
			caught = err;
			return ctx.result([[12, 0, [[11, 1, "timeout-fallback"]]]]);
		}
	});
	assert.equal((await createSession(mock)).data[0][1], "timeout-fallback");
	assert.match(caught.message, /timed out/);
});

/** /enc request encrypted to the mock key (client-fetch's method). */
async function encRpc(mock, innerPath, name, args, token) {
	const publicKeyPem = await fetchLegyPublicKey(mock.baseUrl);
	const aesKey = newLegyAesKey();
	const encrypted = encryptLegyRequest({
		publicKeyPem,
		aesKey,
		path: innerPath,
		accessToken: token,
		body: writeMessage(args, name, 4),
	});
	const res = await fetch(mock.baseUrl + "/enc", {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift",
			"x-le": "7",
			"x-lcs": encrypted.xLcs,
		},
		body: encrypted.payload,
	});
	const body = Buffer.from(await res.arrayBuffer());
	if (res.status !== 200 || !body.length) return { status: res.status };
	const decoded = decryptLegyResponse({ aesKey, body });
	return { status: res.status, data: readMessage(decoded.data).data };
}

test("/enc: handlers apply, ctx.mock() works, ctx.legy() throws", async (t) => {
	const mock = await start(t);
	const token = await loginToken(mock);
	let seenEnc;
	mock.on("talk.getProfile", async (ctx) => {
		seenEnc = ctx.enc;
		try {
			return await ctx.legy();
		} catch (err) {
			return ctx.exception(499, `legy unavailable: ${err.message}`);
		}
	});
	const blocked = await encRpc(mock, "/S4", "getProfile", [], token);
	assert.equal(seenEnc, true);
	assert.equal(blocked.data[1][1], 499);
	assert.match(blocked.data[1][2], /not available for \/enc/);

	// Same RPC through ctx.mock() over /enc answers normally.
	const mock2 = await start(t);
	const token2 = await loginToken(mock2);
	mock2.on("talk.getProfile", (ctx) => ctx.mock());
	const ok = await encRpc(mock2, "/S4", "getProfile", [], token2);
	assert.equal(ok.data[0][20], "モック 自分");
});

test("/enc with default \"legy\" answers 500 (cannot re-encrypt)", async (t) => {
	const upstream = await start(t);
	const mock = await start(t, {
		default: "legy",
		upstream: upstreamOf(upstream),
	});
	// Token issued by the upstream; /enc decryption only needs the
	// mock key, the forward is what must fail.
	const token = await loginToken(upstream);
	const res = await encRpc(mock, "/S4", "getProfile", [], token);
	assert.equal(res.status, 500);
});

test("QR check handler: request log pending/outcome preserved", async (t) => {
	const mock = await start(t);
	const check = () => rpc(mock, "/acct/lp/lgn/sq/v1", "checkQrCodeVerified",
		[[12, 1, [[11, 1, "session"]]]]);

	// Handler answers the check itself.
	mock.on("auth.checkQrCodeVerified", (ctx) =>
		ctx.result([[12, 0, [[2, 1, true]]]]));
	assert.equal((await check()).data[0][1], true);
	let entry = mock.state.requestLog.findLast((r) => r.rpc === "checkQrCodeVerified");
	assert.equal(entry.pending, false);
	assert.equal(entry.outcome, "handler");

	// Undefined素通し reaches the builtin control (immediate mode).
	const mock2 = await start(t);
	mock2.on("auth.checkQrCodeVerified", () => undefined);
	const res2 = await rpc(mock2, "/acct/lp/lgn/sq/v1", "checkQrCodeVerified",
		[[12, 1, [[11, 1, "session"]]]]);
	assert.equal(res2.data[0][1], true);
	entry = mock2.state.requestLog.findLast((r) => r.rpc === "checkQrCodeVerified");
	assert.equal(entry.pending, false);
	assert.equal(entry.outcome, "immediate");
});
