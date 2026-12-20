// Square mock (/SQ1) + note mock (/CH4 channel token, REST JSON) tests.
// Self-contained: linejs client against the mock only, plus one pass
// through the MITM proxy (all-mock preset). No real server/account.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { LegyProxy } from "../src/proxy.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";
import {
	FRIENDS,
	GROUP_MID,
	SQUARE_CHAT_MID,
	SQUARE2_MID,
	SQUARE_MID,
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

const eventMessage = (ev) =>
	ev.payload?.receiveMessage?.squareMessage?.message ??
	ev.payload?.sendMessage?.squareMessage?.message ??
	ev.payload?.mutateMessage?.squareMessage?.message;

test("Square RPC: joined/members/history/send/read/react/unsend/fetchMyEvents", async () => {
	const client = await login();
	const sq = client.base.square;

	const joined = await sq.getJoinedSquares({ limit: 100 });
	assert.equal(joined.squares.length, 2);
	assert.equal(joined.squares[0].mid, SQUARE_MID);
	assert.match(joined.squares[0].mid, /^s[0-9a-f]{32}$/);
	assert.equal(joined.squares[0].name, "モック開発スクエア");
	assert.equal(joined.statuses[SQUARE_MID].memberCount, 4);
	const selfMember = joined.members[SQUARE_MID];
	assert.match(selfMember.squareMemberMid, /^p[0-9a-f]{32}$/);
	assert.equal(selfMember.displayName, "モック 自分");
	assert.equal(joined.noteStatuses[SQUARE_MID].noteCount, 2);

	const chats = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.equal(chats.chats.length, 3);
	const main = chats.chats.find((c) => c.squareChatMid === SQUARE_CHAT_MID);
	assert.match(main.squareChatMid, /^m[0-9a-f]{32}$/);
	assert.equal(main.name, "メイン雑談");
	assert.equal(chats.statuses[SQUARE_CHAT_MID].otherStatus.unreadMessageCount, 1);
	assert.equal(
		chats.statuses[SQUARE_CHAT_MID].lastMessage.message.text,
		"未読のスクエアメッセージです",
	);
	assert.equal(
		chats.chatMembers[SQUARE_CHAT_MID].squareMemberMid,
		selfMember.squareMemberMid,
	);

	const members = await sq.getSquareChatMembers({ squareChatMid: SQUARE_CHAT_MID });
	assert.deepEqual(
		members.squareChatMembers.map((m) => m.displayName),
		["モック 自分", "佐藤 花", "鈴木 健", "高橋 葵"],
	);

	// オープンチャット history, real-server form (measured 2026-12-21):
	// BACKWARD without a syncToken anchor returns 0 events + syncToken.
	const backwardNoToken = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 50,
		direction: "BACKWARD",
	});
	assert.equal(backwardNoToken.events.length, 0);
	assert.ok(backwardNoToken.syncToken);
	// Initial page: direction omitted, no syncToken -> latest 50 ascending
	// + syncToken + continuationToken.
	const hist = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 50,
	});
	// 120 history + 6 seed messages (incl. OBS image); limit 50 returns the latest page.
	assert.equal(hist.events.length, 50);
	assert.ok(hist.syncToken);
	assert.ok(hist.continuationToken);
	{
		const ids = hist.events.map((ev) => BigInt(eventMessage(ev).id));
		assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : 1)));
	}
	const histTexts = hist.events.map((ev) => eventMessage(ev).text);
	assert.equal(histTexts[histTexts.length - 1], "未読のスクエアメッセージです");
	assert.equal(histTexts[histTexts.length - 2], undefined); // OBS image seed
	assert.match(histTexts[histTexts.length - 3], /スクエアメンション確認/);
	const ownSeed = hist.events.find(
		(ev) => eventMessage(ev).text === "既読とリアクションの確認用メッセージ",
	);
	assert.equal(ownSeed.type, "SEND_MESSAGE");
	assert.equal(eventMessage(ownSeed).from, selfMember.squareMemberMid);
	assert.equal(eventMessage(ownSeed).readCount, 2);
	assert.equal(eventMessage(ownSeed).reactions.length, 1);
	// Walk to the very beginning: initial page, then BACKWARD anchored on
	// the oldest fetched event's syncToken (descending pages). 126 total;
	// the last page is short and carries no continuationToken.
	{
		const seen = new Set();
		let page = hist;
		let pages = 0;
		for (;;) {
			for (const ev of page.events) {
				const id = String(eventMessage(ev).id);
				assert.ok(!seen.has(id), `duplicate ${id}`);
				seen.add(id);
			}
			pages++;
			assert.ok(pages < 10);
			if (page.events.length < 50) {
				assert.equal(page.continuationToken, undefined);
				break;
			}
			// Oldest event: first of the ascending initial page, last of a
			// descending BACKWARD page.
			const oldest = pages === 1 ? page.events[0] : page.events.at(-1);
			page = await sq.fetchSquareChatEvents({
				squareChatMid: SQUARE_CHAT_MID,
				limit: 50,
				direction: "BACKWARD",
				syncToken: oldest.syncToken,
			});
			const ids = page.events.map((ev) => BigInt(eventMessage(ev).id));
			assert.deepEqual(ids, [...ids].sort((a, b) => (a > b ? -1 : 1)));
		}
		assert.equal(seen.size, 126);
		// One more BACKWARD from the oldest message: empty page.
		const tail = await sq.fetchSquareChatEvents({
			squareChatMid: SQUARE_CHAT_MID,
			limit: 50,
			direction: "BACKWARD",
			syncToken: page.events.at(-1).syncToken,
		});
		assert.equal(tail.events.length, 0);
	}
	const page1 = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 2,
	});
	assert.equal(page1.events.length, 2);
	const page2 = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 2,
		direction: "BACKWARD",
		syncToken: page1.events[0].syncToken,
	});
	// Older page, descending.
	assert.deepEqual(
		page2.events.map((ev) => eventMessage(ev).text),
		["@モック 自分 スクエアメンション確認", "既読とリアクションの確認用メッセージ"],
	);

	// fetchMyEvents bootstrap: token-less call replays create events so
	// joined Squares/SquareChats can be reconstructed without
	// getJoinedSquareChats.
	// Drain the bootstrap replay (seed history makes it multi-page).
	let baseline = await sq.fetchMyEvents({ limit: 100 });
	const baselineEvents = [...baseline.events];
	while (baseline.continuationToken) {
		baseline = await sq.fetchMyEvents({
			limit: 100,
			syncToken: baseline.continuationToken,
		});
		baselineEvents.push(...baseline.events);
	}
	baseline = { ...baseline, events: baselineEvents };
	const createdSquares = baseline.events
		.map((ev) => ev.payload?.notifiedCreateSquareMember?.square)
		.filter(Boolean);
	assert.deepEqual(createdSquares.map((s) => s.mid).sort(), [SQUARE_MID, SQUARE2_MID].sort());
	const createdChats = baseline.events
		.map((ev) => ev.payload?.notifiedCreateSquareChatMember)
		.filter(Boolean);
	assert.equal(createdChats.length, 3);
	const mainCreated = createdChats.find((p) => p.chat.squareChatMid === SQUARE_CHAT_MID);
	assert.equal(mainCreated.chat.name, "メイン雑談");
	assert.equal(mainCreated.chatStatus.otherStatus.unreadMessageCount, 1);
	assert.equal(mainCreated.chatMember.squareMemberMid, selfMember.squareMemberMid);
	assert.match(baseline.syncToken, /^mock-sq-sync-\d+$/);

	const sent = await sq.sendMessage({ squareChatMid: SQUARE_CHAT_MID, text: "スクエア送信テスト" });
	const sentMsg = sent.createdSquareMessage.message;
	assert.equal(sentMsg.text, "スクエア送信テスト");
	assert.equal(sentMsg.from, selfMember.squareMemberMid);
	assert.equal(sentMsg.to, SQUARE_CHAT_MID);

	const lastSeedId = eventMessage(hist.events.at(-1)).id;
	await sq.markAsRead({ request: { squareChatMid: SQUARE_CHAT_MID, messageId: lastSeedId } });
	const chats2 = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.equal(chats2.statuses[SQUARE_CHAT_MID].otherStatus.unreadMessageCount, 0);
	assert.equal(
		chats2.statuses[SQUARE_CHAT_MID].otherStatus.markedAsReadMessageId,
		lastSeedId,
	);

	const react = await sq.reactToMessage({
		request: {
			reqSeq: 1,
			squareChatMid: SQUARE_CHAT_MID,
			messageId: sentMsg.id,
			reactionType: "LOVE",
		},
	});
	assert.equal(react.reaction.type, "LOVE");
	assert.equal(react.status.totalCount, 1);
	const hist2 = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 50,
	});
	const reacted = hist2.events.map(eventMessage).find((m) => String(m.id) === String(sentMsg.id));
	assert.equal(reacted.reactions.length, 1);
	assert.equal(reacted.reactions[0].fromUserMid, selfMember.squareMemberMid);

	const mine = await sq.fetchMyEvents({ syncToken: baseline.syncToken, limit: 100 });
	assert.deepEqual(
		mine.events.map((ev) => ev.type),
		["SEND_MESSAGE", "NOTIFIED_MARK_AS_READ", "MUTATE_MESSAGE"],
	);
	assert.equal(eventMessage(mine.events[0]).text, "スクエア送信テスト");
	assert.equal(mine.events[1].payload.notifiedMarkAsRead.messageId, lastSeedId);

	// Admin injection arrives as RECEIVE_MESSAGE.
	const inject = await fetch(mock.baseUrl + "/__mock__/inject-square-message", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ to: SQUARE_CHAT_MID, text: "注入スクエアメッセージ" }),
	});
	assert.equal(inject.status, 200);
	const mine2 = await sq.fetchMyEvents({ syncToken: mine.syncToken, limit: 100 });
	assert.equal(mine2.events.length, 1);
	assert.equal(mine2.events[0].type, "RECEIVE_MESSAGE");
	assert.equal(eventMessage(mine2.events[0]).text, "注入スクエアメッセージ");
	const chats3 = await sq.getJoinedSquareChats({ request: { limit: 100 } });
	assert.equal(chats3.statuses[SQUARE_CHAT_MID].otherStatus.unreadMessageCount, 1);

	// Admin read injection arrives as NOTIFIED_MARK_AS_READ from another
	// member and bumps the covered messages' readCount.
	const readInject = await fetch(mock.baseUrl + "/__mock__/inject-square-read", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ to: SQUARE_CHAT_MID, messageId: sentMsg.id }),
	});
	assert.equal(readInject.status, 200);
	const readBody = await readInject.json();
	assert.notEqual(readBody.sMemberMid, selfMember.squareMemberMid);
	assert.equal(readBody.messageId, sentMsg.id);
	const mineRead = await sq.fetchMyEvents({ syncToken: mine2.syncToken, limit: 100 });
	assert.equal(mineRead.events.length, 1);
	assert.equal(mineRead.events[0].type, "NOTIFIED_MARK_AS_READ");
	assert.equal(mineRead.events[0].payload.notifiedMarkAsRead.sMemberMid, readBody.sMemberMid);
	assert.equal(mineRead.events[0].payload.notifiedMarkAsRead.messageId, sentMsg.id);
	const histRead = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 50,
	});
	assert.equal(eventMessage(histRead.events.find((ev) => eventMessage(ev)?.id === sentMsg.id)).readCount, 1);
	// Same reader again: event still fires, readCount does not double-count.
	await fetch(mock.baseUrl + "/__mock__/inject-square-read", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ to: SQUARE_CHAT_MID, messageId: sentMsg.id, from: readBody.sMemberMid }),
	});
	const histRead2 = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 50,
	});
	assert.equal(eventMessage(histRead2.events.find((ev) => eventMessage(ev)?.id === sentMsg.id)).readCount, 1);
	const drained = await sq.fetchMyEvents({ syncToken: mineRead.syncToken, limit: 100 });
	assert.deepEqual(drained.events.map((ev) => ev.type), ["NOTIFIED_MARK_AS_READ"]);

	// Unsend removes it from history and emits destroy.
	const unsent = await sq.unsendMessage({
		squareChatMid: SQUARE_CHAT_MID,
		messageId: sentMsg.id,
	});
	assert.equal(unsent.unsentMessage.state, "UNSENT");
	const mine3 = await sq.fetchMyEvents({ syncToken: drained.syncToken, limit: 100 });
	assert.deepEqual(mine3.events.map((ev) => ev.type), ["NOTIFIED_DESTROY_MESSAGE"]);
	assert.equal(mine3.events[0].payload.notifiedDestroyMessage.messageId, sentMsg.id);
	const hist3 = await sq.fetchSquareChatEvents({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 50,
	});
	assert.ok(!hist3.events.map(eventMessage).some((m) => m.id === sentMsg.id));
});

