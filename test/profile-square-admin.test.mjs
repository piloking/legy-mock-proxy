// Profile / group invite-leave / Square admin mock RPCs
// (PROFILE-SQUARE-ADMIN.md §1-§9): updateProfileAttributes + OBS
// talk/p, group invite/cancel/accept/reject/kick/leave/ticket,
// Square updateSquareMember(s) / searchSquareMembers / approve /
// reject / leave / invite / join / ticket / emid, OBS g2/member,
// getConfigurations left-members scheme. linejs client against the
// mock only; no real server/account.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import {
	APPROVAL_JOIN_QUESTION,
	APPROVAL_SQUARE_CHAT_MID,
	APPROVAL_SQUARE_MID,
	APPROVAL_SQUARE_TICKET,
	CODE_SQUARE_CHAT_MID,
	CODE_SQUARE_JOIN_CODE,
	CODE_SQUARE_MID,
	CODE_SQUARE_TICKET,
	FRIENDS,
	GROUP_INVITATION_TICKET,
	GROUP_MID,
	INVITABLE_FRIEND_MID,
	INVITED_GROUP_MID,
	JOINABLE_SQUARE_CHAT_MID,
	JOINABLE_SQUARE_MID,
	JOINABLE_SQUARE_TICKET,
	SELF_MID,
	SELF_SQUARE_MEMBER_MID,
	SQUARE2_MID,
	SQUARE_BANNED_MEMBER_MID,
	SQUARE_CHAT2_MID,
	SQUARE_CHAT_MID,
	SQUARE_CO_ADMIN_MEMBER_MID,
	SQUARE_INVITATION_TICKET,
	SQUARE_MID,
	SQUARE_PENDING2_MEMBER_MID,
	SQUARE_PENDING_MEMBER_MID,
} from "../src/seed.mjs";

const { loginWithQR } = await import("../../linejs/packages/linejs/client/mod.ts");

let mock;
before(async () => {
	mock = await createLegyMock().listen(0);
});
after(async () => {
	await mock.close();
});

// OBS requires an encrypted access token in x-line-access; rewrite
// it for /r/* like test/obs.test.mjs does.
const obsToken = { current: null };
const obsFetch = async (input, init) => {
	const request = new Request(input, init);
	const path = new URL(request.url).pathname.replace(/\/{2,}/g, "/");
	if (obsToken.current && (path.startsWith("/r/") || path.startsWith("/obs/"))) {
		request.headers.set("x-line-access", obsToken.current);
	}
	return fetch(request);
};

async function login() {
	obsToken.current = null;
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	return loginWithQR(
		{ onReceiveQRUrl: () => {}, onPincodeRequest: () => {} },
		{
			device: "IOSIPAD",
			endpoint: "legy-mock-proxy.local",
			fetch: createMockFetch(mock.baseUrl, { fetch: obsFetch }),
			legy: { encrypted: false },
		},
	);
}

async function loginWithObsToken() {
	const client = await login();
	const raw = await client.base.talk.acquireEncryptedAccessToken({
		featureType: "OBS_GENERAL",
	});
	obsToken.current = raw.slice(raw.indexOf("\x1e") + 1);
	return client;
}

/** Drain the fetchMyEvents bootstrap; returns the syncToken cursor. */
async function drainSquareEvents(sq) {
	let page = await sq.fetchMyEvents({ limit: 100 });
	while (page.continuationToken) {
		page = await sq.fetchMyEvents({ limit: 100, syncToken: page.continuationToken });
	}
	return page.syncToken;
}

const groupExtra = async (talk, chatMid) =>
	(await talk.getChats({ chatMids: [chatMid], withMembers: true, withInvitees: true }))
		.chats[0].extra.groupExtra;

