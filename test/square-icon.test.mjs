// Square obs icon hashes on the wire: Square.profileImageObsHash,
// SquareChat.chatImageObsHash, SquareMember.profileImageObsHash
// (field 4), plus the single-object getSquare / getSquareChat /
// getSquareMember fetches clients use to backfill icons the
// fetchMyEvents reconstruction missed. GetSquareRequest.mid and
// GetSquareMemberRequest.squareMemberMid are field 2.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { SQUARE_CHAT_MID, SQUARE_MID } from "../src/seed.mjs";

const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

test("square/chat/member icon hashes and single fetches", async () => {
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "IOSIPAD",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
	const sq = client.base.square;

	const square = await sq.getSquare({ squareMid: SQUARE_MID });
	assert.equal(square.square.mid, SQUARE_MID);
	assert.equal(square.square.profileImageObsHash, "mock-square-icon-1");
	assert.equal(square.squareStatus.memberCount, 4);

	const chat = await sq.getSquareChat({ squareChatMid: SQUARE_CHAT_MID });
	assert.equal(chat.squareChat.chatImageObsHash, "mock-square-chat-icon-1");

	const members = await sq.getSquareChatMembers({ squareChatMid: SQUARE_CHAT_MID });
	assert.deepEqual(
		members.squareChatMembers.map((m) => m.profileImageObsHash),
		[
			"mock-square-member-icon-300",
			"mock-square-member-icon-301",
			"mock-square-member-icon-302",
			"", // hash-less member: initial-letter fallback
		],
	);

	const member = await sq.getSquareMember({
		squareMemberMid: members.squareChatMembers[1].squareMemberMid,
	});
	assert.equal(member.squareMember.profileImageObsHash, "mock-square-member-icon-301");
});

test("getSquareMembers returns known members by mid, omits unknown mids", async () => {
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	const client = await loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "IOSIPAD",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl),
			legy: { encrypted: false },
		},
	);
	const sq = client.base.square;

	const members = await sq.getSquareChatMembers({ squareChatMid: SQUARE_CHAT_MID });
	const hanaMid = members.squareChatMembers[1].squareMemberMid;
	const unknownMid = "p" + "f".repeat(32);

	const res = await sq.getSquareMembers({ request: { mids: [hanaMid, unknownMid] } });
	assert.deepEqual(Object.keys(res.members), [hanaMid]);
	assert.equal(res.members[hanaMid].squareMemberMid, hanaMid);
	assert.equal(res.members[hanaMid].displayName, "佐藤 花");
	assert.equal(res.members[hanaMid].profileImageObsHash, "mock-square-member-icon-301");
	assert.equal(res.members[unknownMid], undefined);
});
