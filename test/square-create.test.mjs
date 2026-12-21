// createSquare (/SQ1) mock RPC: CreateSquareRequest
// { reqSeq, square { name, desc, searchable, joinMethod,
// categoryId, ... }, creator { displayName } } ->
// CreateSquareResponse { square, creator, authority, status,
// featureSet, noteStatus, squareChat, squareChatStatus,
// squareChatMember, squareChatFeatureSet }. The created Square /
// ADMIN creator / SQUARE_DEFAULT chat materialize into the seed
// state (joined lists, getSquare(Chat), invitation ticket,
// fetchMyEvents NOTIFIED_CREATE_* events), like joinSquare.
// linejs client + raw thrift against the mock only; no real
// server/account.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";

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

/** Drain the fetchMyEvents bootstrap; returns the syncToken cursor. */
async function drainSquareEvents(sq) {
	let page = await sq.fetchMyEvents({ limit: 100 });
	while (page.continuationToken) {
		page = await sq.fetchMyEvents({ limit: 100, syncToken: page.continuationToken });
	}
	return page.syncToken;
}

test("createSquare materializes Square/creator/default chat + events", async () => {
	const client = await login();
	const sq = client.base.square;
	const cursor = await drainSquareEvents(sq);

	const res = await sq.createSquare({
		squareName: "作成スクエア（モック）",
		displayName: "作成者 自分",
		profileImageObsHash: "mock-created-cover",
		description: "createSquare の説明",
		searchable: false,
		squareJoinMethodType: "NONE",
	});

	// Square: request fields kept, mock mid/ticket issued.
	assert.match(res.square.mid, /^s[0-9a-f]{32}$/);
	assert.equal(res.square.name, "作成スクエア（モック）");
	assert.equal(res.square.desc, "createSquare の説明");
	assert.equal(res.square.searchable, false);
	assert.equal(res.square.type, "OPEN");
	assert.equal(res.square.categoryId, 1);
	assert.equal(res.square.profileImageObsHash, "mock-created-cover");
	assert.equal(res.square.joinMethod.type, "NONE");
	assert.match(
		res.square.invitationURL,
		/^https:\/\/line\.me\/ti\/g2\/mock-square-ticket-created-\d+$/,
	);
	assert.ok(Number(res.square.createdAt) > 0);

	// Creator: ADMIN + JOINED member of the new Square.
	assert.match(res.creator.squareMemberMid, /^p[0-9a-f]{32}$/);
	assert.equal(res.creator.squareMid, res.square.mid);
	assert.equal(res.creator.displayName, "作成者 自分");
	assert.equal(res.creator.role, "ADMIN");
	assert.equal(res.creator.membershipState, "JOINED");

	// Authority / status / featureSet / noteStatus.
	assert.equal(res.authority.squareMid, res.square.mid);
	assert.equal(res.status.memberCount, 1);
	assert.equal(res.status.joinRequestCount, 0);
	assert.equal(res.status.openChatCount, 1);
	assert.equal(res.featureSet.squareMid, res.square.mid);
	assert.equal(res.noteStatus.noteCount, 0);

	// Default chat: SQUARE_DEFAULT, named after the Square, creator
	// is its only (JOINED) member, no last message yet.
	assert.match(res.squareChat.squareChatMid, /^m[0-9a-f]{32}$/);
	assert.equal(res.squareChat.squareMid, res.square.mid);
	assert.equal(res.squareChat.type, "SQUARE_DEFAULT");
	assert.equal(res.squareChat.name, "作成スクエア（モック）");
	assert.equal(res.squareChat.invitationUrl, res.square.invitationURL);
	assert.equal(res.squareChatStatus.otherStatus.memberCount, 1);
	assert.equal(res.squareChatStatus.otherStatus.unreadMessageCount, 0);
	assert.equal(res.squareChatStatus.lastMessage, undefined);
	assert.equal(res.squareChatMember.squareMemberMid, res.creator.squareMemberMid);
	assert.equal(res.squareChatMember.squareChatMid, res.squareChat.squareChatMid);
	assert.equal(res.squareChatMember.membershipState, "JOINED");
	assert.equal(res.squareChatFeatureSet.squareChatMid, res.squareChat.squareChatMid);

	// fetchMyEvents after the pre-create cursor: exactly the two
	// NOTIFIED_CREATE_* events, carrying the new Square/chat.
	const mine = await sq.fetchMyEvents({ syncToken: cursor, limit: 100 });
	assert.deepEqual(
		mine.events.map((ev) => ev.type),
		["NOTIFIED_CREATE_SQUARE_MEMBER", "NOTIFIED_CREATE_SQUARE_CHAT_MEMBER"],
	);
	const createdMember = mine.events[0].payload.notifiedCreateSquareMember;
	assert.equal(createdMember.square.mid, res.square.mid);
	assert.equal(createdMember.squareMember.squareMemberMid, res.creator.squareMemberMid);
	const createdChat = mine.events[1].payload.notifiedCreateSquareChatMember;
	assert.equal(createdChat.chat.squareChatMid, res.squareChat.squareChatMid);
	assert.equal(createdChat.chatMember.squareMemberMid, res.creator.squareMemberMid);

	// List / detail RPCs see the created Square and chat.
	const joined = await sq.getJoinedSquares({ limit: 100 });
	const listed = joined.squares.find((s) => s.mid === res.square.mid);
	assert.ok(listed, "created Square in getJoinedSquares");
	assert.equal(listed.name, "作成スクエア（モック）");
	assert.equal(joined.members[res.square.mid].role, "ADMIN");
	const joinedChats = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.ok(
		joinedChats.chats.some((c) => c.squareChatMid === res.squareChat.squareChatMid),
		"created chat in getJoinedSquareChats",
	);
	const detail = await sq.getSquare({ squareMid: res.square.mid });
	assert.equal(detail.square.name, "作成スクエア（モック）");
	assert.equal(detail.myMembership.squareMemberMid, res.creator.squareMemberMid);
	const chatDetail = await sq.getSquareChat({
		squareChatMid: res.squareChat.squareChatMid,
	});
	assert.equal(chatDetail.squareChat.name, "作成スクエア（モック）");
	const chatMembers = await sq.getSquareChatMembers({
		squareChatMid: res.squareChat.squareChatMid,
	});
	assert.deepEqual(
		chatMembers.squareChatMembers.map((m) => m.squareMemberMid),
		[res.creator.squareMemberMid],
	);

	// The invitation ticket resolves back to the created Square.
	const ticket = res.square.invitationURL.split("/").at(-1);
	const found = await sq.findSquareByInvitationTicketV2({
		request: { invitationTicket: ticket },
	});
	assert.equal(found.square.mid, res.square.mid);
	assert.equal(found.chat.squareChatMid, res.squareChat.squareChatMid);
	assert.equal(found.myMembership.role, "ADMIN");

	// The created chat is usable: send + history.
	const sent = await sq.sendMessage({
		squareChatMid: res.squareChat.squareChatMid,
		text: "作成直後の送信",
	});
	assert.equal(sent.createdSquareMessage.message.text, "作成直後の送信");
	assert.equal(sent.createdSquareMessage.message.from, res.creator.squareMemberMid);

	// Bootstrap replay (no syncToken) also reconstructs it.
	let page = await sq.fetchMyEvents({ limit: 100 });
	const boot = [...page.events];
	while (page.continuationToken) {
		page = await sq.fetchMyEvents({ limit: 100, syncToken: page.continuationToken });
		boot.push(...page.events);
	}
	assert.ok(
		boot.some(
			(ev) =>
				ev.type === "NOTIFIED_CREATE_SQUARE_MEMBER"
				&& ev.payload.notifiedCreateSquareMember.square.mid === res.square.mid,
		),
		"created Square in fetchMyEvents bootstrap",
	);
	assert.ok(
		boot.some(
			(ev) =>
				ev.type === "NOTIFIED_CREATE_SQUARE_CHAT_MEMBER"
				&& ev.payload.notifiedCreateSquareChatMember.chat.squareChatMid
					=== res.squareChat.squareChatMid,
		),
		"created chat in fetchMyEvents bootstrap",
	);

	// Admin state exposes the materialized rows for QA.
	const state = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	assert.ok(state.squares.some((s) => s.mid === res.square.mid));
	assert.ok(state.squareChats.some((c) => c.squareChatMid === res.squareChat.squareChatMid));
	assert.ok(
		state.squareMembers.some((m) => m.squareMemberMid === res.creator.squareMemberMid),
	);
	const { requests } = await (await fetch(mock.baseUrl + "/__mock__/requests")).json();
	assert.ok(requests.some((r) => r.rpc === "createSquare" && r.path === "/SQ1"));
});