test("updateProfileAttributes partial update + OBS talk/p icon + PICTURE delete", async () => {
	const client = await loginWithObsToken();
	const talk = client.base.talk;

	const before1 = await talk.getProfile();
	assert.equal(before1.displayName, "モック 自分");
	assert.equal(before1.picturePath, "/mock/profile/self.jpg");
	assert.equal(before1.allowSearchByUserid, true);

	// ProfileAttribute: DISPLAY_NAME=2, STATUS_MESSAGE=16 (+meta),
	// ALLOW_SEARCH_BY_USERID=32 (bool string). Only sent attrs change.
	await talk.updateProfileAttributes({
		reqSeq: 1,
		request: {
			profileAttributes: {
				2: { value: "改名 自分" },
				16: { value: "新ステータス", meta: { deco: "1" } },
				32: { value: "false" },
			},
		},
	});
	const after1 = await talk.getProfile();
	assert.equal(after1.displayName, "改名 自分");
	assert.equal(after1.statusMessage, "新ステータス");
	assert.deepEqual(after1.statusMessageContentMetadata, { deco: "1" });
	assert.equal(after1.allowSearchByUserid, false);
	assert.equal(after1.picturePath, "/mock/profile/self.jpg");

	// Icon: OBS POST /r/talk/p/<mid> is the commit; getProfile
	// picturePath becomes /<hash>.
	const bytes = "profile-image-bytes";
	const up = await client.base.obs.uploadObjectForService({
		data: new Blob([bytes], { type: "image/jpeg" }),
		oType: "image",
		obsPath: `talk/p/${SELF_MID}`,
		filename: "profile_1.jpg",
	});
	assert.equal(up.objId, SELF_MID);
	const hash = createHash("sha256").update(bytes).digest("hex");
	assert.equal(up.objHash, hash);
	assert.equal((await talk.getProfile()).picturePath, `/${hash}`);

	// PICTURE=8 with no value deletes the icon.
	await talk.updateProfileAttributes({
		reqSeq: 2,
		request: { profileAttributes: { 8: {} } },
	});
	assert.equal((await talk.getProfile()).picturePath, undefined);

	// getConfigurations carries the left-members LIFF scheme.
	const config = await talk.getConfigurations({ revision: 0, syncReason: "INTERNAL" });
	assert.equal(
		config.configMap["function.square.left_square_members_webview.scheme"],
		"https://liff.line.me/mock-left-members",
	);
});

