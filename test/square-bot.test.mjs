// SquareBot mock (/BP1 getSquareBot) + seed bot: a v-prefix bot in
// メイン雑談 whose name/icon resolve only through getSquareBot (bots
// are not SquareMembers). The bot message is visible via
// fetchSquareChatEvents history and the fetchMyEvents bootstrap
// replay (NOTIFIED_ADD_BOT + RECEIVE_MESSAGE), and every
// getSquareBot call lands in the request log with its botMid.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createLegyMock } from "../src/server.mjs";
import { createMockFetch } from "../src/client-fetch.mjs";
import { readMessage, writeMessage } from "../src/thrift.mjs";
import { SQUARE_BOT_MID, SQUARE_BOT_NAME, SQUARE_CHAT_MID } from "../src/seed.mjs";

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
	ev.payload?.sendMessage?.squareMessage?.message;

test("getSquareBot returns the seed bot; unknown botMid is BOT_NOT_FOUND", async () => {
	const client = await login();
	assert.match(SQUARE_BOT_MID, /^v[0-9a-f]{32}$/);

	const res = await client.base.squareBot.getSquareBot({ botMid: SQUARE_BOT_MID });
	assert.equal(res.squareBot.botMid, SQUARE_BOT_MID);
	assert.equal(res.squareBot.active, true);
	assert.equal(res.squareBot.displayName, SQUARE_BOT_NAME);
	// Dummy hash: clients build https://profile.line-scdn.net/<hash>
	// from it (404 on the real CDN, URL generation is the check).
	assert.equal(res.squareBot.profileImageObsHash, "mock-square-bot-icon-1");
	assert.equal(res.squareBot.iconType, 0);
	assert.ok(Number(res.squareBot.lastModifiedAt) > 0);
	assert.ok(Number(res.squareBot.expiredIn) > 0);

	// The generated { req: { botMid } } form hits the same handler.
	const res2 = await client.base.squareBot.getSquareBot({ req: { botMid: SQUARE_BOT_MID } });
	assert.equal(res2.squareBot.displayName, SQUARE_BOT_NAME);

	await assert.rejects(
		client.base.squareBot.getSquareBot({ botMid: "v" + "f".repeat(32) }),
		/BOT_NOT_FOUND/,
	);

	// Request log carries both calls (and the failure) with botMid.
	const { requests } = await (await fetch(mock.baseUrl + "/__mock__/requests")).json();
	const botCalls = requests.filter((r) => r.rpc === "getSquareBot");
	assert.equal(botCalls.length, 3);
	assert.ok(botCalls.every((r) => r.path === "/BP1"));
	assert.deepEqual(
		botCalls.map((r) => r.botMid),
		[SQUARE_BOT_MID, SQUARE_BOT_MID, "v" + "f".repeat(32)],
	);
	assert.equal(botCalls[0].exception, undefined);
	assert.match(botCalls[2].exception, /BOT_NOT_FOUND/);

	// Admin state exposes the seed bot for QA.
	const state = await (await fetch(mock.baseUrl + "/__mock__/state")).json();
	assert.equal(state.squareBots.length, 1);
	assert.equal(state.squareBots[0].botMid, SQUARE_BOT_MID);
	assert.equal(state.squareBots[0].squareChatMid, SQUARE_CHAT_MID);
});

test("seed bot message + NOTIFIED_ADD_BOT via square event paths", async () => {
	const client = await login();
	const sq = client.base.square;

	// Bots never appear in getSquareChatMembers.
	const members = await sq.getSquareChatMembers({ squareChatMid: SQUARE_CHAT_MID });
	assert.ok(!members.squareChatMembers.some((m) => m.squareMemberMid === SQUARE_BOT_MID));

	// History: the bot message is in the initial page, from the
	// v-prefix mid with fromType BOT.
	const hist = await sq.fetchSquareChatEvents({ squareChatMid: SQUARE_CHAT_MID, limit: 50 });
	const botEv = hist.events.find((ev) => eventMessage(ev)?.from === SQUARE_BOT_MID);
	assert.ok(botEv, "bot message in fetchSquareChatEvents history");
	assert.equal(botEv.type, "RECEIVE_MESSAGE");
	assert.equal(eventMessage(botEv).text, "Botからのお知らせです（モック）");
	assert.equal(eventMessage(botEv).to, SQUARE_CHAT_MID);
	assert.equal(botEv.payload.receiveMessage.squareMessage.fromType, "BOT");
	assert.equal(botEv.payload.receiveMessage.senderDisplayName, SQUARE_BOT_NAME);

	// Bootstrap replay: NOTIFIED_ADD_BOT (membership + name) and the
	// bot RECEIVE_MESSAGE both arrive via fetchMyEvents.
	let page = await sq.fetchMyEvents({ limit: 100 });
	const events = [...page.events];
	while (page.continuationToken) {
		page = await sq.fetchMyEvents({ limit: 100, syncToken: page.continuationToken });
		events.push(...page.events);
	}
	const addBot = events.find((ev) => ev.type === "NOTIFIED_ADD_BOT");
	assert.ok(addBot, "NOTIFIED_ADD_BOT in fetchMyEvents bootstrap");
	assert.equal(addBot.payload.notifiedAddBot.squareChatMid, SQUARE_CHAT_MID);
	assert.equal(addBot.payload.notifiedAddBot.botMid, SQUARE_BOT_MID);
	assert.equal(addBot.payload.notifiedAddBot.botDisplayName, SQUARE_BOT_NAME);
	assert.match(addBot.payload.notifiedAddBot.squareMember.squareMemberMid, /^p[0-9a-f]{32}$/);
	const botMsgEv = events.find((ev) => eventMessage(ev)?.from === SQUARE_BOT_MID);
	assert.ok(botMsgEv, "bot message in fetchMyEvents bootstrap");
	assert.equal(eventMessage(botMsgEv).text, "Botからのお知らせです（モック）");
	// AddBot replays before the bot speaks.
	assert.ok(events.indexOf(addBot) < events.indexOf(botMsgEv));
});

test("getSquareBot without auth is BotException 401 on the wire", async () => {
	await fetch(mock.baseUrl + "/__mock__/reset", { method: "POST" });
	const res = await fetch(mock.baseUrl + "/BP1", {
		method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT" },
		body: writeMessage([[12, 1, [[11, 1, SQUARE_BOT_MID]]]], "getSquareBot", 4),
	});
	const parsed = readMessage(Buffer.from(await res.arrayBuffer()));
	assert.equal(parsed.data[1][1], 401);
	assert.match(parsed.data[1][2], /AUTHENTICATION_FAILED/);
});