test("Square pagination, unknown chat, unauthenticated", async () => {
	const client = await login();
	const sq = client.base.square;

	const page1 = await sq.getJoinedSquares({ limit: 1 });
	assert.equal(page1.squares.length, 1);
	assert.ok(page1.continuationToken);
	const page2 = await sq.getJoinedSquares({
		limit: 1,
		continuationToken: page1.continuationToken,
	});
	assert.equal(page2.squares.length, 1);
	assert.notEqual(page2.squares[0].mid, page1.squares[0].mid);
	assert.equal(page2.continuationToken, undefined);

	const members1 = await sq.getSquareChatMembers({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 2,
	});
	assert.equal(members1.squareChatMembers.length, 2);
	const members2 = await sq.getSquareChatMembers({
		squareChatMid: SQUARE_CHAT_MID,
		limit: 2,
		continuationToken: members1.continuationToken,
	});
	assert.equal(members2.squareChatMembers.length, 2);

	await assert.rejects(
		sq.getSquareChatMembers({ squareChatMid: "m" + "f".repeat(32) }),
		/NOT_FOUND/,
	);
	await assert.rejects(
		sq.fetchMyEvents({ syncToken: "bogus", limit: 10 }),
		/ILLEGAL_ARGUMENT/,
	);

	// No auth token -> SquareException 401 on the wire.
	const res = await fetch(mock.baseUrl + "/SQ1", {
		method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT" },
		body: writeMessage([[12, 1, [[8, 3, 100]]]], "getJoinedSquares", 4),
	});
	const parsed = readMessage(Buffer.from(await res.arrayBuffer()));
	assert.equal(parsed.data[1][1], 401);
});