test("group invite/cancel/accept/reject/kick/leave + ticket flow", async () => {
	const client = await login();
	const talk = client.base.talk;

	// Seed: main group joined with a ticket, invited group only in
	// invitedChatMids; getChats groupExtra carries ticket/invitees.
	const all = await talk.getAllChatMids({ request: {}, syncReason: "INTERNAL" });
	assert.ok(all.memberChatMids.includes(GROUP_MID));
	assert.ok(!all.memberChatMids.includes(INVITED_GROUP_MID));
	assert.deepEqual(all.invitedChatMids, [INVITED_GROUP_MID]);
	const extra = await groupExtra(talk, GROUP_MID);
	assert.equal(extra.invitationTicket, GROUP_INVITATION_TICKET);
	assert.equal(extra.creator, SELF_MID);
	assert.equal(extra.preventedJoinByTicket, false);
	assert.deepEqual(Object.keys(extra.inviteeMids), []);
	assert.deepEqual(
		Object.keys(extra.memberMids).sort(),
		[SELF_MID, FRIENDS[0].mid, FRIENDS[1].mid, FRIENDS[2].mid].sort(),
	);
	const invitedExtra = await groupExtra(talk, INVITED_GROUP_MID);
	assert.deepEqual(Object.keys(invitedExtra.inviteeMids), [SELF_MID]);

	// findChatByTicket preview + reissue invalidates the old ticket.
	const found = await talk.findChatByTicket({
		request: { ticketId: GROUP_INVITATION_TICKET },
	});
	assert.equal(found.chat.chatMid, GROUP_MID);
	const reissued = await talk.reissueChatTicket({
		request: { reqSeq: 1, groupMid: GROUP_MID },
	});
	assert.notEqual(reissued.ticketId, GROUP_INVITATION_TICKET);
	await assert.rejects(
		talk.findChatByTicket({ request: { ticketId: GROUP_INVITATION_TICKET } }),
		/NOT_FOUND/,
	);
	assert.equal(
		(await talk.findChatByTicket({ request: { ticketId: reissued.ticketId } }))
			.chat.chatMid,
		GROUP_MID,
	);
	assert.equal(
		(await groupExtra(talk, GROUP_MID)).invitationTicket,
		reissued.ticketId,
	);

	// inviteIntoChat -> inviteeMids; cancelChatInvitation removes.
	await talk.inviteIntoChat({
		chatMid: GROUP_MID,
		targetUserMids: [INVITABLE_FRIEND_MID],
	});
	assert.deepEqual(
		Object.keys((await groupExtra(talk, GROUP_MID)).inviteeMids),
		[INVITABLE_FRIEND_MID],
	);
	await talk.cancelChatInvitation({
		request: { reqSeq: 2, chatMid: GROUP_MID, targetUserMids: [INVITABLE_FRIEND_MID] },
	});
	assert.deepEqual(Object.keys((await groupExtra(talk, GROUP_MID)).inviteeMids), []);

	// acceptChatInvitation joins the invited group.
	await talk.acceptChatInvitation({
		request: { reqSeq: 3, chatMid: INVITED_GROUP_MID },
	});
	const all2 = await talk.getAllChatMids({ request: {}, syncReason: "INTERNAL" });
	assert.ok(all2.memberChatMids.includes(INVITED_GROUP_MID));
	assert.deepEqual(all2.invitedChatMids, []);
	// Second accept is NOT_AN_INVITEE.
	await assert.rejects(
		talk.acceptChatInvitation({ request: { reqSeq: 4, chatMid: INVITED_GROUP_MID } }),
		/NOT_AN_INVITEE/,
	);

	// deleteOtherFromChat kicks a member; deleteSelfFromChat leaves.
	await talk.deleteOtherFromChat({
		request: { reqSeq: 5, chatMid: GROUP_MID, targetUserMids: [FRIENDS[2].mid] },
	});
	assert.ok(
		!Object.keys((await groupExtra(talk, GROUP_MID)).memberMids)
			.includes(FRIENDS[2].mid),
	);
	await talk.deleteSelfFromChat({
		request: { reqSeq: 6, chatMid: INVITED_GROUP_MID },
	});
	const all3 = await talk.getAllChatMids({ request: {}, syncReason: "INTERNAL" });
	assert.ok(!all3.memberChatMids.includes(INVITED_GROUP_MID));

	// rejectChatInvitation drops the invitation (fresh seed).
	const client2 = await login();
	await client2.base.talk.rejectChatInvitation({
		request: { reqSeq: 1, chatMid: INVITED_GROUP_MID },
	});
	const all4 = await client2.base.talk.getAllChatMids({
		request: {},
		syncReason: "INTERNAL",
	});
	assert.deepEqual(all4.invitedChatMids, []);
	assert.ok(!all4.memberChatMids.includes(INVITED_GROUP_MID));

	// acceptChatInvitationByTicket joins via the group ticket;
	// a wrong ticket is PREVENTED_JOIN_BY_TICKET.
	const client3 = await login();
	await assert.rejects(
		client3.base.talk.acceptChatInvitationByTicket({
			request: { reqSeq: 1, chatMid: INVITED_GROUP_MID, ticketId: "bogus" },
		}),
		/PREVENTED_JOIN_BY_TICKET/,
	);
	await client3.base.talk.acceptChatInvitationByTicket({
		request: {
			reqSeq: 2,
			chatMid: INVITED_GROUP_MID,
			ticketId: "mock-group-ticket-invited",
		},
	});
	const all5 = await client3.base.talk.getAllChatMids({
		request: {},
		syncReason: "INTERNAL",
	});
	assert.ok(all5.memberChatMids.includes(INVITED_GROUP_MID));
});

