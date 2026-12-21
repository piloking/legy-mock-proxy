import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch, fetchLegyPublicKey } from "../src/client-fetch.mjs";

// linejs is a dev-only dependency of the tests; the mock itself has none.
const { loginWithQR, loginWithPassword } = await import(
	"../../linejs/packages/linejs/client/mod.ts"
);

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

// OBS requires an encrypted access token in x-line-access (the normal
// auth token gets 401, as with the official clients). Current linejs
// base.obs still sends the normal token, so tests rewrite the header
// for /r/* and /obs/* once a token has been issued (see obs.test.mjs).
const obsToken = { current: null };
const obsFetch = async (input, init) => {
	const request = new Request(input, init);
	const path = new URL(request.url).pathname.replace(/\/{2,}/g, "/");
	if (obsToken.current && (path.startsWith("/r/") || path.startsWith("/obs/"))) {
		request.headers.set("x-line-access", obsToken.current);
	}
	return fetch(request);
};

const init = (extra = {}) => ({
	endpoint: "legy-mock-proxy.local",
	fetch: createMockFetch(mock.baseUrl, { fetch: obsFetch }),
	// Token V3 + legy auto would encrypt to LINE's hardcoded key; the mock
	// cannot decrypt that. Plain RPC, or createMockFetch with the mock
	// public key for the /enc path (see the /enc test).
	legy: { encrypted: false },
	...extra,
});

test("error pages match measured legy responses, no CORS", async () => {
	for (const [path, status, length] of [
		["/sn", 400, 150],
		["/eg", 400, 150],
		["/ext/note/nt", 400, 150],
		["/hm", 400, 90],
		["/api/v3p/rs", 404, 37],
		["/api/v4p/rs", 404, 37],
		["/api/v3/TalkService.do", 404, 37],
	]) {
		const res = await fetch(mock.baseUrl + path);
		assert.equal(res.status, status, path);
		assert.equal((await res.text()).length, length, path);
		assert.equal(res.headers.get("access-control-allow-origin"), null, path);
		assert.equal(res.headers.get("content-security-policy"), null, path);
		assert.equal(res.headers.get("x-frame-options"), null, path);
	}
	const options = await fetch(mock.baseUrl + "/S4", { method: "OPTIONS" });
	assert.equal(options.headers.get("access-control-allow-origin"), null);
});

test("QR login (legacy) -> profile/friends/chats/history/send/sync", async () => {
	let pin;
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: (p) => (pin = p) },
		{ device: "IOSIPAD", ...init() },
	);
	assert.equal(pin, "123456");
	assert.equal(client.base.profile.displayName, "モック 自分");
	assert.match(client.base.authToken, /^mock-legacy-token-/);

	const ids = await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" });
	assert.equal(ids.length, 5); // 4 friends + official account
	const contacts = await client.base.talk.getContacts({ mids: ids });
	assert.deepEqual(
		contacts.map((c) => c.displayName),
		["佐藤 花", "鈴木 健", "高橋 葵", "田中 翔", "公式アカウント（モック）"],
	);

	const boxes = await client.base.talk.getMessageBoxes({
		messageBoxListRequest: {
			messageBoxCountLimit: 100,
			lastMessagesPerMessageBoxCount: 1,
			withUnreadCount: true,
		},
		syncReason: "INTERNAL",
	});
	assert.equal(boxes.messageBoxes.length, 6); // + official 1:1
	const shoBox = boxes.messageBoxes.find((b) => b.id === ids[3]);
	assert.equal(shoBox.unreadCount, 2);

	const hana = ids[0];
	const history = await client.base.talk.getPreviousMessagesV2WithRequest({
		request: { messageBoxId: hana, messagesCount: 50, withReadCount: true },
		syncReason: "INTERNAL",
	});
	assert.ok(history.some((m) => m.contentType === "STICKER"));
	assert.ok(history.some((m) => (m.reactions?.length ?? 0) >= 1));

	// E2EE seed message decrypts with linejs.
	const e2eeMsg = history.find((m) => m.chunks);
	assert.ok(e2eeMsg, "E2EE seed message present");
	const decrypted = await client.base.e2ee.decryptE2EEMessage({ ...e2eeMsg });
	assert.equal(decrypted.text, "これはE2EEメッセージ（モック）です");

	const sent = await client.base.talk.sendMessage({ to: hana, text: "送信テスト" });
	assert.equal(sent.text, "送信テスト");
	await client.base.talk.react({ id: BigInt(sent.id), reaction: "LOVE" });
	const recent = await client.base.talk.getRecentMessagesV2({
		messageBoxId: hana,
		messagesCount: 3,
	});
	assert.equal(recent.at(-1).reactions[0].reactionType.predefinedReactionType, "LOVE");
	await client.base.talk.unsendMessage({ seq: 99, messageId: sent.id });
	// Unsend keeps the row in history, marked
	// contentMetadata.UNSENT="true" with the body present
	// (real-device form, 2026-12-21).
	const afterUnsend = await client.base.talk.getRecentMessagesV2({
		messageBoxId: hana,
		messagesCount: 3,
	});
	const unsentRow = afterUnsend.find((m) => m.id === sent.id);
	assert.ok(unsentRow, "unsent message stays in history");
	assert.equal(unsentRow.contentMetadata?.UNSENT, "true");
	assert.equal(unsentRow.text, "送信テスト");

	// Mark-read clears the unread count.
	const shoHistory = await client.base.talk.getRecentMessagesV2({
		messageBoxId: ids[3],
		messagesCount: 10,
	});
	await client.base.talk.sendChatChecked({
		seq: 100,
		chatMid: ids[3],
		lastMessageId: shoHistory.at(-1).id,
	});
	const boxes2 = await client.base.talk.getMessageBoxes({
		messageBoxListRequest: { messageBoxCountLimit: 100, withUnreadCount: true },
		syncReason: "INTERNAL",
	});
	assert.equal(boxes2.messageBoxes.find((b) => b.id === ids[3]).unreadCount, 0);

	// Sync + admin injection.
	const sync0 = await client.base.talk.sync({ revision: 0 });
	const rev = sync0.fullSyncResponse.nextRevision;
	const inject = await fetch(mock.baseUrl + "/__mock__/inject-message", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "注入メッセージ" }),
	});
	assert.equal(inject.status, 200);
	const sync1 = await client.base.talk.sync({ revision: rev });
	assert.ok(
		sync1.operationResponse.operations.some((op) => op.message?.text === "注入メッセージ"),
	);
});

