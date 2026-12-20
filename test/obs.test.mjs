import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";

// OBS shapes linejs produces (plain reqseq, E2EE keyMaterial, sidecars,
// Range). The mock stores E2EE ciphertext opaquely; plaintext must never
// appear in the stored object.
const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

const init = (extra = {}) => ({
	endpoint: "legy-mock-proxy.local",
	fetch: createMockFetch(mock.baseUrl),
	legy: { encrypted: false },
	...extra,
});

async function login() {
	return loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{ device: "IOSIPAD", ...init() },
	);
}

test("OBS reqseq upload creates a Square message; g2 download + Range", async () => {
	const client = await login();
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

	const range = await fetch(`${mock.baseUrl}/r/g2/m/${objId}`, {
		headers: { range: "bytes=0-5" },
	});
	assert.equal(range.status, 206);
	assert.equal(await range.text(), "square");
	assert.equal(range.headers.get("content-range"), "bytes 0-5/18");

	const head = await fetch(`${mock.baseUrl}/r/g2/m/${objId}`, { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get("content-length"), "18");
});

test("OBS E2EE media: ciphertext uploaded, preview sidecar, decrypt round-trip", async () => {
	const client = await login();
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
	const stored = await fetch(`${mock.baseUrl}/r/talk/emi/${sent.contentMetadata.OID}`);
	assert.equal(stored.status, 200);
	const storedText = Buffer.from(await stored.arrayBuffer()).toString("latin1");
	assert.ok(!storedText.includes(marker), "OBS object must not contain plaintext");

	const preview = await fetch(
		`${mock.baseUrl}/r/talk/emi/${sent.contentMetadata.OID}__ud-preview`,
	);
	assert.equal(preview.status, 200, "preview sidecar stored");

	const file = await client.base.obs.downloadMediaByE2EE(sent);
	assert.ok(file, "downloadMediaByE2EE returns a file");
	assert.equal(await file.text(), marker.repeat(64));
});
