// QR login control (admin API /__mock__/qr-login): immediate
// (default) / manual hold + approve / expired Timeout, PIN mode,
// longPolling budget, client-abort cleanup, request-log outcomes,
// reset. Raw thrift + linejs client against the mock only; no real
// server/account.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";

const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

async function admin(path, body) {
	const res = await fetch(mock.baseUrl + path, body === undefined
		? undefined
		: {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	return { status: res.status, json: await res.json() };
}
const reset = () => fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
const qrState = async () => (await admin("/__mock__/qr-login")).json;
const requests = async () =>
	(await (await fetch(mock.baseUrl + "/__mock__/requests")).json()).requests;

async function rpc(name, args, { path = "/acct/lp/lgn/sq/v1", signal } = {}) {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT" },
		body: writeMessage(args, name, 4),
		signal,
	});
	assert.equal(res.status, 200);
	return readMessage(Buffer.from(await res.arrayBuffer()));
}
async function session() {
	const s = await rpc("createSession", [[12, 1, []]], { path: "/acct/lgn/sq/v1" });
	return s.data[0][1];
}
const checkArgs = (id) => [[12, 1, [[11, 1, id]]]];

async function waitFor(fn, label) {
	for (let i = 0; i < 200; i++) {
		if (await fn()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail(`waitFor timed out: ${label}`);
}
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

test("default immediate approval, defaults in admin state", async () => {
	await reset();
	const state = await qrState();
	assert.deepEqual(
		{
			mode: state.mode, pinMode: state.pinMode,
			max: state.longPollingMaxCount, interval: state.longPollingIntervalSec,
			pending: state.pending, counts: state.counts,
		},
		{
			mode: "immediate", pinMode: "immediate", max: 12, interval: 1,
			pending: { qr: 0, pin: 0 },
			counts: { checkQrCodeVerified: 0, checkPinCodeVerified: 0, aborted: 0 },
		},
	);
	const id = await session();
	const secure = await rpc("createQrCodeForSecure", checkArgs(id), { path: "/acct/lgn/sq/v1" });
	assert.equal(secure.data[0][2], 12);
	assert.equal(secure.data[0][3], 1);
	const qr = await rpc("checkQrCodeVerified", checkArgs(id));
	assert.equal(qr.data[0][1], true);
	const pin = await rpc("checkPinCodeVerified", checkArgs(id));
	assert.equal(pin.data[0][1], true);
	const log = (await requests()).filter((r) => r.rpc?.startsWith("check"));
	assert.deepEqual(log.map((r) => [r.rpc, r.outcome, r.pending]), [
		["checkQrCodeVerified", "immediate", false],
		["checkPinCodeVerified", "immediate", false],
	]);
});

test("manual mode holds QR and PIN checks until approve", async () => {
	await reset();
	await admin("/__mock__/qr-login", { mode: "manual", pinMode: "manual" });
	const id = await session();

	let qrSettled = false;
	const qrPromise = rpc("checkQrCodeVerified", checkArgs(id))
		.then((r) => { qrSettled = true; return r; });
	await waitFor(async () => (await qrState()).pending.qr === 1, "qr pending");
	await tick();
	assert.equal(qrSettled, false, "held before approve");
	const held = (await requests()).find((r) => r.rpc === "checkQrCodeVerified");
	assert.equal(held.pending, true);
	assert.equal(held.qrLoginMode, "manual");

	const approved = await admin("/__mock__/qr-login/approve", { target: "qr" });
	assert.equal(approved.json.released.qr, 1);
	assert.equal((await qrPromise).data[0][1], true);
	assert.equal((await qrState()).pending.qr, 0);

	const pinPromise = rpc("checkPinCodeVerified", checkArgs(id));
	await waitFor(async () => (await qrState()).pending.pin === 1, "pin pending");
	await admin("/__mock__/qr-login/approve", { target: "pin" });
	assert.equal((await pinPromise).data[0][1], true);

	const log = (await requests()).filter((r) => r.rpc?.startsWith("check"));
	assert.deepEqual(log.map((r) => r.outcome), ["approved", "approved"]);
});

test("approve with no waiter arms the next check only", async () => {
	await reset();
	await admin("/__mock__/qr-login", { mode: "manual" });
	const id = await session();
	const armed = await admin("/__mock__/qr-login/approve", { target: "qr" });
	assert.equal(armed.json.released.qr, 0);
	assert.equal(armed.json.armed.qr, true);
	assert.equal((await rpc("checkQrCodeVerified", checkArgs(id))).data[0][1], true);
	// One-shot: the following check is held again.
	const held = rpc("checkQrCodeVerified", checkArgs(id));
	await waitFor(async () => (await qrState()).pending.qr === 1, "held again");
	await admin("/__mock__/qr-login/approve", { target: "qr" });
	assert.equal((await held).data[0][1], true);
});

test("client abort removes the held waiter and logs aborted", async () => {
	await reset();
	await admin("/__mock__/qr-login", { mode: "manual" });
	const id = await session();
	const controller = new AbortController();
	const held = rpc("checkQrCodeVerified", checkArgs(id), { signal: controller.signal });
	const rejection = assert.rejects(held);
	await waitFor(async () => (await qrState()).pending.qr === 1, "qr pending");
	controller.abort();
	await rejection;
	await waitFor(async () => (await qrState()).pending.qr === 0, "waiter removed");
	const state = await qrState();
	assert.equal(state.counts.checkQrCodeVerified, 1);
	assert.equal(state.counts.aborted, 1);
	const entry = (await requests()).find((r) => r.rpc === "checkQrCodeVerified");
	assert.equal(entry.aborted, true);
	assert.equal(entry.outcome, "aborted");
	assert.equal(entry.pending, false);
	// No leak: a later check still works.
	await admin("/__mock__/qr-login", { mode: "immediate" });
	assert.equal((await rpc("checkQrCodeVerified", checkArgs(id))).data[0][1], true);
});

test("expired mode: Timeout exception, polling budget, linejs gives up then reissue works", async () => {
	await reset();
	const set = await admin("/__mock__/qr-login", {
		mode: "expired", longPollingMaxCount: 2, longPollingIntervalSec: 0,
	});
	assert.equal(set.json.longPollingMaxCount, 2);
	const id = await session();
	const secure = await rpc("createQrCodeForSecure", checkArgs(id), { path: "/acct/lgn/sq/v1" });
	assert.equal(secure.data[0][2], 2);
	assert.equal(secure.data[0][3], 0);
	const expired = await rpc("checkQrCodeVerified", checkArgs(id));
	assert.equal(expired.data[1][1], 408);
	assert.match(expired.data[1][2], /Timeout/);
	assert.match(expired.data[1][2], /status=408/);

	// linejs polls maxCount times, then throws its TimeoutError.
	await reset();
	await admin("/__mock__/qr-login", {
		mode: "expired", longPollingMaxCount: 2, longPollingIntervalSec: 0,
	});
	await assert.rejects(
		loginWithQR(
			{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
			{
				device: "DESKTOPWIN",
				endpoint: "legy-mock-proxy.local",
				fetch: createMockFetch(mock.baseUrl),
				legy: { encrypted: false },
			},
		),
		/Timeout/,
	);
	assert.equal((await qrState()).counts.checkQrCodeVerified, 2);
	const log = (await requests()).filter((r) => r.rpc === "checkQrCodeVerified");
	assert.equal(log.length, 2);
	assert.ok(log.every((r) => r.outcome === "timeout"));

	// Reissue: back to immediate, login completes.
	await admin("/__mock__/qr-login", { mode: "immediate" });
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "DESKTOPWIN",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
	assert.equal(client.base.profile.displayName, "モック 自分");
});

test("linejs manual QR + PIN approval completes login", async () => {
	await reset();
	await admin("/__mock__/qr-login", {
		mode: "manual", pinMode: "manual",
		longPollingMaxCount: 3, longPollingIntervalSec: 30,
	});
	let pin = null;
	const login = loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: (p) => { pin = p; } },
		{
			device: "DESKTOPWIN",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
	await waitFor(async () => (await qrState()).pending.qr === 1, "qr held");
	await tick();
	assert.equal(pin, null, "PIN not reached before QR approve");
	await admin("/__mock__/qr-login/approve", { target: "qr" });
	await waitFor(async () => (await qrState()).pending.pin === 1, "pin held");
	assert.equal(pin, "123456");
	await admin("/__mock__/qr-login/approve", { target: "pin" });
	const client = await login;
	assert.equal(client.base.profile.displayName, "モック 自分");
});

test("mode switch releases held checks; validation; reset restores defaults", async () => {
	await reset();
	assert.equal((await admin("/__mock__/qr-login", { mode: "bogus" })).status, 400);
	assert.equal((await admin("/__mock__/qr-login", { longPollingMaxCount: 0 })).status, 400);
	assert.equal((await admin("/__mock__/qr-login", { longPollingIntervalSec: -1 })).status, 400);
	assert.equal((await admin("/__mock__/qr-login/approve", { target: "bogus" })).status, 400);

	const id = await session();
	await admin("/__mock__/qr-login", { mode: "manual" });
	const toExpired = rpc("checkQrCodeVerified", checkArgs(id));
	await waitFor(async () => (await qrState()).pending.qr === 1, "held");
	await admin("/__mock__/qr-login", { mode: "expired" });
	assert.match((await toExpired).data[1][2], /Timeout/);

	await admin("/__mock__/qr-login", { mode: "manual" });
	const toImmediate = rpc("checkQrCodeVerified", checkArgs(id));
	await waitFor(async () => (await qrState()).pending.qr === 1, "held again");
	await admin("/__mock__/qr-login", { mode: "immediate" });
	assert.equal((await toImmediate).data[0][1], true);

	// reset releases a held check with Timeout and restores defaults.
	await admin("/__mock__/qr-login", {
		mode: "manual", pinMode: "expired",
		longPollingMaxCount: 2, longPollingIntervalSec: 0,
	});
	const heldAtReset = rpc("checkQrCodeVerified", checkArgs(id));
	await waitFor(async () => (await qrState()).pending.qr === 1, "held at reset");
	await reset();
	assert.match((await heldAtReset).data[1][2], /Timeout/);
	const state = await qrState();
	assert.deepEqual(
		[state.mode, state.pinMode, state.longPollingMaxCount,
			state.longPollingIntervalSec, state.pending.qr, state.counts.aborted],
		["immediate", "immediate", 12, 1, 0, 0],
	);
	const id2 = await session();
	assert.equal((await rpc("checkQrCodeVerified", checkArgs(id2))).data[0][1], true);
	// state endpoint carries the summary too.
	const full = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	assert.equal(full.qrLogin.mode, "immediate");
});
