// User ticket + friend add (Relation /RE4) and CONTACT / RICH seed
// messages: generateUserTicket echoes its args and reissue changes
// the id; issued tickets (and the seed USER_TICKET) resolve via
// findContactBySearchIdOrTicketV3's ticket branch to the non-friend
// seed, searchId resolves by userid, unknown identifiers throw;
// addFriendByMid moves the contact into friends (friend ids /
// getContactsV3 friendDetail reflect it, re-add idempotent, unknown
// mid throws, trackingMeta lands in the request log). Group seed
// carries CONTACT friend/non-friend/vCard forms and RICH
// basic/javascript:/sendMessage+postback/broken/ALT_TEXT-only forms
// mid-group, leaving the last message and unread count unchanged.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";
import {
	FRIENDS,
	GROUP_MID,
	NON_FRIEND_MID,
	NON_FRIEND_NAME,
	USER_TICKET,
} from "../src/seed.mjs";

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

/** Raw thrift RPC; returns the decoded result struct (fid-keyed). */
async function rpc(path, name, args, token) {
	const res = await fetch(mock.baseUrl + path, {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift",
			...(token ? { "x-line-access": token } : {}),
		},
		body: writeMessage(args, name, 4),
	});
	assert.equal(res.status, 200);
	return readMessage(Buffer.from(await res.arrayBuffer())).data;
}

/** Legacy token via the builtin QR login (state already reset). */
async function loginToken() {
	const data = await rpc("/acct/lgn/sq/v1", "qrCodeLoginV2", [[12, 1, []]]);
	return data[0][2];
}

/** findContactBySearchIdOrTicketV3 raw: identifier union fid 1/2. */
const findRaw = (token, fid, value) =>
	rpc("/RE4", "findContactBySearchIdOrTicketV3", [[12, 1, [[12, 1, [[11, fid, value]]]]]], token);

test("generateUserTicket echoes args, reissue changes id, tickets resolve", async () => {
	const client = await login();
	const token = await loginToken();

	const first = await client.base.talk.generateUserTicket({
		expirationTime: 999999,
		maxUseCount: 5,
	});
	assert.match(first.id, /^mock-user-ticket-\d+$/);
	assert.notEqual(first.id, USER_TICKET);
	assert.equal(Number(first.expirationTime), 999999);
	assert.equal(first.maxUseCount, 5);

	const second = await client.base.talk.generateUserTicket({
		expirationTime: 12345,
		maxUseCount: 1,
	});
	assert.notEqual(second.id, first.id);
	assert.equal(Number(second.expirationTime), 12345);
	assert.equal(second.maxUseCount, 1);

	// Generated ticket, seed ticket: both resolve (ticket branch,
	// fid 2) to the non-friend with friendDetail.notFriend (fid 3
	// of the fid-4 union).
	for (const ticket of [first.id, second.id, USER_TICKET]) {
		const data = await findRaw(token, 2, ticket);
		const contact = data[0];
		assert.equal(contact[1], NON_FRIEND_MID, ticket);
		assert.equal(contact[3][2], NON_FRIEND_NAME);
		assert.deepEqual(Object.keys(contact[4]), ["3"], "friendDetail notFriend");
	}

	// searchId branch (fid 1) matches userid, via raw and linejs.
	const bySearchId = await findRaw(token, 1, "mock_stranger");
	assert.equal(bySearchId[0][1], NON_FRIEND_MID);
	assert.deepEqual(Object.keys(bySearchId[0][4]), ["3"]);
	const viaLinejs = await client.base.relation.findContactBySearchIdOrTicketV3({
		searchId: "mock_stranger",
	});
	assert.equal(viaLinejs.targetUserMid, NON_FRIEND_MID);
	// An existing friend resolves by userid too.
	const friend = await findRaw(token, 1, FRIENDS[0].userid);
	assert.equal(friend[0][1], FRIENDS[0].mid);
	assert.deepEqual(Object.keys(friend[0][4]), ["1"], "friendDetail user");

	// Unknown ticket / searchId: exception, no success field.
	for (const [fid, value] of [[2, "mock-user-ticket-999"], [1, "no_such_user"]]) {
		const data = await findRaw(token, fid, value);
		assert.equal(data[0], undefined);
		assert.match(data[1][2], /contact not found/);
	}
	await assert.rejects(
		client.base.relation.findContactBySearchIdOrTicketV3({ searchId: "no_such_user" }),
	);

	// Admin state exposes issued tickets for QA.
	const state = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	assert.equal(state.userTickets[USER_TICKET], NON_FRIEND_MID);
	assert.equal(state.userTickets[first.id], NON_FRIEND_MID);
});