test("searchSquareMembers state/role filters, paging, approve/reject", async () => {
	const client = await login();
	const sq = client.base.square;
	const search = (searchOption, extra = {}) =>
		sq.searchSquareMembers({
			request: { squareMid: SQUARE_MID, searchOption, limit: 200, ...extra },
		});

	// Seed admin states do not inflate the joined memberCount.
	const square = await sq.getSquare({ squareMid: SQUARE_MID });
	assert.equal(square.squareStatus.memberCount, 4);
	assert.equal(square.squareStatus.joinRequestCount, 2);
	assert.equal(square.square.invitationURL, `https://line.me/ti/g2/${SQUARE_INVITATION_TICKET}`);
	assert.equal(square.square.ableToUseInvitationTicket, true);

	const pending = await search({ membershipState: "JOIN_REQUESTED" });
	assert.equal(pending.totalCount, 2);
	assert.deepEqual(
		pending.members.map((m) => m.squareMemberMid),
		[SQUARE_PENDING_MEMBER_MID, SQUARE_PENDING2_MEMBER_MID],
	);
	assert.equal(pending.members[0].joinMessage, "参加希望です（モック）");

	const banned = await search({ membershipState: "BANNED" });
	assert.equal(banned.totalCount, 1);
	assert.equal(banned.members[0].squareMemberMid, SQUARE_BANNED_MEMBER_MID);

	const coAdmins = await search({
		membershipState: "JOINED",
		memberRoles: ["CO_ADMIN"],
	});
	assert.equal(coAdmins.totalCount, 1);
	assert.equal(coAdmins.members[0].squareMemberMid, SQUARE_CO_ADMIN_MEMBER_MID);
	assert.equal(coAdmins.members[0].role, "CO_ADMIN");

	// continuationToken paging over JOINED (4 members, limit 2).
	const page1 = await search({ membershipState: "JOINED" }, { limit: 2 });
	assert.equal(page1.totalCount, 4);
	assert.equal(page1.members.length, 2);
	assert.ok(page1.continuationToken);
	const page2 = await search(
		{ membershipState: "JOINED" },
		{ limit: 2, continuationToken: page1.continuationToken },
	);
	assert.equal(page2.members.length, 2);
	assert.equal(page2.continuationToken, undefined);
	assert.deepEqual(
		[...page1.members, ...page2.members].map((m) => m.squareMemberMid),
		[
			SELF_SQUARE_MEMBER_MID,
			SQUARE_CO_ADMIN_MEMBER_MID,
			"p" + (302).toString(16).padStart(32, "0"),
			"p" + (303).toString(16).padStart(32, "0"),
		],
	);

	// Approve one (JOINED + default chat), reject the other.
	const approved = await sq.approveSquareMembers({
		request: { squareMid: SQUARE_MID, requestedMemberMids: [SQUARE_PENDING_MEMBER_MID] },
	});
	assert.equal(approved.approvedMembers[0].membershipState, "JOINED");
	assert.equal(approved.status.memberCount, 5);
	assert.equal(approved.status.joinRequestCount, 1);
	const chatMembers = await sq.getSquareChatMembers({ squareChatMid: SQUARE_CHAT_MID });
	assert.ok(
		chatMembers.squareChatMembers.some(
			(m) => m.squareMemberMid === SQUARE_PENDING_MEMBER_MID,
		),
	);
	const rejected = await sq.rejectSquareMembers({
		request: { squareMid: SQUARE_MID, requestedMemberMids: [SQUARE_PENDING2_MEMBER_MID] },
	});
	assert.equal(rejected.rejectedMembers[0].membershipState, "REJECTED");
	assert.equal(rejected.status.joinRequestCount, 0);
	assert.equal((await search({ membershipState: "JOIN_REQUESTED" })).totalCount, 0);
});

