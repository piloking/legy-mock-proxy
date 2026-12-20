import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";

// OBS shapes linejs produces (plain reqseq, E2EE keyMaterial, sidecars,
// Range). The mock stores E2EE ciphertext opaquely; plaintext must never
// appear in the stored object.
//
// OBS auth follows the official clients: the normal auth token is
// rejected (401); OBS requests carry an encrypted access token
// (acquireEncryptedAccessToken, OBS_GENERAL) in x-line-access, or a
// channel token on the channel route. Current linejs base.obs still
// puts the normal authToken on OBS, so these tests rewrite
// x-line-access to an issued encrypted token for /r/* and /obs/*
// requests (the shape a fixed client produces).
const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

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
	legy: { encrypted: false },
	...extra,
});

async function login() {
	obsToken.current = null;
	return loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{ device: "IOSIPAD", ...init() },
	);
}

/** Issue an encrypted access token via RPC and parse the real
 * "<ttlSeconds>\x1e<token>" response format. */
async function acquireEncryptedToken(client, featureType = "OBS_GENERAL") {
	const raw = await client.base.talk.acquireEncryptedAccessToken({ featureType });
	const sep = raw.indexOf("\x1e");
	assert.ok(sep > 0, "response has <ttl>\\x1e prefix");
	const ttlSeconds = Number(raw.slice(0, sep));
	const token = raw.slice(sep + 1);
	assert.ok(Number.isInteger(ttlSeconds) && ttlSeconds >= 0, "ttl is integer seconds");
	assert.match(token, /^mock-encrypted-access-[123]-[0-9a-f]+$/);
	return { ttlSeconds, token, raw };
}

async function loginWithObsToken() {
	const client = await login();
	const { token } = await acquireEncryptedToken(client);
	obsToken.current = token;
	return client;
}

const admin = async (path, body) => {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body ?? {}),
	});
	assert.equal(res.status, 200, path);
	return res.json();
};

test("OBS reqseq upload creates a Square message; g2 download + Range", async () => {
	const client = await loginWithObsToken();
	const state = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	const chatMid = state.squareChats[0].squareChatMid;

	const { objId } = await client.base.obs.uploadObjTalk(
		chatMid,
		"image",
		new Blob(["square-image-bytes"], { type: "image/png" }),
		undefined,
		"square.png",
	);
	assert.match(objId, /^\d+$/, "oid is numeric message-id shaped");

	const after = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	const created = after.squareMessages.find((m) => m.id === objId);
	assert.ok(created, "reqseq upload created the square message");
	assert.equal(created.contentType, 1);
	assert.equal(created.contentMetadata.OID, objId);
	assert.equal(created.contentMetadata.FILE_NAME, "square.png");

	const down = await client.base.obs.downloadMessageData({ messageId: objId, isSquare: true });
	assert.equal(await down.text(), "square-image-bytes");

	const auth = { "x-line-access": obsToken.current };
	const range = await fetch(`${mock.baseUrl}/r/g2/m/${objId}`, {
		headers: { ...auth, range: "bytes=0-5" },
	});
	assert.equal(range.status, 206);
	assert.equal(await range.text(), "square");
	assert.equal(range.headers.get("content-range"), "bytes 0-5/18");

	const head = await fetch(`${mock.baseUrl}/r/g2/m/${objId}`, { method: "HEAD", headers: auth });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get("content-length"), "18");
});

test("OBS E2EE media: ciphertext uploaded, preview sidecar, decrypt round-trip", async () => {
	const client = await loginWithObsToken();
	const ids = await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" });
	const marker = "PLAINTEXT-MARKER-obs-e2ee";
	const payload = new Blob([marker.repeat(64)], { type: "image/png" });

	const sent = await client.base.obs.uploadMediaByE2EE({
		data: payload,
		oType: "image",
		to: ids[0],
		filename: "secret.png",
	});
	assert.ok(sent.contentMetadata.OID, "message carries OID");
	assert.equal(sent.contentMetadata.SID, "emi");
	assert.ok(sent.chunks?.length, "keyMaterial rides in E2EE chunks");

	// What OBS holds is ciphertext: the marker must not appear.
	const auth = { "x-line-access": obsToken.current };
	const stored = await fetch(`${mock.baseUrl}/r/talk/emi/${sent.contentMetadata.OID}`, {
		headers: auth,
	});
	assert.equal(stored.status, 200);
	const storedText = Buffer.from(await stored.arrayBuffer()).toString("latin1");
	assert.ok(!storedText.includes(marker), "OBS object must not contain plaintext");

	const preview = await fetch(
		`${mock.baseUrl}/r/talk/emi/${sent.contentMetadata.OID}__ud-preview`,
		{ headers: auth },
	);
	assert.equal(preview.status, 200, "preview sidecar stored");

	const file = await client.base.obs.downloadMediaByE2EE(sent);
	assert.ok(file, "downloadMediaByE2EE returns a file");
	assert.equal(await file.text(), marker.repeat(64));
});

