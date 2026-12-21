// Album mock (/ext/album/... + album OBS) tests: raw wire-form checks
// plus a full linejs client.base.moa flow. No real server/account.
// The wire form is vyline-observed, not verified against the real
// server; these tests pin the mock to that form.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock, ALBUM_CHANNEL_ID } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { FRIENDS, GROUP_MID, SELF_MID } from "../src/seed.mjs";

const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

async function reset() {
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
}

const TOKEN = `mock-channel-access-token-${ALBUM_CHANNEL_ID}`;

/** Raw album REST call in the vyline-observed wire form. */
async function albumApi(path, { chatId = GROUP_MID, lhm = "GET", body, token = TOKEN } = {}) {
	const res = await fetch(mock.baseUrl + "/ext/album" + path, {
		method: "POST",
		headers: {
			accept: "application/json",
			"content-type": "application/json; charset=UTF-8",
			"x-line-channeltoken": token,
			"x-line-mid": SELF_MID,
			"x-lhm": lhm,
			...(chatId ? { "x-line-chat-id": chatId } : {}),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, json: await res.json() };
}

test("album REST: seed list / preview / all-chats list", async () => {
	await reset();
	const list = await albumApi("/api/v6/albums?cursor=&orderBy=createTimeDesc&include=");
	assert.equal(list.status, 200);
	assert.equal(list.json.code, 0);
	assert.equal(list.json.result.albums.length, 2);
	const seeded = list.json.result.albums.find((a) => a.albumId === "1001");
	assert.equal(seeded.chatId, GROUP_MID);
	assert.equal(seeded.title, "モック旅行アルバム");
	assert.equal(seeded.photoCount, 3);

	const preview = await albumApi(
		"/api/v6/albums/preview?pageSize=2&thumbnailCount=1&viewType=chatMenu",
	);
	assert.equal(preview.json.result.albums.length, 2);
	const withThumb = preview.json.result.albums.find((a) => a.albumId === "1001");
	assert.equal(withThumb.thumbnails.length, 1);
	assert.equal(withThumb.thumbnails[0].obsResourceId.svc, "album");

	const all = await albumApi("/moa/v2/albums?cursor=&orderBy=createTimeDesc&include=", {
		chatId: null,
	});
	assert.equal(all.json.result.albums.length, 2);

	// Another chat has no albums; the group albums do not leak into it.
	const peer = await albumApi("/api/v6/albums?cursor=&orderBy=createTimeDesc&include=", {
		chatId: FRIENDS[0].mid,
	});
	assert.equal(peer.json.result.albums.length, 0);
});

test("album REST: auth and chat-id validation", async () => {
	await reset();
	const badToken = await albumApi("/api/v6/albums", { token: "mock-channel-token-1375220249" });
	assert.equal(badToken.status, 401);
	assert.equal(badToken.json.code, 401);
	assert.equal(badToken.json.result, null);

	const noChat = await albumApi("/api/v6/albums", { chatId: null });
	assert.equal(noChat.status, 400);

	const unknown = await albumApi("/api/v6/albums/9999/photos", {});
	assert.equal(unknown.status, 404);
	// Seed album under the wrong chat is also 404.
	const wrongChat = await albumApi("/api/v6/albums/1001/photos", { chatId: FRIENDS[0].mid });
	assert.equal(wrongChat.status, 404);
});

test("album REST: create / duplicate title / update / share / delete", async () => {
	await reset();
	const created = await albumApi("/api/v6/albums/create?modifyDuplicateTitle=true", {
		lhm: "POST",
		body: { title: "新しいアルバム" },
	});
	assert.equal(created.json.code, 0);
	const albumId = created.json.result.albumId;
	assert.ok(albumId);
	assert.equal(created.json.result.album.title, "新しいアルバム");
	assert.equal(created.json.result.album.photoCount, 0);

	const dup = await albumApi("/api/v6/albums/create?modifyDuplicateTitle=true", {
		lhm: "POST",
		body: { title: "新しいアルバム" },
	});
	assert.equal(dup.json.result.album.title, "新しいアルバム (2)");

	const dupRejected = await albumApi("/api/v6/albums/create?modifyDuplicateTitle=false", {
		lhm: "POST",
		body: { title: "新しいアルバム" },
	});
	assert.equal(dupRejected.status, 409);

	const renamed = await albumApi(`/api/v6/albums/${albumId}/update`, {
		lhm: "POST",
		body: { title: "改名後" },
	});
	assert.equal(renamed.json.result.album.title, "改名後");

	const shared = await albumApi(`/api/v6/albums/${albumId}/share`, { lhm: "POST" });
	assert.equal(shared.json.code, 0);

	const deleted = await albumApi(`/api/v6/albums/${albumId}/delete`, { lhm: "POST" });
	assert.equal(deleted.json.code, 0);
	const list = await albumApi("/api/v6/albums");
	assert.ok(!list.json.result.albums.some((a) => a.albumId === albumId));
});

test("album REST: media list / add / delete with pagination", async () => {
	await reset();
	const photos = await albumApi(
		"/api/v6/albums/1001/photos?cursor=&pageSize=2&orderBy=createTimeDesc&include=album,countLimits&filterType=all",
	);
	assert.equal(photos.json.result.photos.length, 2);
	assert.ok(photos.json.result.nextCursor);
	assert.equal(photos.json.result.album.albumId, "1001");
	assert.equal(photos.json.result.countLimits.maxPhotoCount, 1000);
	const first = photos.json.result.photos[0];
	assert.equal(first.obsResourceId.svc, "album");
	assert.equal(first.obsResourceId.sid, "a");
	assert.ok(first.photoId);

	const page2 = await albumApi(
		`/api/v6/albums/1001/photos?cursor=${photos.json.result.nextCursor}&pageSize=2`,
	);
	assert.equal(page2.json.result.photos.length, 1);
	assert.equal(page2.json.result.nextCursor, undefined);

	const added = await albumApi("/api/v6/albums/1001/photos/create", {
		lhm: "POST",
		body: {
			photos: [
				{
					obsResourceId: { oid: "uploaded-oid-1", sid: "a", svc: "album" },
					width: 100,
					height: 50,
					resourceType: "IMAGE",
				},
			],
		},
	});
	assert.equal(added.json.code, 0);
	const newPhotoId = added.json.result.photos[0].photoId;
	assert.equal(added.json.result.photos[0].createUserMid, SELF_MID);

	const badAdd = await albumApi("/api/v6/albums/1001/photos/create", {
		lhm: "POST",
		body: { photos: [{ width: 1, height: 1 }] },
	});
	assert.equal(badAdd.status, 400);

	const removed = await albumApi("/api/v6/albums/1001/photos/delete", {
		lhm: "POST",
		body: { photoIds: [newPhotoId] },
	});
	assert.equal(removed.json.result.deletedCount, 1);
	const after = await albumApi("/api/v6/albums/1001/photos?pageSize=100");
	assert.equal(after.json.result.photos.length, 3);
});

test("album OBS: upload keeps client oid, download via /oa and /m1200", async () => {
	await reset();
	const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
	const params = Buffer.from(
		JSON.stringify({ ver: "2.0", type: "image", name: "client-oid-1.jpeg" }),
	).toString("base64");
	const upload = await fetch(mock.baseUrl + "/r/album/a/client-oid-1", {
		method: "POST",
		headers: {
			"x-line-channeltoken": TOKEN,
			"x-line-mid": GROUP_MID,
			"x-line-album": "1001",
			"upload-draft-interop-version": "6",
			"upload-complete": "?1",
			"content-type": "application/octet-stream",
			"x-obs-params": params,
		},
		body: bytes,
	});
	assert.equal(upload.status, 200);
	assert.equal(upload.headers.get("x-obs-oid"), "client-oid-1");

	// linejs downloadPhoto form: POST /oa/r/album/a/<oid>.
	const download = await fetch(mock.baseUrl + "/oa/r/album/a/client-oid-1", {
		method: "POST",
		headers: {
			"x-line-channeltoken": TOKEN,
			"x-line-mid": GROUP_MID,
			"x-line-album": "1001",
		},
	});
	assert.equal(download.status, 200);
	assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);

	// vyline thumbnail form: GET /r/album/a/<oid>/m1200.
	const thumb = await fetch(mock.baseUrl + "/r/album/a/client-oid-1/m1200", {
		headers: { "x-line-channeltoken": TOKEN, "x-line-mid": GROUP_MID },
	});
	assert.equal(thumb.status, 200);
	assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), bytes);

	// Seed album media requires the channel token (not auth-exempt).
	const noAuth = await fetch(mock.baseUrl + "/oa/r/album/a/mock-album-photo-1", {
		method: "POST",
	});
	assert.equal(noAuth.status, 401);
	const seedDownload = await fetch(mock.baseUrl + "/oa/r/album/a/mock-album-photo-1", {
		method: "POST",
		headers: { "x-line-channeltoken": TOKEN, "x-line-mid": GROUP_MID, "x-line-album": "1001" },
	});
	assert.equal(seedDownload.status, 200);
	assert.ok((await seedDownload.arrayBuffer()).byteLength > 0);
});

