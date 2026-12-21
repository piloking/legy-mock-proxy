// Reaction event injection: Talk NOTIFIED_SEND_REACTION (140) /
// SEND_REACTION (139) in the APK param format (param1 = messageId,
// param2 = JSON {chatMid, curr?}, param3 = reactor mid for 140),
// Square NOTIFIED_UPDATE_MESSAGE_STATUS (46, aggregate status) +
// NOTIFICATION_MESSAGE_REACTION (47, name-only notification), and
// stored-state mutation so history fetches agree (reload QA).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { FRIENDS, SELF_MID, SQUARE_CHAT_MID } from "../src/seed.mjs";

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

test("inject-reaction: 140 op format, replace, cancel, paid; history agrees", async () => {
	const client = await login();
	const talk = client.base.talk;
	const hana = FRIENDS[0].mid;
	const injected = await admin("/__mock__/inject-message", {
		from: hana,
		text: "リアクション対象",
	});
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;

	const added = await admin("/__mock__/inject-reaction", {
		messageId: injected.messageId,
		reactionType: "LOVE",
	});
	assert.equal(added.chatMid, hana);
	assert.equal(added.from, hana);

	let sync = await talk.sync({ revision: rev });
	let ops = sync.operationResponse.operations.filter(
		(op) => op.type === "NOTIFIED_SEND_REACTION",
	);
	assert.equal(ops.length, 1);
	assert.equal(ops[0].param1, injected.messageId);
	assert.equal(ops[0].param3, hana);
	assert.deepEqual(JSON.parse(ops[0].param2), {
		chatMid: hana,
		curr: { predefinedReactionType: 3 },
	});

	// Same reactor again: replaced in stored state, not appended.
	await admin("/__mock__/inject-reaction", {
		messageId: injected.messageId,
		reactionType: 4,
	});
	let recent = await talk.getRecentMessagesV2({
		messageBoxId: hana,
		messagesCount: 5,
	});
	let target = recent.find((m) => String(m.id) === injected.messageId);
	assert.equal(target.reactions.length, 1);
	assert.equal(target.reactions[0].fromUserMid, hana);
	assert.equal(target.reactions[0].reactionType.predefinedReactionType, "FUN");

	// Paid reaction: curr.paidReactionType with string resourceType.
	await admin("/__mock__/inject-reaction", {
		messageId: injected.messageId,
		paid: { productId: "mock-emoji-1", emojiId: "3", resourceType: "ANIMATION", version: 2 },
	});
	sync = await talk.sync({ revision: rev });
	ops = sync.operationResponse.operations.filter(
		(op) => op.type === "NOTIFIED_SEND_REACTION",
	);
	assert.deepEqual(JSON.parse(ops.at(-1).param2).curr, {
		paidReactionType: {
			productId: "mock-emoji-1",
			emojiId: "3",
			resourceType: "ANIMATION",
			version: 2,
		},
	});
	recent = await talk.getRecentMessagesV2({ messageBoxId: hana, messagesCount: 5 });
	target = recent.find((m) => String(m.id) === injected.messageId);
	assert.equal(target.reactions.length, 1);
	assert.equal(target.reactions[0].reactionType.paidReactionType.productId, "mock-emoji-1");

	// Cancel: curr absent, stored reaction removed.
	await admin("/__mock__/inject-reaction", {
		messageId: injected.messageId,
		cancel: true,
	});
	sync = await talk.sync({ revision: rev });
	ops = sync.operationResponse.operations.filter(
		(op) => op.type === "NOTIFIED_SEND_REACTION",
	);
	assert.deepEqual(JSON.parse(ops.at(-1).param2), { chatMid: hana });
	recent = await talk.getRecentMessagesV2({ messageBoxId: hana, messagesCount: 5 });
	target = recent.find((m) => String(m.id) === injected.messageId);
	assert.equal(target.reactions?.length ?? 0, 0);
});

test("own react/cancelReaction RPCs push 139 in the same format", async () => {
	const client = await login();
	const talk = client.base.talk;
	const hana = FRIENDS[0].mid;
	const sent = await talk.sendMessage({ to: hana, text: "自分のリアクション" });
	const rev = (await talk.sync({ revision: 0 })).fullSyncResponse.nextRevision;

	await talk.react({ id: BigInt(sent.id), reaction: "NICE" });
	let sync = await talk.sync({ revision: rev });
	let ops = sync.operationResponse.operations.filter(
		(op) => op.type === "SEND_REACTION",
	);
	assert.equal(ops.length, 1);
	assert.equal(ops[0].param1, String(sent.id));
	assert.equal(ops[0].param3, undefined);
	assert.deepEqual(JSON.parse(ops[0].param2), {
		chatMid: hana,
		curr: { predefinedReactionType: 2 },
	});

	await talk.cancelReaction({
		cancelReactionRequest: { reqSeq: 1, messageId: BigInt(sent.id) },
	});
	sync = await talk.sync({ revision: rev });
	ops = sync.operationResponse.operations.filter(
		(op) => op.type === "SEND_REACTION",
	);
	assert.equal(ops.length, 2);
	assert.deepEqual(JSON.parse(ops.at(-1).param2), { chatMid: hana });
});

test("inject-square-reaction: 46 aggregate status + 47 notification, cancel", async () => {
	const client = await login();
	const sq = client.base.square;
	const injected = await admin("/__mock__/inject-square-message", {
		to: SQUARE_CHAT_MID,
		text: "スクエアリアクション対象",
	});
	const baselineToken = `mock-sq-sync-${injected.squareEventSeq}`;

	const added = await admin("/__mock__/inject-square-reaction", {
		to: SQUARE_CHAT_MID,
		messageId: injected.messageId,
		reactionType: "LOVE",
	});
	assert.deepEqual(added.pushedTypes, [46, 47]);
	assert.notEqual(added.from, SELF_MID);

	let mine = await sq.fetchMyEvents({ syncToken: baselineToken, limit: 100 });
	assert.deepEqual(
		mine.events.map((ev) => ev.type),
		["NOTIFIED_UPDATE_MESSAGE_STATUS", "NOTIFICATION_MESSAGE_REACTION"],
	);
	const status = mine.events[0].payload.notifiedUpdateMessageStatus;
	assert.equal(status.squareChatMid, SQUARE_CHAT_MID);
	assert.equal(status.messageId, injected.messageId);
	const reactionStatus = status.messageStatus.contents.messageReactionStatus;
	assert.equal(reactionStatus.totalCount, 1);
	assert.equal(
		reactionStatus.countByReactionType.LOVE
			?? reactionStatus.countByReactionType[3],
		1,
	);
	assert.equal(reactionStatus.myReaction, undefined);

	const notification = mine.events[1].payload.notificationMessageReaction;
	assert.equal(notification.squareChatMid, SQUARE_CHAT_MID);
	assert.equal(notification.messageId, injected.messageId);
	assert.equal(notification.type, "LOVE");
	assert.ok(notification.reactorName);
	// Notification payload carries no reactor mid.
	assert.equal(notification.reactorMid, undefined);
	assert.equal(notification.sMemberMid, undefined);

	// Cancel: aggregate drops to zero.
	await admin("/__mock__/inject-square-reaction", {
		to: SQUARE_CHAT_MID,
		messageId: injected.messageId,
		cancel: true,
	});
	mine = await sq.fetchMyEvents({ syncToken: mine.syncToken, limit: 100 });
	const cancelled = mine.events[0].payload.notifiedUpdateMessageStatus
		.messageStatus.contents.messageReactionStatus;
	assert.equal(cancelled.totalCount, 0);
});
