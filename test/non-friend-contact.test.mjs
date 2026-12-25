// Non-friend contact seed: an unrelated u... user resolvable only
// through getContact / getContacts / getContactsV2 / getContactsV3
// (profile-popup QA), absent from getAllContactIds /
// getUserFriendIds and from the chat list. Unknown mids stay absent
// from every response (the "取得不可" shape).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { FRIENDS, NON_FRIEND_MID, NON_FRIEND_NAME } from "../src/seed.mjs";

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

const UNKNOWN_MID = "u" + "f".repeat(32);

test("non-friend resolves via getContacts/V2/V3 but not friend lists", async () => {
	const client = await login();
	assert.match(NON_FRIEND_MID, /^u[0-9a-f]{32}$/);
	assert.ok(!FRIENDS.some((f) => f.mid === NON_FRIEND_MID));

	// Friend-list surfaces exclude the non-friend (official account
	// stays in getAllContactIds, out of getUserFriendIds).
	const allIds = await client.base.talk.getAllContactIds({ syncReason: "INTERNAL" });
	assert.equal(allIds.length, FRIENDS.length);
	assert.ok(!allIds.includes(NON_FRIEND_MID));
	const { userFriendMids } = await client.base.relation.getUserFriendIds({
		request: { blockStatus: "ALL" },
	});
	assert.equal(userFriendMids.length, FRIENDS.filter((f) => !f.official).length);
	assert.ok(!userFriendMids.includes(NON_FRIEND_MID));

	// getContacts: friend + non-friend + unknown -> unknown absent.
	const contacts = await client.base.talk.getContacts({
		mids: [FRIENDS[0].mid, NON_FRIEND_MID, UNKNOWN_MID],
	});
	assert.deepEqual(
		contacts.map((c) => c.mid),
		[FRIENDS[0].mid, NON_FRIEND_MID],
	);
	const stranger = contacts.find((c) => c.mid === NON_FRIEND_MID);
	assert.equal(stranger.displayName, NON_FRIEND_NAME);
	assert.equal(stranger.statusMessage, "友だち一覧にはいないモックユーザー");
	// ContactStatus UNSPECIFIED (0), not FRIEND (1); type MID (0).
	assert.ok(stranger.status === 0 || stranger.status === "UNSPECIFIED",
		`status=${stranger.status}`);
	assert.ok(stranger.type === 0 || stranger.type === "MID", `type=${stranger.type}`);

	// getContactsV2: map keyed by mid, unknown absent.
	const v2 = await client.base.talk.getContactsV2({
		mids: [NON_FRIEND_MID, UNKNOWN_MID],
	});
	assert.deepEqual(Object.keys(v2.contacts ?? {}), [NON_FRIEND_MID]);
	assert.equal(v2.contacts[NON_FRIEND_MID].contact.displayName, NON_FRIEND_NAME);

	// getContactsV3 (relation): userType USER (1), unknown absent.
	const v3 = await client.base.relation.getContactsV3({
		mids: [NON_FRIEND_MID, UNKNOWN_MID],
	});
	assert.equal(v3.responses.length, 1);
	assert.equal(v3.responses[0].targetUserMid, NON_FRIEND_MID);
	assert.ok(v3.responses[0].userType === 1 || v3.responses[0].userType === "USER",
		`userType=${v3.responses[0].userType}`);
	assert.equal(v3.responses[0].targetProfileDetail.profileName, NON_FRIEND_NAME);

	// getContact (singular) resolves too; unknown rejects.
	const single = await client.base.talk.getContact({ mid: NON_FRIEND_MID });
	assert.equal(single.displayName, NON_FRIEND_NAME);
	await assert.rejects(client.base.talk.getContact({ mid: UNKNOWN_MID }));

	// No 1:1 chat seed for the non-friend.
	const { memberChatMids } = await client.base.talk.getAllChatMids({
		syncReason: "INTERNAL",
	});
	assert.ok(!memberChatMids.includes(NON_FRIEND_MID));

	// Admin state exposes the seed for QA.
	const state = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	assert.deepEqual(state.contacts.map((c) => c.mid), [NON_FRIEND_MID]);
	assert.ok(!state.friends.some((f) => f.mid === NON_FRIEND_MID));
	assert.ok(!state.chats.some((c) => c.chatMid === NON_FRIEND_MID));
});