test("encrypted access token: issue format, OBS auth, channel route, revoke/retry, ttl", async () => {
	const client = await login();
	const before = await (await fetch(mock.baseUrl + "/__mock__/encrypted-access-tokens")).json();

	const { ttlSeconds, token } = await acquireEncryptedToken(client);
	assert.equal(ttlSeconds, 3600, "default ttl");
	const { token: videoToken } = await acquireEncryptedToken(client, "OBS_VIDEO");

	// Upload one object with the encrypted token.
	const params = Buffer.from(JSON.stringify({ type: "file", name: "auth.txt", ver: "2.0" }))
		.toString("base64");
	const upload = (headers) => fetch(`${mock.baseUrl}/r/talk/m/reqseq`, {
		method: "POST",
		headers: { "x-obs-params": params, "content-type": "application/octet-stream", ...headers },
		body: "auth-body",
	});
	const download = (headers, path) => fetch(mock.baseUrl + (path ?? `/r/talk/m/${oid}`), { headers });

	const up = await upload({ "x-line-access": token });
	assert.equal(up.status, 200, "encrypted token upload");
	const oid = up.headers.get("x-obs-oid");
	assert.match(oid, /^\d+$/);
	assert.equal(await (await download({ "x-line-access": token })).text(), "auth-body");

	// Normal auth token, missing token, unissued token, and a
	// wrong-purpose (OBS_VIDEO) token are all 401 on general OBS.
	for (const [label, headers] of [
		["normal auth token", { "x-line-access": client.base.authToken }],
		["no token", {}],
		["unissued token", { "x-line-access": "mock-encrypted-access-2-000000000000000000000000" }],
		["OBS_VIDEO token on general OBS", { "x-line-access": videoToken }],
	]) {
		assert.equal((await download(headers)).status, 401, `download: ${label}`);
		assert.equal((await upload(headers)).status, 401, `upload: ${label}`);
	}

	// Channel-token route: no encrypted token attached (official
	// behavior); an invalid channel token is 401 even alongside a
	// valid encrypted token.
	const channel = { "x-line-channeltoken": "mock-channel-access-token-1657618623" };
	assert.equal((await download(channel)).status, 200, "channel token download");
	assert.equal((await upload(channel)).status, 200, "channel token upload");
	assert.equal(
		(await download({ "x-line-channeltoken": "bogus", "x-line-access": token })).status,
		401,
		"invalid channel token wins over encrypted token",
	);

	// Video playback route: OBS_VIDEO via Cookie: la= (Android) or
	// x-line-access; OBS_GENERAL is the wrong purpose there.
	const playback = `/r/talk/m/${oid}/playback.obs`;
	assert.equal((await download({ cookie: `la=${videoToken}` }, playback)).status, 200);
	assert.equal((await download({ "x-line-access": videoToken }, playback)).status, 200);
	assert.equal((await download({ cookie: `la=${token}` }, playback)).status, 401);

	// Seed objects stay fetchable without auth (direct <img> QA);
	// runtime uploads above prove everything else requires it.
	const seed = await fetch(`${mock.baseUrl}/r/talk/m/mock-image-1`);
	assert.equal(seed.status, 200, "seed image direct fetch exemption");

	// Admin view: counts and timing only, never token values.
	const issued = await (await fetch(mock.baseUrl + "/__mock__/encrypted-access-tokens")).json();
	assert.equal(issued.issueCount, before.issueCount + 2);
	assert.ok(!JSON.stringify(issued).includes(token), "admin API must not expose token values");

	// Revoke -> 401 -> re-issue -> success (401-retry verification).
	const { revoked } = await admin("/__mock__/revoke-encrypted-access-tokens", { featureType: 2 });
	assert.ok(revoked >= 1);
	assert.equal((await download({ "x-line-access": token })).status, 401, "revoked token");
	const { token: renewed } = await acquireEncryptedToken(client);
	assert.equal((await download({ "x-line-access": renewed })).status, 200, "re-issued token");

	// Short ttl: ttlSeconds=0 issues an already-expired token.
	try {
		await admin("/__mock__/encrypted-access-token-ttl", { ttlSeconds: 0 });
		const expired = await acquireEncryptedToken(client);
		assert.equal(expired.ttlSeconds, 0);
		assert.equal(
			(await download({ "x-line-access": expired.token })).status,
			401,
			"expired token",
		);
		await admin("/__mock__/encrypted-access-token-ttl", { ttlSeconds: 60 });
		const short = await acquireEncryptedToken(client);
		assert.equal(short.ttlSeconds, 60);
		assert.equal((await download({ "x-line-access": short.token })).status, 200);
	} finally {
		await admin("/__mock__/encrypted-access-token-ttl", { ttlSeconds: null });
	}
});