async function noteFetch(path, { token, method = "GET", body } = {}) {
	const res = await fetch(mock.baseUrl + path, {
		method,
		headers: {
			...(token ? { "X-Line-ChannelToken": token } : {}),
			...(body ? { "content-type": "application/json" } : {}),
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	return { status: res.status, json: await res.json() };
}

test("note REST: channel token, group vyline CRUD, square flat CRUD", async () => {
	const client = await login();
	// Field 1 token and field 5 channelAccessToken are distinct;
	// group note uses the HOME channel 1341209850.
	const note = await client.base.channel.issueChannelToken({ channelId: "1341209850" });
	assert.equal(note.token, "mock-channel-token-1341209850");
	assert.equal(note.channelAccessToken, "mock-channel-access-token-1341209850");
	assert.notEqual(note.token, note.channelAccessToken);
	const approved = await client.base.channel.approveChannelAndIssueChannelToken({
		channelId: "1341209850",
	});
	assert.equal(approved.token, note.token);
	assert.equal(approved.channelAccessToken, note.channelAccessToken);
	const square = await client.base.channel.issueChannelToken({ channelId: "1657618623" });
	assert.equal(square.token, "mock-channel-token-1657618623");
	assert.equal(square.channelAccessToken, "mock-channel-access-token-1657618623");
	const noteToken = note.channelAccessToken;
	const squareToken = square.channelAccessToken;

	// Group seed list (vyline form, newest first).
	const group = await noteFetch(
		`/ext/note/nt/api/v57/post/list.json?homeId=${GROUP_MID}&sourceType=GROUPHOME&likeLimit=10&commentLimit=10&showVideoPostsOnly=false&postLimit=20`,
		{ token: noteToken },
	);
	assert.equal(group.status, 200);
	assert.equal(group.json.code, 0);
	assert.equal(group.json.message, "success");
	assert.equal(group.json.result.homeInfo.homeId, GROUP_MID);
	assert.equal(group.json.result.posts.length, 2);
	const seed0 = group.json.result.posts[0].post;
	assert.equal(seed0.contents.text, "議事メモ（モック）\n\n決まったこと: note mock は REST JSON。");
	assert.equal(seed0.postInfo.homeId, GROUP_MID);
	assert.equal(seed0.postInfo.likeCount, 1);
	assert.equal(seed0.postInfo.likedByMe, false);
	assert.equal(seed0.postInfo.commentCount, 1);
	const seed1 = group.json.result.posts[1].post;
	assert.equal(seed1.postInfo.likeCount, 2);
	assert.equal(seed1.postInfo.likedByMe, true);
	assert.equal(seed1.postInfo.commentCount, 1);
	assert.deepEqual(seed1.contents.textMeta, []);
	assert.deepEqual(seed1.contents.media, []);

	// Empty home: homeInfo only, posts omitted (measured shape).
	const empty = await noteFetch(
		`/ext/note/nt/api/v57/post/list.json?homeId=${FRIENDS[0].mid}&sourceType=GROUPHOME`,
		{ token: noteToken },
	);
	assert.equal(empty.status, 200);
	assert.equal(empty.json.result.homeInfo.homeId, FRIENDS[0].mid);
	assert.equal(empty.json.result.posts, undefined);

	// Square seed list keeps the flat DTO form.
	const squareList = await noteFetch(
		`/sn/api/v57/post/list.json?chatMid=${SQUARE_CHAT_MID}`,
		{ token: squareToken },
	);
	assert.equal(squareList.json.result.posts.length, 2);
	assert.match(squareList.json.result.posts[1].authorMid, /^p[0-9a-f]{32}$/);

	// Group create -> get -> update -> comment -> like/cancel -> delete.
	const created = await noteFetch(
		`/ext/note/nt/api/v57/post/create.json?homeId=${GROUP_MID}&sourceType=GROUPHOME&ruid=mock-ruid-1`,
		{
			token: noteToken,
			method: "POST",
			body: {
				postInfo: {
					readPermission: { homeID: GROUP_MID, type: "ALL", gids: [] },
				},
				contents: { text: "新規ノート\n\n本文です\n2行目" },
				sourceType: "GROUPHOME",
				relatedContents: {},
			},
		},
	);
	assert.equal(created.status, 200);
	const post = created.json.result.post;
	assert.ok(post.postInfo.postId);
	assert.equal(post.postInfo.homeId, GROUP_MID);
	assert.equal(post.contents.text, "新規ノート\n\n本文です\n2行目");
	assert.equal(post.postInfo.likeCount, 0);
	assert.equal(post.postInfo.likedByMe, false);
	const postId = post.postInfo.postId;

	// Single-line text round-trips with an empty body.
	const single = await noteFetch(
		`/ext/note/nt/api/v57/post/create.json?homeId=${GROUP_MID}&sourceType=GROUPHOME&ruid=mock-ruid-2`,
		{
			token: noteToken,
			method: "POST",
			body: {
				postInfo: { readPermission: { homeID: GROUP_MID, type: "ALL", gids: [] } },
				contents: { text: "一行だけ" },
				sourceType: "GROUPHOME",
				relatedContents: {},
			},
		},
	);
	assert.equal(single.json.result.post.contents.text, "一行だけ");
	await noteFetch(
		`/ext/note/nt/api/v57/post/delete.json?homeId=${GROUP_MID}&postId=${single.json.result.post.postInfo.postId}`,
		{ token: noteToken, method: "POST" },
	);

	const got = await noteFetch(
		`/ext/note/nt/api/v57/post/get.json?homeId=${GROUP_MID}&postId=${postId}`,
		{ token: noteToken },
	);
	assert.equal(got.json.result.post.contents.text, "新規ノート\n\n本文です\n2行目");

	const updated = await noteFetch(
		`/ext/note/nt/api/v57/post/update.json?homeId=${GROUP_MID}`,
		{
			token: noteToken,
			method: "POST",
			body: {
				postInfo: {
					postId,
					editableContents: ["ALL"],
					readPermission: { homeID: GROUP_MID },
				},
				contents: { text: "更新後タイトル\n\n更新後本文" },
			},
		},
	);
	assert.equal(updated.json.result.post.contents.text, "更新後タイトル\n\n更新後本文");
	assert.ok(updated.json.result.post.postInfo.updatedTime >= post.postInfo.updatedTime);

	const commented = await noteFetch(
		`/ext/note/nt/api/v57/comment/create.json?sourceType=GROUPHOME_END&homeId=${GROUP_MID}`,
		{
			token: noteToken,
			method: "POST",
			body: { commentText: "コメントしました", contentId: postId, contentsList: [] },
		},
	);
	assert.equal(commented.json.result.comment.commentText, "コメントしました");
	assert.equal(commented.json.result.comment.contentId, postId);
	assert.ok(commented.json.result.comment.commentId);
	const comments = await noteFetch(
		`/ext/note/nt/api/v57/comment/getList.json?contentId=${postId}&homeId=${GROUP_MID}&sourceType=GROUPHOME_END`,
		{ token: noteToken },
	);
	assert.equal(comments.json.result.comments.length, 1);
	assert.equal(comments.json.result.comments[0].commentText, "コメントしました");

	const liked = await noteFetch(`/ext/note/nt/api/v57/like/create.json?homeId=${GROUP_MID}`, {
		token: noteToken,
		method: "POST",
		body: { sourceType: "GROUPHOME_END", likeType: "1003", contentId: postId },
	});
	assert.equal(liked.json.result.post.postInfo.likeCount, 1);
	assert.equal(liked.json.result.post.postInfo.likedByMe, true);
	const likedAgain = await noteFetch(`/ext/note/nt/api/v57/like/create.json?homeId=${GROUP_MID}`, {
		token: noteToken,
		method: "POST",
		body: { sourceType: "GROUPHOME_END", likeType: "1003", contentId: postId },
	});
	assert.equal(likedAgain.json.result.post.postInfo.likeCount, 1, "like is idempotent");
	const unliked = await noteFetch(
		`/ext/note/nt/api/v57/like/cancel.json?homeId=${GROUP_MID}&sourceType=GROUPHOME_END&contentId=${postId}`,
		{ token: noteToken, method: "POST" },
	);
	assert.equal(unliked.json.result.post.postInfo.likeCount, 0);
	assert.equal(unliked.json.result.post.postInfo.likedByMe, false);
	const unlikedAgain = await noteFetch(
		`/ext/note/nt/api/v57/like/cancel.json?homeId=${GROUP_MID}&sourceType=GROUPHOME_END&contentId=${postId}`,
		{ token: noteToken, method: "POST" },
	);
	assert.equal(unlikedAgain.status, 200, "like cancel is idempotent");

	// Square note create/comment/like keep the flat form; the author
	// is the square member.
	const sqCreated = await noteFetch("/sn/api/v57/post/create.json", {
		token: squareToken,
		method: "POST",
		body: { chatMid: SQUARE_CHAT_MID, title: "スクエア新規", body: "本文" },
	});
	assert.match(sqCreated.json.result.post.authorMid, /^p[0-9a-f]{32}$/);
	const sqPostId = sqCreated.json.result.post.postId;
	const sqCommented = await noteFetch("/sn/api/v57/comment/create.json", {
		token: squareToken,
		method: "POST",
		body: { postId: sqPostId, text: "スクエアコメント" },
	});
	assert.equal(sqCommented.json.result.comment.text, "スクエアコメント");
	assert.equal(sqCommented.json.result.post.commentCount, 1);
	const sqLiked = await noteFetch("/sn/api/v57/like/create.json", {
		token: squareToken,
		method: "POST",
		body: { postId: sqPostId },
	});
	assert.equal(sqLiked.json.result.post.likeCount, 1);
	assert.equal(sqLiked.json.result.post.likedByMe, true);

	const deleted = await noteFetch(
		`/ext/note/nt/api/v57/post/delete.json?homeId=${GROUP_MID}&postId=${postId}`,
		{ token: noteToken, method: "POST" },
	);
	assert.equal(deleted.status, 200);
	assert.equal(deleted.json.result.deleted, true);
	const gone = await noteFetch(
		`/ext/note/nt/api/v57/post/get.json?homeId=${GROUP_MID}&postId=${postId}`,
		{ token: noteToken },
	);
	assert.equal(gone.status, 404);
	assert.notEqual(gone.json.code, 0);
});

test("note REST: old form rejected, auth required, error pages unchanged", async () => {
	await login();
	const groupList = `/ext/note/nt/api/v57/post/list.json?homeId=${GROUP_MID}&sourceType=GROUPHOME`;
	const squareList = `/sn/api/v57/post/list.json?chatMid=${SQUARE_CHAT_MID}`;
	for (const path of [groupList, squareList]) {
		const noToken = await noteFetch(path);
		assert.equal(noToken.status, 401, path);
		assert.equal(noToken.json.code, 401, path);
		const badToken = await noteFetch(path, { token: "not-a-mock-token" });
		assert.equal(badToken.status, 401, path);
	}
	// Old group form: field-1 token, old NOTE channel, chatMid query.
	for (const token of [
		"mock-channel-token-1341209850",
		"mock-channel-token-1655599932",
		"mock-channel-access-token-1655599932",
		"mock-channel-access-token-1657618623",
	]) {
		const res = await noteFetch(groupList, { token });
		assert.equal(res.status, 401, token);
	}
	const chatMidForm = await noteFetch(
		`/ext/note/nt/api/v57/post/list.json?chatMid=${GROUP_MID}`,
		{ token: "mock-channel-access-token-1341209850" },
	);
	assert.equal(chatMidForm.status, 400, "homeId required");
	// Square side also requires the channelAccessToken, not field 1.
	const squareOldToken = await noteFetch(squareList, {
		token: "mock-channel-token-1657618623",
	});
	assert.equal(squareOldToken.status, 401);
	// Unknown homeId / postId: error envelope with non-zero code.
	const unknownHome = await noteFetch(
		"/ext/note/nt/api/v57/post/list.json?homeId=c00000000000000000000000000000fff&sourceType=GROUPHOME",
		{ token: "mock-channel-access-token-1341209850" },
	);
	assert.equal(unknownHome.status, 404);
	assert.notEqual(unknownHome.json.code, 0);
	assert.equal(unknownHome.json.result, null);
	const unknownPost = await noteFetch(
		`/ext/note/nt/api/v57/post/get.json?homeId=${GROUP_MID}&postId=nope`,
		{ token: "mock-channel-access-token-1341209850" },
	);
	assert.equal(unknownPost.status, 404);
	assert.notEqual(unknownPost.json.code, 0);
	// Bare paths keep the measured error pages.
	for (const path of ["/sn", "/ext/note/nt"]) {
		const res = await fetch(mock.baseUrl + path);
		assert.equal(res.status, 400, path);
		assert.match(await res.text(), /400 Bad Request/);
	}
	const unknown = await noteFetch("/sn/api/v57/post/get.json?postId=nope", {
		token: "mock-channel-access-token-1657618623",
	});
	assert.equal(unknown.status, 404);
});

// Minimal CONNECT-MITM HTTPS client (same shape as proxy.test.mjs).
function httpsViaProxy({ connectPort, ca, path, method = "GET", headers = {}, body }) {
	const host = "legy-jp.line-apps.com";
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("httpsViaProxy timeout")), 10000);
		const done = (fn) => (v) => {
			clearTimeout(timer);
			fn(v);
		};
		resolve = done(resolve);
		reject = done(reject);
		const socket = net.connect(connectPort, "127.0.0.1", () => {
			socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}:443\r\n\r\n`);
		});
		let buf = Buffer.alloc(0);
		const onData = (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			const idx = buf.indexOf("\r\n\r\n");
			if (idx === -1) return;
			socket.removeListener("data", onData);
			if (!buf.subarray(0, idx).toString().includes(" 200")) {
				return reject(new Error("CONNECT failed"));
			}
			const rest = buf.subarray(idx + 4);
			if (rest.length) socket.unshift(rest);
			const tlsSocket = tls.connect(
				{ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] },
				() => {
					const lines = [`${method} ${path} HTTP/1.1`, `host: ${host}`, "connection: close"];
					for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
					if (body) lines.push(`content-length: ${body.length}`);
					tlsSocket.write(lines.join("\r\n") + "\r\n\r\n");
					if (body) tlsSocket.write(body);
				},
			);
			const chunks = [];
			tlsSocket.on("data", (c) => chunks.push(c));
			tlsSocket.on("end", () => {
				const raw = Buffer.concat(chunks);
				const split = raw.indexOf("\r\n\r\n");
				const status = Number(raw.subarray(0, split).toString().split(" ")[1]);
				let payload = raw.subarray(split + 4);
				if (raw.subarray(0, split).toString().toLowerCase().includes("chunked")) {
					const out = [];
					let off = 0;
					while (off < payload.length) {
						const eol = payload.indexOf("\r\n", off);
						const size = parseInt(payload.subarray(off, eol).toString(), 16);
						if (!size) break;
						out.push(payload.subarray(eol + 2, eol + 2 + size));
						off = eol + 2 + size + 2;
					}
					payload = Buffer.concat(out);
				}
				tlsSocket.destroy();
				resolve({ status, body: payload });
			});
			tlsSocket.on("error", reject);
		};
		socket.on("data", onData);
		socket.on("error", reject);
	});
}

test("proxy (all-mock): Square RPC and note REST pass through", async (t) => {
	const client = await login();
	const token = client.base.authToken;
	const proxy = new LegyProxy({ mockPort: mock.port, rules: "all-mock" });
	await proxy.listen({ connectPort: 0, tlsPort: 0, host: "127.0.0.1" });
	t.after(async () => proxy.close());
	const ca = proxy.ca.caCertPem;

	const sqRes = await httpsViaProxy({
		connectPort: proxy.connectPort,
		ca,
		path: "/SQ1",
		method: "POST",
		headers: {
			"content-type": "application/x-thrift; protocol=TCOMPACT",
			"x-line-access": token,
		},
		body: writeMessage([[12, 1, [[8, 3, 100]]]], "getJoinedSquares", 4),
	});
	assert.equal(sqRes.status, 200);
	const parsed = readMessage(sqRes.body);
	assert.equal(parsed.data[0][1].length, 2, "two squares via proxy");

	const noteRes = await httpsViaProxy({
		connectPort: proxy.connectPort,
		ca,
		path: `/sn/api/v57/post/list.json?chatMid=${SQUARE_CHAT_MID}`,
		headers: { "x-line-channeltoken": "mock-channel-access-token-1657618623" },
	});
	assert.equal(noteRes.status, 200);
	assert.equal(JSON.parse(noteRes.body.toString()).result.posts.length, 2);

	const errRes = await httpsViaProxy({ connectPort: proxy.connectPort, ca, path: "/sn" });
	assert.equal(errRes.status, 400);
	assert.ok(proxy.flowLog.list().every((f) => f.action === "mock"));
});
