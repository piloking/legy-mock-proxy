// Chat-detail event injection (CHAT-DETAIL-EVENTS.md): Talk detail
// operations (121/122/49 + raw membership ops) mutate state a later
// getChats / getContacts / getNotificationSettings returns, the pin
// RPCs (updateChat FAVORITE_TIMESTAMP / updateContactSetting
// CONTACT_SETTING_FAVORITE) do the same from the client side, Square
// detail events (12/13/14/30/31) carry the new values, and the
// request log records detail-fetch batch sizes for TTL-burst QA.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { FRIENDS, GROUP_MID, SQUARE_CHAT_MID } from "../src/seed.mjs";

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

async function admin(path, body) {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body ?? {}),
	});
	assert.equal(res.status, 200, path);
	return res.json();
}

test("inject-chat-detail: 122 op + getChats returns new name/pin/mute/icon", async () => {
	const client = await login();
	const talk = client.base.talk;
	const before1 = await talk.getChats({ chatMids: [GROUP_MID], withMembers: true });
	assert.equal(before1.chats[0].chatName, "モック開発グループ");
	assert.equal(before1.chats[0].notificationDisabled, false);
	assert.equal(Number(before1.chats[0].favoriteTimestamp), 0);
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;

	const injected = await admin("/__mock__/inject-chat-detail", {
		chatMid: GROUP_MID,
		chatName: "改名グループ",
		notificationDisabled: true,
		favoriteTimestamp: 1766000001000,
		picturePath: "/mock/chat/renamed.jpg",
		inviteeMids: [FRIENDS[3].mid],
	});
	assert.equal(injected.chatMid, GROUP_MID);

	// The operation itself carries only param1 = chatMid.
	const sync = await talk.sync({ revision: rev });
	const op = sync.operationResponse.operations.find(
		(o) => o.type === "NOTIFIED_UPDATE_CHAT" || o.type === 122,
	);
	assert.ok(op, "NOTIFIED_UPDATE_CHAT (122) in sync");
	assert.equal(op.param1, GROUP_MID);

	// Re-fetching just that chat yields the new detail.
	const after1 = await talk.getChats({
		chatMids: [GROUP_MID],
		withMembers: true,
		withInvitees: true,
	});
	const chat = after1.chats[0];
	assert.equal(chat.chatName, "改名グループ");
	assert.equal(chat.notificationDisabled, true);
	assert.equal(Number(chat.favoriteTimestamp), 1766000001000);
	assert.equal(chat.picturePath, "/mock/chat/renamed.jpg");
	assert.deepEqual(Object.keys(chat.extra.groupExtra.inviteeMids), [FRIENDS[3].mid]);
});

test("inject-contact-detail: 49 op + getContacts/getNotificationSettings", async () => {
	const client = await login();
	const talk = client.base.talk;
	const mid = FRIENDS[0].mid;
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;

	await admin("/__mock__/inject-contact-detail", {
		mid,
		displayNameOverridden: "はな（改名）",
		favoriteTime: 1766000002000,
		mute: true,
	});

	const sync = await talk.sync({ revision: rev });
	const op = sync.operationResponse.operations.find(
		(o) => o.type === "UPDATE_CONTACT" || o.type === 49,
	);
	assert.ok(op, "UPDATE_CONTACT (49) in sync");
	assert.equal(op.param1, mid);

	const contacts = await talk.getContacts({ mids: [mid] });
	assert.equal(contacts[0].displayNameOverridden, "はな（改名）");
	assert.equal(Number(contacts[0].favoriteTime), 1766000002000);

	const settings = await talk.getNotificationSettings({
		request: { chatMids: [mid, FRIENDS[1].mid], syncReason: "INTERNAL" },
	});
	assert.equal(
		settings.notificationSettingEntries[mid].notificationSetting.mute,
		true,
	);
	assert.equal(
		settings.notificationSettingEntries[FRIENDS[1].mid].notificationSetting.mute,
		false,
	);
});