test("updateSquareMember(s): display name, role grant/demote, ban/unban + events", async () => {
	const client = await login();
	const sq = client.base.square;
	const cursor = await drainSquareEvents(sq);
	const memberOf = async (mid) =>
		(await sq.getSquareMember({ squareMemberMid: mid })).squareMember;

	// DISPLAY_NAME on self (full copy + updatedAttrs, official form).
	const self = await memberOf(SELF_SQUARE_MEMBER_MID);
	const renamed = await sq.updateSquareMember({
		request: {
			updatedAttrs: ["DISPLAY_NAME"],
			updatedPreferenceAttrs: [],
			squareMember: { ...self, displayName: "スクエア改名" },
		},
	});
	assert.deepEqual(renamed.updatedAttrs, [1]);
	assert.equal(renamed.squareMember.displayName, "スクエア改名");
	assert.equal(Number(renamed.squareMember.revision), Number(self.revision) + 1);

	// ROLE grant via plural minimal object (empty name/hash must not
	// clobber stored fields: only updatedAttrs apply).
	const kenMid = "p" + (302).toString(16).padStart(32, "0");
	const granted = await sq.updateSquareMembers({
		request: {
			updatedAttrs: ["ROLE"],
			members: [{
				squareMemberMid: kenMid,
				squareMid: SQUARE_MID,
				displayName: "",
				profileImageObsHash: "",
				membershipState: "JOINED",
				role: "CO_ADMIN",
				revision: 1,
				joinMessage: "",
			}],
		},
	});
	assert.equal(granted.editor.squareMemberMid, SELF_SQUARE_MEMBER_MID);
	assert.equal(granted.members[kenMid].role, "CO_ADMIN");
	assert.equal(granted.members[kenMid].displayName, "鈴木 健");
	assert.equal(
		granted.members[kenMid].profileImageObsHash,
		"mock-square-member-icon-302",
	);

	// ROLE demote via singular full copy.
	const hana = await memberOf(SQUARE_CO_ADMIN_MEMBER_MID);
	const demoted = await sq.updateSquareMember({
		request: {
			updatedAttrs: [6],
			updatedPreferenceAttrs: [],
			squareMember: { ...hana, role: "MEMBER" },
		},
	});
	assert.equal(demoted.squareMember.role, "MEMBER");

	// MEMBERSHIP_STATE ban a joined member (drops from chats), then
	// unban the seed BANNED member back to KICK_OUT.
	const aoiMid = "p" + (303).toString(16).padStart(32, "0");
	const aoi = await memberOf(aoiMid);
	const ban = await sq.updateSquareMember({
		request: {
			updatedAttrs: ["MEMBERSHIP_STATE"],
			updatedPreferenceAttrs: [],
			squareMember: { ...aoi, membershipState: "BANNED" },
		},
	});
	assert.equal(ban.squareMember.membershipState, "BANNED");
	const chatMembers = await sq.getSquareChatMembers({ squareChatMid: SQUARE_CHAT_MID });
	assert.ok(!chatMembers.squareChatMembers.some((m) => m.squareMemberMid === aoiMid));
	const bannedSeed = await memberOf(SQUARE_BANNED_MEMBER_MID);
	const unban = await sq.updateSquareMember({
		request: {
			updatedAttrs: [5],
			updatedPreferenceAttrs: [],
			squareMember: { ...bannedSeed, membershipState: "KICK_OUT" },
		},
	});
	assert.equal(unban.squareMember.membershipState, "KICK_OUT");

	// Each update pushed NOTIFIED_UPDATE_SQUARE_MEMBER (11).
	const mine = await sq.fetchMyEvents({ syncToken: cursor, limit: 100 });
	const updates = mine.events.filter((ev) => ev.type === "NOTIFIED_UPDATE_SQUARE_MEMBER");
	assert.equal(updates.length, 5);
	assert.equal(
		updates[0].payload.notifiedUpdateSquareMember.squareMember.displayName,
		"スクエア改名",
	);
	assert.equal(
		updates.at(-1).payload.notifiedUpdateSquareMember.squareMember.membershipState,
		"KICK_OUT",
	);
});