test("createSquare joinMethod APPROVAL/CODE + raw fields (categoryId etc.)", async () => {
	const client = await login();
	const sq = client.base.square;

	// Raw thrift: fields the linejs wrapper cannot send
	// (categoryId != 1, approval question, welcomeMessage,
	// adultOnly, svcTags, creator selfIntroduction).
	const raw = await fetch(mock.baseUrl + "/SQ1", {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift; protocol=TCOMPACT",
			"x-line-access": client.base.authToken,
		},
		body: writeMessage(
			[[12, 1, [
				[8, 1, 1], // reqSeq
				[12, 2, [ // square
					[11, 2, "承認制作成スクエア"],
					[11, 3, "ようこそ（モック）"],
					[11, 5, "承認制の説明"],
					[2, 6, true],
					[8, 7, 1], // type OPEN
					[8, 8, 7], // categoryId
					[12, 14, [ // joinMethod APPROVAL + question
						[8, 1, 1],
						[12, 2, [[12, 1, [[11, 1, "参加理由は？（モック）"]]]]],
					]],
					[8, 15, 2], // adultOnly ON
					[15, 16, [11, ["mock-tag"]]],
				]],
				[12, 3, [ // creator
					[11, 3, "承認制 作成者"],
					[11, 13, "自己紹介（モック）"],
				]],
			]]],
			"createSquare",
			4,
		),
	});
	assert.equal(raw.status, 200);
	const parsed = readMessage(Buffer.from(await raw.arrayBuffer()));
	const created = parsed.data[0];
	assert.ok(created, "CreateSquareResponse present");
	assert.equal(created[1][2], "承認制作成スクエア"); // square.name
	assert.equal(created[1][8], 7); // square.categoryId
	assert.equal(created[2][3], "承認制 作成者"); // creator.displayName
	assert.equal(created[2][8], 1); // creator.role ADMIN
	assert.equal(created[10][1], created[7][1]); // featureSet -> chat mid

	const detail = await sq.getSquare({ squareMid: created[1][1] });
	assert.equal(detail.square.categoryId, 7);
	assert.equal(detail.square.welcomeMessage, "ようこそ（モック）");
	assert.equal(detail.square.joinMethod.type, "APPROVAL");
	assert.equal(
		detail.square.joinMethod.value.approvalValue.message,
		"参加理由は？（モック）",
	);
	assert.equal(detail.square.adultOnly, "ON");
	assert.deepEqual(detail.square.svcTags, ["mock-tag"]);
	assert.equal(detail.myMembership.selfIntroduction, "自己紹介（モック）");

	// CODE via the wrapper (type only, no code): the mock generates
	// a join code, visible to the ADMIN creator, and checkJoinCode
	// accepts it.
	const codeRes = await sq.createSquare({
		squareName: "コード制作成スクエア",
		displayName: "コード制 作成者",
		squareJoinMethodType: "CODE",
	});
	assert.equal(codeRes.square.joinMethod.type, "CODE");
	const joinCode = codeRes.square.joinMethod.value?.codeValue?.code;
	assert.match(joinCode, /^mock-join-code-created-\d+$/);
	const checked = await sq.checkJoinCode({
		request: { squareMid: codeRes.square.mid, joinCode },
	});
	assert.match(checked.joinToken, /^mock-join-token-/);

	// Distinct creates get distinct mids/tickets.
	assert.notEqual(codeRes.square.mid, created[1][1]);
	assert.notEqual(codeRes.squareChat.squareChatMid, created[7][1]);
	assert.notEqual(codeRes.square.invitationURL, detail.square.invitationURL);
});