test("QR login (Token V3) over /enc LEGY transport", async () => {
	const publicKeyPem = await fetchLegyPublicKey(mock.baseUrl);
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "DESKTOPWIN",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl, { legyPublicKeyPem: publicKeyPem }),
			legy: { encrypted: false },
		},
	);
	assert.equal(client.base.authToken.split(".").length, 3, "JWT-shaped token");
	assert.equal(client.base.profile.displayName, "モック 自分");
	const ids = await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" });
	const sent = await client.base.talk.sendMessage({ to: ids[0], text: "enc経由送信" });
	assert.equal(sent.text, "enc経由送信");
	const sync = await client.base.talk.sync({ revision: 0 });
	assert.ok(sync.fullSyncResponse.nextRevision > 0);
});

test("/enc with undecryptable x-lcs returns empty 404 like real legy", async () => {
	const res = await fetch(mock.baseUrl + "/enc", {
		method: "POST",
		headers: { "x-le": "7", "x-lcs": "0008" + Buffer.from("not-a-real-key").toString("base64") },
		body: Buffer.alloc(32),
	});
	assert.equal(res.status, 404);
	assert.equal((await res.arrayBuffer()).byteLength, 0);
});

test("email login V2 and legacy", async () => {
	const v2 = await loginWithPassword(
		{ email: "mock@example.invalid", password: "mock-password", onPincodeRequest: () => {} },
		{ device: "DESKTOPMAC", ...init() },
	);
	assert.equal(v2.base.profile.displayName, "モック 自分");
	assert.equal(v2.base.authToken.split(".").length, 3);

	const legacy = await loginWithPassword(
		{ email: "mock@example.invalid", password: "mock-password", onPincodeRequest: () => {} },
		{ device: "IOSIPAD", ...init() },
	);
	assert.match(legacy.base.authToken, /^mock-legacy-token-/);
});

test("token refresh after MUST_REFRESH_V3_TOKEN", async () => {
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{ device: "DESKTOPWIN", ...init() },
	);
	const before = client.base.authToken;
	await fetch(mock.baseUrl + "/__mock__/force-refresh", { method: "POST" });
	const profile = await client.base.talk.getProfile();
	assert.equal(profile.displayName, "モック 自分");
	assert.notEqual(client.base.authToken, before);
});

test("OBS upload/download and sticker image", async () => {
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{ device: "IOSIPAD", ...init() },
	);
	// "<ttlSeconds>\x1e<token>" real format; OBS_GENERAL for OBS.
	const raw = await client.base.talk.acquireEncryptedAccessToken({ featureType: "OBS_GENERAL" });
	const [ttl, token] = raw.split("\x1e");
	assert.equal(ttl, "3600");
	obsToken.current = token;
	try {
		const up = await client.base.obs.uploadObjectForService({
			data: new Blob(["hello obs"]),
			oType: "file",
			obsPath: "talk/m/reqseq",
			filename: "hello.txt",
		});
		assert.match(up.objId, /^\d+$/);
		const down = await client.base.obs.downloadObjectForService({
			obsPath: "talk/m",
			oid: up.objId,
		});
		assert.equal(await down.text(), "hello obs");
	} finally {
		obsToken.current = null;
	}

	const sticker = await fetch(mock.baseUrl + "/stickers/1/1.png");
	assert.equal(sticker.status, 200);
	assert.equal(sticker.headers.get("content-type"), "image/png");
});

test("compact message /CA5 plain send", async () => {
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{ device: "IOSIPAD", ...init() },
	);
	const ids = await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" });
	const res = await client.base.talk.sendCompactPlainMessage({ to: ids[1], text: "compact送信" });
	assert.ok(res.messageId > 0n);
	const recent = await client.base.talk.getRecentMessagesV2({
		messageBoxId: ids[1],
		messagesCount: 3,
	});
	assert.equal(recent.at(-1).text, "compact送信");
});