test("addFriendByMid transitions state, idempotent, unknown mid throws", async () => {
	const client = await login();

	const friendIds = async () =>
		(await client.base.relation.getUserFriendIds({ request: { blockStatus: "ALL" } }))
			.userFriendMids;
	assert.ok(!(await friendIds()).includes(NON_FRIEND_MID));

	// One round: generate -> resolve by ticket -> add with
	// trackingMetaType 4 (byUserTicket) + ticket hint.
	const ticket = await client.base.talk.generateUserTicket({
		expirationTime: 999999,
		maxUseCount: 999999,
	});
	await client.base.relation.addFriendByMid({
		mid: NON_FRIEND_MID,
		reference: '{"screen":"friendAdd:ticket","spec":"native"}',
		trackingMetaType: 4,
		trackingMetaHint: ticket.id,
	});

	assert.ok((await friendIds()).includes(NON_FRIEND_MID));
	const allIds = await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" });
	assert.ok(allIds.includes(NON_FRIEND_MID));
	const v3 = await client.base.relation.getContactsV3({ mids: [NON_FRIEND_MID] });
	assert.equal(v3.responses[0].targetUserMid, NON_FRIEND_MID);
	assert.ok(v3.responses[0].friendDetail.user, "friendDetail user after add");
	assert.equal(v3.responses[0].friendDetail.notFriend, undefined);
	// Contact status flips to FRIEND.
	const contacts = await client.base.talk.getContacts({ mids: [NON_FRIEND_MID] });
	assert.ok(contacts[0].status === 1 || contacts[0].status === "FRIEND");

	// Re-add is idempotent (still one entry).
	await client.base.relation.addFriendByMid({ mid: NON_FRIEND_MID });
	assert.equal((await friendIds()).filter((m) => m === NON_FRIEND_MID).length, 1);

	// Unknown mid throws.
	await assert.rejects(
		client.base.relation.addFriendByMid({ mid: "u" + "f".repeat(32) }),
	);

	// trackingMeta fid/hint + reference are in the request log.
	const { requests } = await (await fetch(mock.baseUrl + "/__mock__/requests")).json();
	const adds = requests.filter((r) => r.rpc === "addFriendByMid");
	assert.equal(adds[0].userMid, NON_FRIEND_MID);
	assert.equal(adds[0].trackingMetaFid, 4);
	assert.equal(adds[0].trackingMetaHint, ticket.id);
	assert.match(adds[0].reference, /friendAdd:ticket/);
	const finds = requests.filter((r) => r.rpc === "generateUserTicket");
	assert.equal(finds[0].expirationTime, 999999);

	// Reset brings the non-friend back out of friends.
	const client2 = await login();
	const ids2 = (await client2.base.relation.getUserFriendIds({
		request: { blockStatus: "ALL" },
	})).userFriendMids;
	assert.ok(!ids2.includes(NON_FRIEND_MID));
});

