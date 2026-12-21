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
	// 120 history + 7 seed messages (incl. OBS image and the bot
	// message); limit 50 returns the latest page.
	assert.equal(hist.events.length, 50);
	assert.ok(hist.syncToken);
	assert.ok(hist.continuationToken);
	{
		const ids = hist.events.map((ev) => BigInt(eventMessage(ev).id));
		assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : 1)));
	}
	const histTexts = hist.events.map((ev) => eventMessage(ev).text);
	assert.equal(histTexts[histTexts.length - 1], "未読のスクエアメッセージです");
	assert.equal(histTexts[histTexts.length - 2], "Botからのお知らせです（モック）");
	assert.equal(histTexts[histTexts.length - 3], undefined); // OBS image seed
	assert.match(histTexts[histTexts.length - 4], /スクエアメンション確認/);
	const ownSeed = hist.events.find(
		(ev) => eventMessage(ev).text === "既読とリアクションの確認用メッセージ",
	);
	assert.equal(ownSeed.type, "SEND_MESSAGE");
	assert.equal(eventMessage(ownSeed).from, selfMember.squareMemberMid);
	assert.equal(eventMessage(ownSeed).readCount, 2);
	assert.equal(eventMessage(ownSeed).reactions.length, 8); // reaction QA seed
	// Walk to the very beginning: initial page, then BACKWARD anchored on
	// the oldest fetched event's syncToken (descending pages). 127 total;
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
		assert.equal(seen.size, 127);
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
	// Older page, descending (page1 is [bot, unread], so this is the
	// OBS image then the mention).
	assert.deepEqual(
		page2.events.map((ev) => eventMessage(ev).text),
		[undefined, "@モック 自分 スクエアメンション確認"],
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

	// Unsend keeps it in history as state=UNSENT (body cleared on
	// the wire) and emits destroy.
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
	const unsentHist = hist3.events.find((ev) => eventMessage(ev)?.id === sentMsg.id);
	assert.ok(unsentHist, "unsent message stays in history");
	const unsentSquareMessage =
		unsentHist.payload.receiveMessage?.squareMessage ??
		unsentHist.payload.sendMessage?.squareMessage;
	assert.equal(unsentSquareMessage.state, "UNSENT");
	assert.ok(!eventMessage(unsentHist).text, "unsent body cleared on the wire");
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

test("note REST: channel token, group real-shape CRUD, square APK-form CRUD", async () => {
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

	// Group seed list (measured real shape, newest first): long
	// title, URL preview, media-only (no contents.text), then the
	// two plain text seeds.
	const group = await noteFetch(
		`/ext/note/nt/api/v57/post/list.json?homeId=${GROUP_MID}&sourceType=GROUPHOME&likeLimit=10&commentLimit=10&showVideoPostsOnly=false&postLimit=20`,
		{ token: noteToken },
	);
	assert.equal(group.status, 200);
	assert.equal(group.json.code, 0);
	assert.equal(group.json.message, "success");
	assert.equal(group.json.result.homeInfo.homeId, GROUP_MID);
	assert.equal(group.json.result.posts.length, 5);
	const longSeed = group.json.result.posts[0].post;
	assert.equal(longSeed.postInfo.postId, "mock-note-7");
	const [longTitle, , longBody] = longSeed.contents.text.split("\n");
	assert.equal(longTitle.length, 200);
	assert.doesNotMatch(longTitle, /\s/);
	assert.match(longTitle, /^https:\/\/example\.com\/[a-z0-9]+$/);
	assert.equal(longBody, "長タイトル貫通確認用の本文です。");
	assert.equal(longSeed.additionalContents, undefined);
	const urlSeed = group.json.result.posts[1].post;
	assert.equal(urlSeed.postInfo.postId, "mock-note-6");
	assert.match(urlSeed.contents.text, /https:\/\/example\.com\/article/);
	const urlPreview = {
		title: "Example Page Title",
		main: "Example description text for the linked page.",
		sub: "example.com",
		url: {
			type: "WEB",
			targetUrl: "https://example.com/article",
			marketUrl: "",
		},
	};
	assert.deepEqual(urlSeed.additionalContents, urlPreview);
	const mediaSeed = group.json.result.posts[2].post;
	assert.equal(mediaSeed.postInfo.postId, "mock-note-5");
	assert.equal(mediaSeed.postInfo.homeId, GROUP_MID);
	assert.equal(mediaSeed.postInfo.likeCount, 1);
	assert.equal(mediaSeed.postInfo.liked, true);
	assert.equal(mediaSeed.postInfo.commentCount, 1);
	assert.equal(mediaSeed.postInfo.authorMid, undefined);
	assert.equal(mediaSeed.postInfo.authorName, undefined);
	assert.equal(mediaSeed.postInfo.likedByMe, undefined);
	assert.deepEqual(mediaSeed.userInfo, {
		mid: FRIENDS[1].mid,
		nickname: FRIENDS[1].displayName,
		pictureUrl: "",
		userValid: true,
		writerMid: FRIENDS[1].mid,
	});
	assert.equal(mediaSeed.contents.text, undefined, "media-only note has no text");
	assert.deepEqual(mediaSeed.contents.contentsStyle, {
		mediaStyle: { displayType: "DEFAULT" },
	});
	assert.deepEqual(mediaSeed.contents.media, [
		{
			width: 640,
			height: 480,
			type: "IMAGE",
			size: 12345,
			objectId: "mock-note-media-1",
			postId: "mock-note-5",
			serviceName: "mock",
			obsNamespace: "mock",
		},
	]);
	assert.equal(mediaSeed.comments, undefined, "list posts embed no comments");
	assert.equal(mediaSeed.statisticInfo, undefined);
	assert.equal(mediaSeed.additionalContents, undefined);
	const seed0 = group.json.result.posts[3].post;
	assert.equal(seed0.contents.text, "議事メモ（モック）\n\n決まったこと: note mock は REST JSON。");
	assert.equal(seed0.postInfo.homeId, GROUP_MID);
	assert.equal(seed0.postInfo.likeCount, 1);
	assert.equal(seed0.postInfo.liked, false);
	assert.equal(seed0.postInfo.commentCount, 1);
	assert.equal(seed0.userInfo.nickname, "モック 自分");
	assert.equal(seed0.userInfo.writerMid, seed0.userInfo.mid);
	const seed1 = group.json.result.posts[4].post;
	assert.equal(seed1.postInfo.likeCount, 2);
	assert.equal(seed1.postInfo.liked, true);
	assert.equal(seed1.postInfo.commentCount, 1);
	assert.deepEqual(seed1.contents.media, []);
	assert.equal(seed1.userInfo.mid, FRIENDS[0].mid);

	// Group get: result.feed.post with comments/statisticInfo
	// embedded (media-only seed, so still no contents.text).
	const mediaGot = await noteFetch(
		`/ext/note/nt/api/v57/post/get.json?homeId=${GROUP_MID}&postId=mock-note-5`,
		{ token: noteToken },
	);
	assert.equal(mediaGot.status, 200);
	assert.equal(mediaGot.json.result.post, undefined);
	const mediaPost = mediaGot.json.result.feed.post;
	assert.equal(mediaPost.contents.text, undefined);
	assert.equal(mediaPost.contents.media.length, 1);
	assert.equal(mediaPost.contents.media[0].objectId, "mock-note-media-1");
	assert.deepEqual(mediaPost.statisticInfo, { contentType: 0 });
	assert.equal(mediaPost.comments.length, 1);
	assert.equal(mediaPost.comments[0].commentText, "画像ノートへのコメント");
	assert.deepEqual(mediaPost.comments[0].contentsList, []);
	assert.equal(mediaPost.comments[0].postId, "mock-note-5");
	assert.equal(mediaPost.comments[0].liked, false);
	assert.equal(mediaPost.comments[0].likeCount, 0);
	assert.equal(mediaPost.comments[0].commentId, "mock-note-comment-5");
	assert.deepEqual(mediaPost.comments[0].userInfo, {
		mid: FRIENDS[0].mid,
		nickname: FRIENDS[0].displayName,
		pictureUrl: "",
		userValid: true,
		writerMid: FRIENDS[0].mid,
	});

	// Group detail also carries the URL preview at post level.
	const urlGot = await noteFetch(
		`/ext/note/nt/api/v57/post/get.json?homeId=${GROUP_MID}&postId=mock-note-6`,
		{ token: noteToken },
	);
	assert.equal(urlGot.status, 200);
	assert.deepEqual(urlGot.json.result.feed.post.additionalContents, urlPreview);
	assert.match(
		urlGot.json.result.feed.post.contents.text,
		/https:\/\/example\.com\/article/,
	);

	// Empty home: homeInfo only, posts omitted (measured shape).
	const empty = await noteFetch(
		`/ext/note/nt/api/v57/post/list.json?homeId=${FRIENDS[0].mid}&sourceType=GROUPHOME`,
		{ token: noteToken },
	);
	assert.equal(empty.status, 200);
	assert.equal(empty.json.result.homeInfo.homeId, FRIENDS[0].mid);
	assert.equal(empty.json.result.posts, undefined);

	// Square seed list: APK form, result.feeds[] of { post } with the
	// same post shape as group, homeId = Square mid (not chat mid).
	const squareList = await noteFetch(
		`/sn/api/v57/post/list.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST&likeLimit=0&commentLimit=0&postLimit=20`,
		{ token: squareToken },
	);
	assert.equal(squareList.status, 200);
	assert.equal(squareList.json.message, "success");
	assert.equal(squareList.json.result.posts, undefined);
	assert.equal(squareList.json.result.feeds.length, 2);
	const sqSeed = squareList.json.result.feeds[0].post;
	assert.equal(sqSeed.postInfo.postId, "mock-note-4");
	assert.equal(sqSeed.postInfo.homeId, SQUARE_MID);
	assert.equal(sqSeed.contents.text, "お知らせ（モック）\n\nスクエアのノート2件目。");
	assert.equal(sqSeed.comments, undefined, "list posts embed no comments");
	assert.match(sqSeed.userInfo.mid, /^p[0-9a-f]{32}$/);
	const sqSeed1 = squareList.json.result.feeds[1].post;
	assert.equal(sqSeed1.postInfo.likeCount, 1);
	assert.equal(sqSeed1.postInfo.liked, true);
	assert.equal(sqSeed1.postInfo.commentCount, 1);
	// Square detail: result.feed.post with comments embedded.
	const sqSeedGot = await noteFetch(
		`/sn/api/v57/post/get.json?homeId=${SQUARE_MID}&postId=mock-note-3&likeLimit=-1&commentLimit=-1`,
		{ token: squareToken },
	);
	assert.equal(sqSeedGot.json.result.feed.post.comments.length, 1);
	assert.equal(sqSeedGot.json.result.feed.post.comments[0].commentText, "スクエア側コメント");
	assert.match(sqSeedGot.json.result.feed.post.comments[0].userInfo.mid, /^p[0-9a-f]{32}$/);
	// A Square with no notes lists as feeds: [].
	const sqEmpty = await noteFetch(
		`/sn/api/v57/post/list.json?homeId=${SQUARE2_MID}&sourceType=SQUARE_POST_LIST`,
		{ token: squareToken },
	);
	assert.deepEqual(sqEmpty.json.result, { feeds: [] });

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
	assert.deepEqual(post.contents.media, []);
	assert.deepEqual(post.contents.contentsStyle, {
		mediaStyle: { displayType: "DEFAULT" },
	});
	assert.equal(post.postInfo.likeCount, 0);
	assert.equal(post.postInfo.liked, false);
	assert.equal(post.userInfo.nickname, "モック 自分");
	assert.equal(post.userInfo.pictureUrl, "");
	assert.equal(post.userInfo.userValid, true);
	assert.equal(post.userInfo.writerMid, post.userInfo.mid);
	const postId = post.postInfo.postId;

	// Media-only create: contentsStyle object + media round-trip,
	// text omitted, media postId filled from the created post.
	const mediaCreated = await noteFetch(
		`/ext/note/nt/api/v57/post/create.json?homeId=${GROUP_MID}&sourceType=GROUPHOME&ruid=mock-ruid-3`,
		{
			token: noteToken,
			method: "POST",
			body: {
				postInfo: { readPermission: { homeID: GROUP_MID, type: "ALL", gids: [] } },
				contents: {
					contentsStyle: { mediaStyle: { displayType: "MOCK_DISPLAY" } },
					media: [
						{
							width: 320,
							height: 240,
							type: "IMAGE",
							size: 999,
							objectId: "mock-note-media-2",
							serviceName: "mock",
							obsNamespace: "mock",
						},
					],
				},
				sourceType: "GROUPHOME",
				relatedContents: {},
			},
		},
	);
	assert.equal(mediaCreated.status, 200);
	const mediaCreatedPost = mediaCreated.json.result.post;
	assert.equal(mediaCreatedPost.contents.text, undefined);
	assert.deepEqual(mediaCreatedPost.contents.contentsStyle, {
		mediaStyle: { displayType: "MOCK_DISPLAY" },
	});
	assert.equal(mediaCreatedPost.contents.media.length, 1);
	assert.equal(mediaCreatedPost.contents.media[0].objectId, "mock-note-media-2");
	assert.equal(
		mediaCreatedPost.contents.media[0].postId,
		mediaCreatedPost.postInfo.postId,
	);
	await noteFetch(
		`/ext/note/nt/api/v57/post/delete.json?homeId=${GROUP_MID}&postId=${mediaCreatedPost.postInfo.postId}`,
		{ token: noteToken, method: "POST" },
	);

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
	assert.equal(got.json.result.feed.post.contents.text, "新規ノート\n\n本文です\n2行目");
	assert.deepEqual(got.json.result.feed.post.comments, []);
	assert.deepEqual(got.json.result.feed.post.statisticInfo, { contentType: 0 });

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
	assert.equal(commented.json.result.comment.postId, postId);
	assert.equal(commented.json.result.comment.contentId, undefined);
	assert.deepEqual(commented.json.result.comment.contentsList, []);
	assert.equal(commented.json.result.comment.liked, false);
	assert.equal(commented.json.result.comment.likeCount, 0);
	assert.equal(commented.json.result.comment.userInfo.nickname, "モック 自分");
	assert.equal(
		commented.json.result.comment.userInfo.writerMid,
		commented.json.result.comment.userInfo.mid,
	);
	assert.ok(commented.json.result.comment.commentId);
	assert.ok(commented.json.result.comment.createdTime > 0);
	// getList is kept (same real comment shape) even though the
	// detail view reads the comments embedded in post/get.
	const comments = await noteFetch(
		`/ext/note/nt/api/v57/comment/getList.json?contentId=${postId}&homeId=${GROUP_MID}&sourceType=GROUPHOME_END`,
		{ token: noteToken },
	);
	assert.equal(comments.json.result.comments.length, 1);
	assert.equal(comments.json.result.comments[0].commentText, "コメントしました");
	assert.equal(comments.json.result.comments[0].postId, postId);
	const gotCommented = await noteFetch(
		`/ext/note/nt/api/v57/post/get.json?homeId=${GROUP_MID}&postId=${postId}`,
		{ token: noteToken },
	);
	assert.equal(gotCommented.json.result.feed.post.comments.length, 1);
	assert.equal(
		gotCommented.json.result.feed.post.comments[0].commentText,
		"コメントしました",
	);
	assert.equal(gotCommented.json.result.feed.post.postInfo.commentCount, 1);

	const liked = await noteFetch(`/ext/note/nt/api/v57/like/create.json?homeId=${GROUP_MID}`, {
		token: noteToken,
		method: "POST",
		body: { sourceType: "GROUPHOME_END", likeType: "1003", contentId: postId },
	});
	assert.equal(liked.json.result.post.postInfo.likeCount, 1);
	assert.equal(liked.json.result.post.postInfo.liked, true);
	assert.equal(liked.json.result.post.postInfo.likedByMe, undefined);
	assert.equal(liked.json.result.post.userInfo.nickname, "モック 自分");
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
	assert.equal(unliked.json.result.post.postInfo.liked, false);
	const unlikedAgain = await noteFetch(
		`/ext/note/nt/api/v57/like/cancel.json?homeId=${GROUP_MID}&sourceType=GROUPHOME_END&contentId=${postId}`,
		{ token: noteToken, method: "POST" },
	);
	assert.equal(unlikedAgain.status, 200, "like cancel is idempotent");

	// Square note create/update/comment/like/cancel/delete in the APK
	// form; the author is the self square member.
	const sqCreated = await noteFetch(
		`/sn/api/v57/post/create.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST&ruid=mock-ruid-sq1`,
		{
			token: squareToken,
			method: "POST",
			body: {
				postInfo: {
					readPermission: { homeID: SQUARE_MID, type: "ALL", gids: [] },
				},
				contents: { text: "スクエア新規\n\n本文" },
				sourceType: "SQUARE_POST_LIST",
				relatedContents: {},
			},
		},
	);
	assert.equal(sqCreated.status, 200);
	assert.match(sqCreated.json.result.post.userInfo.mid, /^p[0-9a-f]{32}$/);
	assert.equal(sqCreated.json.result.post.postInfo.homeId, SQUARE_MID);
	assert.equal(sqCreated.json.result.post.contents.text, "スクエア新規\n\n本文");
	const sqPostId = sqCreated.json.result.post.postInfo.postId;
	const sqUpdated = await noteFetch(
		`/sn/api/v57/post/update.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST`,
		{
			token: squareToken,
			method: "POST",
			body: {
				postInfo: {
					postId: sqPostId,
					editableContents: ["ALL"],
					readPermission: { homeID: SQUARE_MID },
				},
				contents: { text: "スクエア更新後" },
			},
		},
	);
	assert.equal(sqUpdated.json.result.post.contents.text, "スクエア更新後");
	const sqCommented = await noteFetch(
		`/sn/api/v57/comment/create.json?homeId=${SQUARE_MID}&sourceType=POST_END&ruid=mock-ruid-sq2`,
		{
			token: squareToken,
			method: "POST",
			body: { commentText: "スクエアコメント", contentId: sqPostId, contentsList: [] },
		},
	);
	assert.equal(sqCommented.json.result.comment.commentText, "スクエアコメント");
	assert.equal(sqCommented.json.result.comment.postId, sqPostId);
	assert.match(sqCommented.json.result.comment.userInfo.mid, /^p[0-9a-f]{32}$/);
	const sqComments = await noteFetch(
		`/sn/api/v57/comment/getList.json?homeId=${SQUARE_MID}&contentId=${sqPostId}`,
		{ token: squareToken },
	);
	assert.equal(sqComments.json.result.comments.length, 1);
	assert.equal(sqComments.json.result.comments[0].commentText, "スクエアコメント");
	// Square get carries the embedded comments in feed.post.
	const sqGot = await noteFetch(
		`/sn/api/v57/post/get.json?homeId=${SQUARE_MID}&postId=${sqPostId}&likeLimit=-1&commentLimit=-1`,
		{ token: squareToken },
	);
	assert.equal(sqGot.json.result.feed.post.comments.length, 1);
	assert.equal(sqGot.json.result.feed.post.comments[0].commentText, "スクエアコメント");
	assert.equal(sqGot.json.result.feed.post.postInfo.commentCount, 1);
	const sqLiked = await noteFetch(
		`/sn/api/v57/like/create.json?homeId=${SQUARE_MID}&sourceType=POST_END&ruid=mock-ruid-sq3`,
		{
			token: squareToken,
			method: "POST",
			body: { contentId: sqPostId, likeType: "1003" },
		},
	);
	assert.equal(sqLiked.json.result.post.postInfo.likeCount, 1);
	assert.equal(sqLiked.json.result.post.postInfo.liked, true);
	const sqUnliked = await noteFetch(
		`/sn/api/v57/like/cancel.json?homeId=${SQUARE_MID}&sourceType=POST_END&contentId=${sqPostId}`,
		{ token: squareToken, method: "POST" },
	);
	assert.equal(sqUnliked.json.result.post.postInfo.likeCount, 0);
	assert.equal(sqUnliked.json.result.post.postInfo.liked, false);
	const sqDeleted = await noteFetch(
		`/sn/api/v57/post/delete.json?homeId=${SQUARE_MID}&postId=${sqPostId}`,
		{ token: squareToken, method: "POST" },
	);
	assert.equal(sqDeleted.json.result.deleted, true);
	const sqGone = await noteFetch(
		`/sn/api/v57/post/get.json?homeId=${SQUARE_MID}&postId=${sqPostId}`,
		{ token: squareToken },
	);
	assert.equal(sqGone.status, 404);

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
	const squareList = `/sn/api/v57/post/list.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST`;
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
	const unknown = await noteFetch(
		`/sn/api/v57/post/get.json?homeId=${SQUARE_MID}&postId=nope`,
		{ token: "mock-channel-access-token-1657618623" },
	);
	assert.equal(unknown.status, 404);
	// Old flat Square form is abolished: chatMid query (no homeId),
	// squareChatMid as homeId, missing/wrong sourceType, and a flat
	// { chatMid, title, body } create body are all rejected.
	const sqToken = "mock-channel-access-token-1657618623";
	const chatMidList = await noteFetch(
		`/sn/api/v57/post/list.json?chatMid=${SQUARE_CHAT_MID}`,
		{ token: sqToken },
	);
	assert.equal(chatMidList.status, 400, "homeId required");
	const chatHome = await noteFetch(
		`/sn/api/v57/post/list.json?homeId=${SQUARE_CHAT_MID}&sourceType=SQUARE_POST_LIST`,
		{ token: sqToken },
	);
	assert.equal(chatHome.status, 404, "squareChatMid is not a note home");
	for (const path of [
		`/sn/api/v57/post/list.json?homeId=${SQUARE_MID}`,
		`/sn/api/v57/post/list.json?homeId=${SQUARE_MID}&sourceType=GROUPHOME`,
		`/sn/api/v57/like/cancel.json?homeId=${SQUARE_MID}&contentId=mock-note-3`,
	]) {
		const res = await noteFetch(path, {
			token: sqToken,
			method: path.includes("cancel") ? "POST" : "GET",
		});
		assert.equal(res.status, 400, path);
	}
	const flatCreate = await noteFetch(
		`/sn/api/v57/post/create.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST&ruid=mock-ruid-flat`,
		{
			token: sqToken,
			method: "POST",
			body: { chatMid: SQUARE_CHAT_MID, title: "旧形式", body: "本文" },
		},
	);
	assert.equal(flatCreate.status, 400, "postInfo/contents required");
	const noRuid = await noteFetch(
		`/sn/api/v57/post/create.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST`,
		{
			token: sqToken,
			method: "POST",
			body: { postInfo: {}, contents: { text: "x" } },
		},
	);
	assert.equal(noRuid.status, 400, "ruid required");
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
		path: `/sn/api/v57/post/list.json?homeId=${SQUARE_MID}&sourceType=SQUARE_POST_LIST`,
		headers: { "x-line-channeltoken": "mock-channel-access-token-1657618623" },
	});
	assert.equal(noteRes.status, 200);
	assert.equal(JSON.parse(noteRes.body.toString()).result.feeds.length, 2);

	const errRes = await httpsViaProxy({ connectPort: proxy.connectPort, ca, path: "/sn" });
	assert.equal(errRes.status, 400);
	assert.ok(proxy.flowLog.list().every((f) => f.action === "mock"));
});