test("inject-operation: raw membership ops with \\x1e-joined params", async () => {
	const client = await login();
	const talk = client.base.talk;
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;
	await admin("/__mock__/inject-operation", {
		type: 124, // NOTIFIED_INVITE_INTO_CHAT
		param1: GROUP_MID,
		param2: FRIENDS[0].mid,
		param3: [FRIENDS[1].mid, FRIENDS[2].mid],
	});
	await admin("/__mock__/inject-operation", {
		type: 137, // SEND_CHAT_HIDDEN
		param1: GROUP_MID,
		param2: "1766000003000",
		param3: "1",
	});
	const sync = await talk.sync({ revision: rev });
	const ops = sync.operationResponse.operations;
	const invite = ops.find((o) => o.type === "NOTIFIED_INVITE_INTO_CHAT" || o.type === 124);
	assert.equal(invite.param3, `${FRIENDS[1].mid}\x1e${FRIENDS[2].mid}`);
	const hidden = ops.find((o) => o.type === "SEND_CHAT_HIDDEN" || o.type === 137);
	assert.equal(hidden.param3, "1");
});

test("inject-square-chat-detail: 30/12 rename, 13 memberCount, 14 mute, 31 icon", async () => {
	const client = await login();
	const sq = client.base.square;
	// Drain the bootstrap so the cursor sits at the head.
	let page = await sq.fetchMyEvents({ limit: 200 });
	while (page.continuationToken) {
		page = await sq.fetchMyEvents({ limit: 200, syncToken: page.continuationToken });
	}
	let cursor = page.syncToken;

	const collect = async () => {
		const res = await sq.fetchMyEvents({ limit: 200, syncToken: cursor });
		cursor = res.syncToken;
		return res.events ?? [];
	};
	const typeOf = (ev) => ev.type;

	// Rename + memberCount + mute in one injection.
	const injected = await admin("/__mock__/inject-square-chat-detail", {
		squareChatMid: SQUARE_CHAT_MID,
		name: "メイン雑談（改名）",
		memberCount: 42,
		muted: true,
	});
	assert.deepEqual(injected.pushedTypes, [30, 12, 13, 14]);
	const events = await collect();
	const byType = new Map(events.map((ev) => [typeOf(ev), ev]));
	const nameEv = [...byType.values()].find(
		(ev) => ev.payload?.notifiedUpdateSquareChatProfileName,
	);
	assert.equal(
		nameEv.payload.notifiedUpdateSquareChatProfileName.updatedChatName,
		"メイン雑談（改名）",
	);
	const updateEv = [...byType.values()].find(
		(ev) => ev.payload?.notifiedUpdateSquareChat,
	);
	assert.equal(
		updateEv.payload.notifiedUpdateSquareChat.squareChat.name,
		"メイン雑談（改名）",
	);
	const statusEv = [...byType.values()].find(
		(ev) => ev.payload?.notifiedUpdateSquareChatStatus,
	);
	assert.equal(
		statusEv.payload.notifiedUpdateSquareChatStatus.statusWithoutMessage.memberCount,
		42,
	);
	const memberEv = [...byType.values()].find(
		(ev) => ev.payload?.notifiedUpdateSquareChatMember,
	);
	assert.equal(
		memberEv.payload.notifiedUpdateSquareChatMember.squareChatMember
			.notificationForMessage,
		false,
	);

	// Icon change as 31 alone: payload has no hash, getSquareChat
	// returns the new one (the client's refetch path).
	const iconInjected = await admin("/__mock__/inject-square-chat-detail", {
		squareChatMid: SQUARE_CHAT_MID,
		chatImageObsHash: "mock-square-chat-icon-99",
		events: [31],
	});
	assert.deepEqual(iconInjected.pushedTypes, [31]);
	const iconEvents = await collect();
	assert.equal(iconEvents.length, 1);
	assert.ok(iconEvents[0].payload?.notifiedUpdateSquareChatProfileImage);
	const chat = await sq.getSquareChat({ squareChatMid: SQUARE_CHAT_MID });
	assert.equal(chat.squareChat.chatImageObsHash, "mock-square-chat-icon-99");
	// Mute/memberCount state also reads back through getSquareChat.
	assert.equal(chat.squareChatMember.notificationForMessage, false);
	assert.equal(chat.squareChatStatus.otherStatus.memberCount, 42);
});

