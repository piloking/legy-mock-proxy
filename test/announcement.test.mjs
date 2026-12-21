// Announcements: Talk get/create/removeChatRoomAnnouncement with
// RECEIVE_ANNOUNCEMENT (30) operations, Square get/create/delete
// SquareChatAnnouncement with NOTIFIED_UPDATE_SQUARE_CHAT_
// ANNOUNCEMENT (37) events, plus the Talk group / SquareChat seed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { GROUP_MID, SELF_MID, SQUARE_CHAT_MID } from "../src/seed.mjs";

const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

async function login() {
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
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

test("talk announcements: seed, create, remove, op 30", async () => {
	const client = await login();
	const talk = client.base.talk;

	const seeded = await talk.getChatRoomAnnouncements({ chatRoomMid: GROUP_MID });
	assert.equal(seeded.length, 1);
	assert.equal(seeded[0].contents.text, "グループトークのモックです");
	assert.ok(seeded[0].creatorMid);

	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;
	const created = await talk.createChatRoomAnnouncement({
		reqSeq: await client.base.getReqseq(),
		chatRoomMid: GROUP_MID,
		type: 0, // MESSAGE
		contents: { text: "集合は10時です" },
	});
	assert.equal(created.contents.text, "集合は10時です");
	assert.equal(created.creatorMid, SELF_MID);
	assert.ok(Number(created.announcementSeq) > Number(seeded[0].announcementSeq));

	let list = await talk.getChatRoomAnnouncements({ chatRoomMid: GROUP_MID });
	assert.equal(list.length, 2);

	await talk.removeChatRoomAnnouncement({
		reqSeq: await client.base.getReqseq(),
		chatRoomMid: GROUP_MID,
		announcementSeq: created.announcementSeq,
	});
	list = await talk.getChatRoomAnnouncements({ chatRoomMid: GROUP_MID });
	assert.deepEqual(
		list.map((a) => String(a.announcementSeq)),
		[String(seeded[0].announcementSeq)],
	);

	const sync = await talk.sync({ revision: rev });
	const ops = sync.operationResponse.operations.filter(
		(op) => op.type === "RECEIVE_ANNOUNCEMENT",
	);
	assert.equal(ops.length, 2); // create + remove
	assert.equal(ops[0].param1, GROUP_MID);
	assert.equal(ops[0].param2, String(created.announcementSeq));
});

test("square announcements: seed, create, delete, event 37", async () => {
	const client = await login();
	const square = client.base.square;

	const seeded = await square.getSquareChatAnnouncements({
		getSquareChatAnnouncementsRequest: { squareChatMid: SQUARE_CHAT_MID },
	});
	assert.equal(seeded.announcements.length, 1);
	const seedContents =
		seeded.announcements[0].contents.textMessageAnnouncementContents;
	assert.equal(seedContents.text, "スクエアのメイン雑談です。よろしく！");
	assert.ok(seedContents.messageId);
	assert.ok(seedContents.senderSquareMemberMid);

	// Drain the bootstrap so the cursor only sees new events.
	let page = await square.fetchMyEvents({ limit: 200 });
	while (page.continuationToken) {
		page = await square.fetchMyEvents({
			limit: 200,
			syncToken: page.continuationToken,
		});
	}
	const cursor = page.syncToken ?? page.continuationToken;

	const created = await square.createSquareChatAnnouncement({
		squareChatMid: SQUARE_CHAT_MID,
		senderMid: seedContents.senderSquareMemberMid,
		messageId: seedContents.messageId,
		text: "持ち物リスト確認",
		createdAt: Date.now(),
	});
	assert.equal(
		created.announcement.contents.textMessageAnnouncementContents.text,
		"持ち物リスト確認",
	);
	const seq = created.announcement.announcementSeq;

	let list = await square.getSquareChatAnnouncements({
		getSquareChatAnnouncementsRequest: { squareChatMid: SQUARE_CHAT_MID },
	});
	assert.equal(list.announcements.length, 2);

	await square.deleteSquareChatAnnouncement({
		deleteSquareChatAnnouncementRequest: {
			squareChatMid: SQUARE_CHAT_MID,
			announcementSeq: seq,
		},
	});
	list = await square.getSquareChatAnnouncements({
		getSquareChatAnnouncementsRequest: { squareChatMid: SQUARE_CHAT_MID },
	});
	assert.equal(list.announcements.length, 1);

	const events = await square.fetchMyEvents({ limit: 200, syncToken: cursor });
	const updates = events.events.filter(
		(ev) => ev.type === "NOTIFIED_UPDATE_SQUARE_CHAT_ANNOUNCEMENT",
	);
	assert.equal(updates.length, 2); // create + delete
	assert.equal(
		updates[0].payload.notifiedUpdateSquareChatAnnouncement.squareChatMid,
		SQUARE_CHAT_MID,
	);
	assert.equal(
		String(updates[0].payload.notifiedUpdateSquareChatAnnouncement.announcementSeq),
		String(seq),
	);
});
