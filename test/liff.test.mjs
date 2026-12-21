import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";

// LIFF mock: /LIFF1 issueLiffView, consent-required shape, test app
// page, and the api.line.me stand-in used by the test page.
const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

async function login() {
	return loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "IOSIPAD",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
}

test("issueLiffView returns endpoint URL, tokens, scopes", async () => {
	const client = await login();
	const view = await client.base.liff.issueLiffView({ liffId: "mock-liff-1" });
	assert.equal(view.view.url, `${mock.baseUrl}/liff-app/mock-liff-1`);
	assert.equal(view.view.appName, "モックLIFF");
	assert.equal(view.accessToken, "mock-liff-access-mock-liff-1");
	assert.ok(view.contextToken);
	assert.ok(view.featureToken);
	assert.ok(view.idToken);
	assert.deepEqual(view.scopes, ["profile", "chat_message.write"]);
	assert.equal(view.liffId, "mock-liff-1");
});

test("issueLiffView consent-required surfaces LiffException", async () => {
	const client = await login();
	await assert.rejects(
		() => client.base.liff.issueLiffView({ liffId: "mock-consent-required" }),
		(e) => {
			const ex = e.data?.liffException;
			assert.equal(ex?.code, "CONSENT_REQUIRED");
			assert.equal(ex?.payload?.consentRequired?.channelId, "mock-channel");
			assert.match(ex?.payload?.consentRequired?.consentUrl ?? "", /liff-consent/);
			return true;
		},
	);
});

test("LIFF test app page + mock api profile/share", async () => {
	const page = await fetch(`${mock.baseUrl}/liff-app/mock-liff-1`);
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.match(html, /モックLIFFアプリ/);
	// Scheme-navigation triggers: liff:// same/different-app and
	// line:// open-chat creation (anchor + location.assign; the
	// octid is the fixed dummy "mock-ref").
	assert.match(html, /id="liff-scheme-link"/);
	assert.match(html, /id="liff-scheme-assign"/);
	assert.match(html, /id="liff-scheme-link-other" href="liff:\/\/app\/mock-other-liff\?/);
	assert.match(
		html,
		/id="line-scheme-link" href="line:\/\/square\/createSquare\?octid=mock-ref"/,
	);
	assert.match(html, /id="line-scheme-assign"/);
	assert.match(
		html,
		/location\.assign\("line:\/\/square\/createSquare\?octid=mock-ref"\)/,
	);

	const profile = await fetch(`${mock.baseUrl}/mock-api/v2/profile`, {
		headers: { authorization: "Bearer mock-liff-access-mock-liff-1" },
	});
	assert.equal(profile.status, 200);
	assert.equal((await profile.json()).displayName, "モック 自分");

	const unauth = await fetch(`${mock.baseUrl}/mock-api/v2/profile`);
	assert.equal(unauth.status, 401);

	const share = await fetch(`${mock.baseUrl}/mock-api/message/v3/share`, {
		method: "POST",
		headers: {
			authorization: "Bearer mock-liff-access-mock-liff-1",
			"content-type": "application/json",
		},
		body: JSON.stringify({ messages: [{ type: "text", text: "hi" }] }),
	});
	assert.equal(share.status, 200);
	const state = await (await fetch(`${mock.baseUrl}/__mock__/state`)).json();
	assert.equal(state.liffShares.length, 1);
});