test("CONTACT / RICH seed messages in group history", async () => {
	const client = await login();
	const group = await client.base.talk.getPreviousMessagesV2WithRequest({
		request: { messageBoxId: GROUP_MID, messagesCount: 50, withReadCount: true },
		syncReason: "INTERNAL",
	});
	const isType = (m, n, name) => String(m.contentType) === String(n) || m.contentType === name;
	const contacts = group.filter((m) => isType(m, 13, "CONTACT"));
	const rich = group.filter((m) => isType(m, 17, "RICH"));
	assert.equal(contacts.length, 3);
	assert.equal(rich.length, 5);

	// CONTACT: friend / non-friend / vCard forms.
	const byMid = new Map(contacts.map((m) => [m.contentMetadata.mid, m]));
	assert.equal(byMid.get(FRIENDS[1].mid).contentMetadata.displayName, FRIENDS[1].displayName);
	assert.equal(byMid.get(NON_FRIEND_MID).contentMetadata.displayName, NON_FRIEND_NAME);
	const vcard = contacts.find((m) => m.contentMetadata.vCard);
	assert.ok(vcard, "vCard form present");
	assert.equal(vcard.contentMetadata.mid, undefined);
	assert.match(vcard.contentMetadata.vCard, /BEGIN:VCARD/);
	assert.match(vcard.contentMetadata.vCard, /TEL;TYPE=CELL:/);

	// RICH basic: parseable markup, canvas/draw/web listener, and
	// image URLs substituted to this mock (http) and fetchable.
	const basic = rich.find((m) => m.contentMetadata.ALT_TEXT === "モックRICHのお知らせ");
	assert.ok(basic, "basic RICH present");
	const markup = JSON.parse(basic.contentMetadata.MARKUP_JSON);
	assert.equal(markup.canvas.initialScene, "scene1");
	assert.ok(markup.scenes.scene1.draws.length >= 1);
	assert.equal(markup.actions.action1.type, "web");
	assert.equal(markup.scenes.scene1.listeners[0].type, "touch");
	assert.ok(basic.contentMetadata.DOWNLOAD_URL.startsWith(mock.baseUrl + "/mock/rich"));
	const imageUrl = markup.images.image1.imageUrl;
	assert.ok(imageUrl.startsWith(mock.baseUrl + "/mock/rich/"), imageUrl);
	for (const url of [imageUrl, `${basic.contentMetadata.DOWNLOAD_URL}/1040`]) {
		const res = await fetch(url);
		assert.equal(res.status, 200, url);
		assert.match(res.headers.get("content-type"), /image\/png/);
	}

	// Abnormal forms.
	const js = rich.find((m) => m.contentMetadata.ALT_TEXT === "悪意あるRICH（モック）");
	assert.match(JSON.parse(js.contentMetadata.MARKUP_JSON).actions.action1.params.linkUri,
		/^javascript:/);
	const send = rich.find((m) => m.contentMetadata.ALT_TEXT === "送信系アクションRICH（モック）");
	const sendActions = Object.values(JSON.parse(send.contentMetadata.MARKUP_JSON).actions);
	assert.deepEqual(sendActions.map((a) => a.type).sort(), ["postback", "sendMessage"]);
	const broken = rich.find((m) => m.contentMetadata.ALT_TEXT === "壊れたRICH（モック）");
	assert.throws(() => JSON.parse(broken.contentMetadata.MARKUP_JSON));
	const altOnly = rich.find((m) => m.contentMetadata.ALT_TEXT === "ALT_TEXTのみRICH（モック）");
	assert.equal(altOnly.contentMetadata.MARKUP_JSON, undefined);
	assert.equal(altOnly.contentMetadata.DOWNLOAD_URL, undefined);

	// Mid-group placement: last group message and unread unchanged.
	assert.equal(group.at(-1).contentMetadata.ALT_TEXT, "悪意あるFlex（モック）");
	const boxes = await client.base.talk.getMessageBoxes({
		messageBoxListRequest: {
			messageBoxCountLimit: 100,
			lastMessagesPerMessageBoxCount: 1,
			withUnreadCount: true,
		},
		syncReason: "INTERNAL",
	});
	assert.equal(boxes.messageBoxes.find((b) => b.id === GROUP_MID).unreadCount, 1);
});