test("request log records detail-fetch batch sizes", async () => {
	const client = await login();
	const talk = client.base.talk;
	await talk.getChats({ chatMids: [GROUP_MID], withMembers: true });
	await talk.getContacts({ mids: FRIENDS.map((f) => f.mid) });
	await talk.getNotificationSettings({
		request: { chatMids: [FRIENDS[0].mid], syncReason: "INTERNAL" },
	});
	const { requests } = await (await fetch(mock.baseUrl + "/__mock__/requests")).json();
	const getChats = requests.filter((r) => r.rpc === "getChats");
	assert.ok(getChats.length >= 1);
	assert.equal(getChats.at(-1).chatMidCount, 1);
	assert.deepEqual(getChats.at(-1).chatMids, [GROUP_MID]);
	const getContacts = requests.filter((r) => r.rpc === "getContacts");
	assert.equal(getContacts.at(-1).contactMidCount, FRIENDS.length);
	assert.deepEqual(
		getContacts.at(-1).contactMids,
		FRIENDS.map((f) => f.mid),
	);
	const settings = requests.filter((r) => r.rpc === "getNotificationSettings");
	assert.equal(settings.at(-1).chatMidCount, 1);
});

test("updateChat pin/unpin: favoriteTimestamp 1|0 -> real time / 0 + 121 ops", async () => {
	const client = await login();
	const talk = client.base.talk;
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;
	const pin = (favoriteTimestamp) =>
		talk.updateChat({
			request: {
				reqSeq: 1,
				chat: { chatMid: GROUP_MID, favoriteTimestamp },
				updatedAttribute: "FAVORITE_TIMESTAMP",
			},
		});
	const favoriteOf = async () =>
		Number(
			(await talk.getChats({ chatMids: [GROUP_MID], withMembers: true }))
				.chats[0].favoriteTimestamp,
		);

	// Pin: the client sends 1, the mock stamps the actual time.
	const result = await pin(1);
	// success is an empty struct; the mock encoder omits empty
	// structs (same as markAsRead), so linejs reads undefined.
	assert.equal(result, undefined);
	const pinned = await favoriteOf();
	assert.ok(pinned > 1_000_000_000_000, `real epoch ms, got ${pinned}`);
	assert.ok(pinned <= Date.now());

	// Unpin: 0 clears it.
	await pin(0);
	assert.equal(await favoriteOf(), 0);

	const sync = await talk.sync({ revision: rev });
	const ops = sync.operationResponse.operations.filter(
		(o) => o.type === "UPDATE_CHAT" || o.type === 121,
	);
	assert.equal(ops.length, 2);
	assert.ok(ops.every((o) => o.param1 === GROUP_MID));
});

test("updateContactSetting pin/unpin: favoriteTime + 49 ops, other flags no-op", async () => {
	const client = await login();
	const talk = client.base.talk;
	const mid = FRIENDS[0].mid;
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;
	const favoriteOf = async () =>
		Number((await talk.getContacts({ mids: [mid] }))[0].favoriteTime);

	await talk.updateContactSetting({
		reqSeq: 1,
		mid,
		flag: "CONTACT_SETTING_FAVORITE",
		value: "true",
	});
	const pinned = await favoriteOf();
	assert.ok(pinned > 1_000_000_000_000, `real epoch ms, got ${pinned}`);
	assert.ok(pinned <= Date.now());

	// Other flags are accepted and change nothing (no op either,
	// checked by the 49 count below).
	await talk.updateContactSetting({
		reqSeq: 2,
		mid,
		flag: "CONTACT_SETTING_NOTIFICATION_DISABLE",
		value: "true",
	});
	assert.equal(await favoriteOf(), pinned);

	await talk.updateContactSetting({
		reqSeq: 3,
		mid,
		flag: "CONTACT_SETTING_FAVORITE",
		value: "false",
	});
	assert.equal(await favoriteOf(), 0);

	const sync = await talk.sync({ revision: rev });
	const ops = sync.operationResponse.operations.filter(
		(o) => o.type === "UPDATE_CONTACT" || o.type === 49,
	);
	assert.equal(ops.length, 2);
	assert.ok(ops.every((o) => o.param1 === mid && o.param2 === "8"));
});