test("square invite/join/ticket/emid/authority + leave chat/square", async () => {
	const client = await login();
	const sq = client.base.square;

	// Joinable seed Square is absent from joined lists.
	const joined = await sq.getJoinedSquares({ limit: 100 });
	assert.deepEqual(
		joined.squares.map((s) => s.mid).sort(),
		[SQUARE_MID, SQUARE2_MID].sort(),
	);

	// getInvitationTicketUrl resolves Square and SquareChat mids.
	for (const mid of [SQUARE_MID, SQUARE_CHAT_MID]) {
		const res = await sq.getInvitationTicketUrl({ request: { mid } });
		assert.equal(res.invitationURL, `https://line.me/ti/g2/${SQUARE_INVITATION_TICKET}`);
	}

	// Age-verification requirement: exception reason text only.
	await assert.rejects(
		client.base.talk.findChatByTicket({ request: { ticketId: "mock-group-ticket-age" } }),
		/年齢確認が完了していないため、このグループに参加できません/,
	);
	await assert.rejects(
		sq.findSquareByInvitationTicket({ request: { invitationTicket: "mock-square-ticket-age" } }),
		/年齢確認が完了していないため、このオープンチャットに参加できません/,
	);

	// findSquareByInvitationTicket (non-V2, the g2 resolver) preview.
	const foundV1 = await sq.findSquareByInvitationTicket({
		request: { invitationTicket: JOINABLE_SQUARE_TICKET },
	});
	assert.equal(foundV1.square.mid, JOINABLE_SQUARE_MID);
	assert.equal(foundV1.chat.squareChatMid, JOINABLE_SQUARE_CHAT_MID);

	// findSquareByInvitationTicketV2 preview, then joinSquare.
	const found = await sq.findSquareByInvitationTicketV2({
		request: { invitationTicket: JOINABLE_SQUARE_TICKET },
	});
	assert.equal(found.square.mid, JOINABLE_SQUARE_MID);
	assert.equal(found.chat.squareChatMid, JOINABLE_SQUARE_CHAT_MID);
	assert.equal(found.myMembership, undefined);
	assert.equal(found.chatStatus.memberCount, 2);
	await assert.rejects(
		sq.findSquareByInvitationTicketV2({ request: { invitationTicket: "bogus" } }),
		/NOT_FOUND/,
	);
	const joinedRes = await sq.joinSquare({
		squareMid: JOINABLE_SQUARE_MID,
		displayName: "参加 自分",
	});
	assert.equal(joinedRes.square.mid, JOINABLE_SQUARE_MID);
	assert.equal(joinedRes.squareMember.displayName, "参加 自分");
	assert.equal(joinedRes.squareMember.membershipState, "JOINED");
	assert.match(joinedRes.squareMember.squareMemberMid, /^p[0-9a-f]{32}$/);
	assert.equal(joinedRes.squareChat.squareChatMid, JOINABLE_SQUARE_CHAT_MID);
	const joined2 = await sq.getJoinedSquares({ limit: 100 });
	assert.ok(joined2.squares.some((s) => s.mid === JOINABLE_SQUARE_MID));
	const joinedChats = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.ok(
		joinedChats.chats.some((c) => c.squareChatMid === JOINABLE_SQUARE_CHAT_MID),
	);

	// inviteToSquare: invited friend becomes JOIN_REQUESTED, then
	// approve completes them into the Square.
	await sq.inviteToSquare({
		request: {
			squareMid: SQUARE_MID,
			invitees: [INVITABLE_FRIEND_MID],
			squareChatMid: SQUARE_CHAT_MID,
		},
	});
	const pending = await sq.searchSquareMembers({
		request: {
			squareMid: SQUARE_MID,
			searchOption: { membershipState: "JOIN_REQUESTED", displayName: "田中" },
			limit: 200,
		},
	});
	assert.equal(pending.totalCount, 1);
	assert.equal(pending.members[0].displayName, "田中 翔");
	const approved = await sq.approveSquareMembers({
		request: {
			squareMid: SQUARE_MID,
			requestedMemberMids: [pending.members[0].squareMemberMid],
		},
	});
	assert.equal(approved.approvedMembers[0].membershipState, "JOINED");

	// Authority + emid (distinct per Square).
	const authority = await sq.getSquareAuthority({ request: { squareMid: SQUARE_MID } });
	assert.equal(authority.authority.squareMid, SQUARE_MID);
	assert.ok(authority.authority.grantRole);
	assert.ok(authority.authority.removeSquareMember);
	const emid1 = await sq.getSquareEmid({ request: { squareMid: SQUARE_MID } });
	const emid2 = await sq.getSquareEmid({ request: { squareMid: SQUARE2_MID } });
	assert.match(emid1.squareEmid, /^mock-square-emid-/);
	assert.notEqual(emid1.squareEmid, emid2.squareEmid);

	// leaveSquareChat drops only that chat; leaveSquare drops the
	// whole Square from joined lists.
	await sq.leaveSquareChat({
		request: {
			squareChatMid: SQUARE_CHAT2_MID,
			sayGoodbye: true,
			squareChatMemberRevision: 1,
		},
	});
	const chatsAfter = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.ok(!chatsAfter.chats.some((c) => c.squareChatMid === SQUARE_CHAT2_MID));
	assert.ok(chatsAfter.chats.some((c) => c.squareChatMid === SQUARE_CHAT_MID));
	await sq.leaveSquare({ request: { squareMid: SQUARE2_MID } });
	const joined3 = await sq.getJoinedSquares({ limit: 100 });
	assert.ok(!joined3.squares.some((s) => s.mid === SQUARE2_MID));
	const chatsAfter2 = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.ok(chatsAfter2.chats.every((c) => c.squareMid !== SQUARE2_MID));
});