test("linejs client Square note flow against the mock + request log form", async () => {
	const client = await login();
	const timeline = client.base.timeline;

	const notes = await timeline.listSquareNotes({ homeId: SQUARE_MID });
	assert.equal(notes.length, 2);
	assert.equal(notes[0].homeId, SQUARE_MID);
	assert.match(notes[0].authorMid, /^p[0-9a-f]{32}$/);
	assert.equal(notes[1].likedByMe, true);

	const created = await timeline.createSquareNote({
		homeId: SQUARE_MID,
		text: "クライアント経由ノート",
	});
	assert.ok(created.postId);
	assert.equal(created.text, "クライアント経由ノート");
	assert.match(created.authorMid, /^p[0-9a-f]{32}$/);

	const updated = await timeline.updateSquareNote({
		homeId: SQUARE_MID,
		postId: created.postId,
		text: "クライアント経由・更新",
	});
	assert.equal(updated.text, "クライアント経由・更新");

	const comment = await timeline.createSquareNoteComment({
		homeId: SQUARE_MID,
		postId: created.postId,
		text: "クライアント経由コメント",
	});
	assert.ok(comment.commentId);
	const comments = await timeline.listSquareNoteComments({
		homeId: SQUARE_MID,
		postId: created.postId,
	});
	assert.deepEqual(comments.map((c) => c.text), ["クライアント経由コメント"]);

	const got = await timeline.getSquareNote({ homeId: SQUARE_MID, postId: created.postId });
	assert.equal(got.commentCount, 1);
	assert.equal(got.comments.length, 1);
	assert.equal(got.comments[0].text, "クライアント経由コメント");

	const liked = await timeline.likeSquareNote({ homeId: SQUARE_MID, postId: created.postId });
	assert.equal(liked.likeCount, 1);
	assert.equal(liked.likedByMe, true);
	const unliked = await timeline.unlikeSquareNote({
		homeId: SQUARE_MID,
		postId: created.postId,
	});
	assert.equal(unliked.likeCount, 0);
	assert.equal(unliked.likedByMe, false);

	await timeline.deleteSquareNote({ homeId: SQUARE_MID, postId: created.postId });
	await assert.rejects(
		timeline.getSquareNote({ homeId: SQUARE_MID, postId: created.postId }),
		/NoteError|404/,
	);

	// The request log shows the APK wire form: /sn endpoints with
	// homeId/sourceType/lhm and postInfo/contents body keys.
	const res = await fetch(mock.baseUrl + "/__mock__/requests");
	const { requests } = await res.json();
	const noteEntries = requests.filter((r) => r.noteApi && r.square);
	const list = noteEntries.find((r) => r.noteApi === "/api/v57/post/list.json");
	assert.equal(list.homeId, SQUARE_MID);
	assert.equal(list.sourceType, "SQUARE_POST_LIST");
	assert.equal(list.lhm, "GET");
	const create = noteEntries.find((r) => r.noteApi === "/api/v57/post/create.json");
	assert.equal(create.sourceType, "SQUARE_POST_LIST");
	assert.equal(create.hasRuid, true);
	assert.ok(create.bodyKeys.includes("postInfo"));
	assert.ok(create.bodyKeys.includes("contents"));
	assert.ok(!create.bodyKeys.includes("chatMid"));
	const del = noteEntries.find((r) => r.noteApi === "/api/v57/post/delete.json");
	assert.equal(del.method, "POST");
	assert.equal(del.lhm, "GET");
	const cancel = noteEntries.find((r) => r.noteApi === "/api/v57/like/cancel.json");
	assert.equal(cancel.sourceType, "POST_END");
	assert.equal(cancel.lhm, "POST");
});