test("album requests land in the request log", async () => {
	await reset();
	await albumApi("/api/v6/albums");
	await albumApi("/api/v6/albums/create?modifyDuplicateTitle=true", {
		lhm: "POST",
		body: { title: "ログ確認" },
	});
	const res = await fetch(mock.baseUrl + "/__mock__/requests");
	const { requests } = await res.json();
	const albumEntries = requests.filter((r) => r.albumApi);
	assert.ok(albumEntries.some((r) => r.albumApi === "/api/v6/albums" && r.chatId === GROUP_MID));
	assert.ok(
		albumEntries.some((r) => r.albumApi === "/api/v6/albums/create" && r.lhm === "POST"),
	);
	assert.ok(requests.some((r) => r.path === "/ext/album/api/v6/albums"));
});

test("linejs client.base.moa full album flow against the mock", async () => {
	await reset();
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "IOSIPAD",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
	const moa = client.base.moa;

	const all = await moa.getAlbums();
	assert.equal(all.result.albums.length, 2);
	const chat = await moa.getChatAlbums({ chatId: GROUP_MID });
	assert.equal(chat.result.albums.length, 2);
	const preview = await moa.getChatAlbumsPreview({ chatId: GROUP_MID });
	assert.equal(preview.result.albums.length, 2);

	const created = await moa.createAlbum({ chatId: GROUP_MID, title: "linejsアルバム" });
	const albumId = created.result.albumId;
	assert.ok(albumId);

	const data = new Uint8Array([10, 20, 30, 40]);
	const uploaded = await moa.uploadMedia({ chatId: GROUP_MID, albumId, data });
	assert.equal(uploaded.obsResourceId.svc, "album");
	assert.equal(uploaded.obsResourceId.sid, "a");

	await moa.addPhotos({
		chatId: GROUP_MID,
		albumId,
		photos: [{ obsResourceId: uploaded.obsResourceId, width: 4, height: 3, resourceType: "IMAGE" }],
	});
	const photos = await moa.getPhotos({ chatId: GROUP_MID, albumId });
	assert.equal(photos.result.photos.length, 1);
	assert.equal(photos.result.photos[0].oid, uploaded.oid);

	const downloaded = await moa.downloadPhoto({ chatId: GROUP_MID, albumId, oid: uploaded.oid });
	assert.deepEqual(downloaded, data);

	await moa.updateAlbum({ chatId: GROUP_MID, albumId, title: "linejs改名" });
	await moa.shareAlbum({ chatId: GROUP_MID, albumId });
	await moa.deletePhotos({
		chatId: GROUP_MID,
		albumId,
		photoIds: [photos.result.photos[0].photoId],
	});
	const empty = await moa.getPhotos({ chatId: GROUP_MID, albumId });
	assert.equal(empty.result.photos.length, 0);

	await moa.deleteAlbum({ chatId: GROUP_MID, albumId });
	const after = await moa.getChatAlbums({ chatId: GROUP_MID });
	assert.ok(!after.result.albums.some((a) => a.albumId === albumId));
	assert.equal(
		after.result.albums.find((a) => a.albumId === "1001").title,
		"モック旅行アルバム",
	);
});