test("OBS g2/member upload reflects into square member icon", async () => {
	const client = await loginWithObsToken();
	const sq = client.base.square;
	const bytes = "square-member-image";
	const up = await client.base.obs.uploadObjectForService({
		data: new Blob([bytes], { type: "image/jpeg" }),
		oType: "image",
		obsPath: `g2/member/${SELF_SQUARE_MEMBER_MID}`,
		filename: "member.jpg",
	});
	assert.equal(up.objId, SELF_SQUARE_MEMBER_MID);
	const hash = createHash("sha256").update(bytes).digest("hex");
	assert.equal(up.objHash, hash);
	const member = await sq.getSquareMember({ squareMemberMid: SELF_SQUARE_MEMBER_MID });
	assert.equal(member.squareMember.profileImageObsHash, hash);
});

test("joinMethod NONE/APPROVAL/CODE: ticket preview, approval answer, join code", async () => {
	const client = await login();
	const sq = client.base.square;
	const find = (ticket) =>
		sq.findSquareByInvitationTicketV2({ request: { invitationTicket: ticket } });

	// NONE (existing joinable seed): type only, no value payload.
	const none = await find(JOINABLE_SQUARE_TICKET);
	assert.equal(none.square.joinMethod.type, "NONE");
	assert.equal(none.square.joinMethod.value?.approvalValue, undefined);
	assert.equal(none.square.joinMethod.value?.codeValue, undefined);

	// APPROVAL: preview carries the admin question; joinSquare's
	// approvalValue.message (the answer) lands in joinMessage and
	// the member stays JOIN_REQUESTED (not joined, no chat member).
	const approval = await find(APPROVAL_SQUARE_TICKET);
	assert.equal(approval.square.mid, APPROVAL_SQUARE_MID);
	assert.equal(approval.chat.squareChatMid, APPROVAL_SQUARE_CHAT_MID);
	assert.equal(approval.myMembership, undefined);
	assert.equal(approval.square.joinMethod.type, "APPROVAL");
	assert.equal(
		approval.square.joinMethod.value.approvalValue.message,
		APPROVAL_JOIN_QUESTION,
	);
	const requested = await sq.joinSquare({
		squareMid: APPROVAL_SQUARE_MID,
		displayName: "申請 自分",
		joinMessage: "参加理由の回答（モック）",
	});
	assert.equal(requested.squareMember.membershipState, "JOIN_REQUESTED");
	assert.equal(requested.squareMember.joinMessage, "参加理由の回答（モック）");
	assert.equal(requested.squareChatMember, undefined);
	const approvalAfter = await find(APPROVAL_SQUARE_TICKET);
	assert.equal(approvalAfter.myMembership.membershipState, "JOIN_REQUESTED");
	assert.equal(
		approvalAfter.myMembership.joinMessage,
		"参加理由の回答（モック）",
	);
	const joined = await sq.getJoinedSquares({ limit: 100 });
	assert.ok(!joined.squares.some((s) => s.mid === APPROVAL_SQUARE_MID));

	// CODE: preview shows type CODE but not the code itself.
	const code = await find(CODE_SQUARE_TICKET);
	assert.equal(code.square.mid, CODE_SQUARE_MID);
	assert.equal(code.chat.squareChatMid, CODE_SQUARE_CHAT_MID);
	assert.equal(code.myMembership, undefined);
	assert.equal(code.square.joinMethod.type, "CODE");
	assert.equal(code.square.joinMethod.value?.codeValue?.code, undefined);

	// checkJoinCode: wrong code / non-CODE square / unknown square.
	await assert.rejects(
		sq.checkJoinCode({
			request: { squareMid: CODE_SQUARE_MID, joinCode: "wrong-code" },
		}),
		/FORBIDDEN|invalid join code/,
	);
	await assert.rejects(
		sq.checkJoinCode({
			request: { squareMid: JOINABLE_SQUARE_MID, joinCode: CODE_SQUARE_JOIN_CODE },
		}),
		/FORBIDDEN|invalid join code/,
	);
	await assert.rejects(
		sq.checkJoinCode({
			request: { squareMid: "s" + "f".repeat(32), joinCode: CODE_SQUARE_JOIN_CODE },
		}),
		/NOT_FOUND/,
	);

	// joinSquare without / with a wrong code is rejected and
	// creates no member.
	await assert.rejects(
		sq.joinSquare({ squareMid: CODE_SQUARE_MID, displayName: "コード 自分" }),
		/FORBIDDEN|invalid join code/,
	);
	await assert.rejects(
		sq.joinSquare({
			squareMid: CODE_SQUARE_MID,
			displayName: "コード 自分",
			passCode: "wrong-code",
		}),
		/FORBIDDEN|invalid join code/,
	);
	assert.equal((await find(CODE_SQUARE_TICKET)).myMembership, undefined);

	// Correct code -> joinToken -> codeValue.code joins.
	const checked = await sq.checkJoinCode({
		request: { squareMid: CODE_SQUARE_MID, joinCode: CODE_SQUARE_JOIN_CODE },
	});
	assert.match(checked.joinToken, /^mock-join-token-/);
	const codeJoined = await sq.joinSquare({
		squareMid: CODE_SQUARE_MID,
		displayName: "コード 自分",
		passCode: checked.joinToken,
	});
	assert.equal(codeJoined.squareMember.membershipState, "JOINED");
	assert.equal(codeJoined.squareChat.squareChatMid, CODE_SQUARE_CHAT_MID);
	assert.ok(codeJoined.squareChatMember);

	// The token is single-use: after leaving, replaying it fails,
	// while the join code itself still joins directly.
	await sq.leaveSquare({ request: { squareMid: CODE_SQUARE_MID } });
	await assert.rejects(
		sq.joinSquare({
			squareMid: CODE_SQUARE_MID,
			displayName: "コード 自分",
			passCode: checked.joinToken,
		}),
		/FORBIDDEN|invalid join code/,
	);
	const directJoined = await sq.joinSquare({
		squareMid: CODE_SQUARE_MID,
		displayName: "コード 自分",
		passCode: CODE_SQUARE_JOIN_CODE,
	});
	assert.equal(directJoined.squareMember.membershipState, "JOINED");
});