test("createSquare validation: empty name / bad joinMethod create nothing", async () => {
	const client = await login();
	const sq = client.base.square;
	const before = await (await fetch(mock.baseUrl + "/__mock__/state")).json();

	await assert.rejects(
		sq.createSquare({ squareName: "", displayName: "作成者 自分" }),
		/ILLEGAL_ARGUMENT|square name required/,
	);
	await assert.rejects(
		sq.createSquare({ squareName: "   ", displayName: "作成者 自分" }),
		/ILLEGAL_ARGUMENT|square name required/,
	);

	// Raw: unknown joinMethod type.
	const raw = await fetch(mock.baseUrl + "/SQ1", {
		method: "POST",
		headers: {
			"content-type": "application/x-thrift; protocol=TCOMPACT",
			"x-line-access": client.base.authToken,
		},
		body: writeMessage(
			[[12, 1, [
				[8, 1, 1],
				[12, 2, [[11, 2, "不正スクエア"], [12, 14, [[8, 1, 99]]]]],
				[12, 3, [[11, 3, "作成者 自分"]]],
			]]],
			"createSquare",
			4,
		),
	});
	const parsed = readMessage(Buffer.from(await raw.arrayBuffer()));
	assert.equal(parsed.data[0], undefined, "no success result");
	assert.equal(parsed.data[1][1], 400); // SquareException ILLEGAL_ARGUMENT
	assert.match(parsed.data[1][3], /invalid joinMethod/);

	const after = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	assert.equal(after.squares.length, before.squares.length);
	assert.equal(after.squareChats.length, before.squareChats.length);
	assert.equal(after.squareMembers.length, before.squareMembers.length);
});
