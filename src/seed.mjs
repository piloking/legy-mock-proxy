// Seed data for the mock. MIDs are mock values (prefix letter + 32 hex chars,
// the same shape linejs expects for toType detection).
//
// Types: src/types.mjs (linejs-types based). Seed structs are the
// internal Mock* shapes the encoders in server.mjs turn into thrift.

/** @typedef {import("./types.mjs").MockMessage} MockMessage */
/** @typedef {import("./types.mjs").MockFriend} MockFriend */
/** @typedef {import("./types.mjs").SeedState} SeedState */

/** @param {string} prefix @param {number} n @returns {string} */
const mid = (prefix, n) => prefix + n.toString(16).padStart(32, "0");

export const SELF_MID = mid("u", 1);
/** @type {MockFriend[]} */
export const FRIENDS = [
	{ mid: mid("u", 2), displayName: "佐藤 花", statusMessage: "モックの友だち1", userid: "mock_hana" },
	{ mid: mid("u", 3), displayName: "鈴木 健", statusMessage: "モックの友だち2", userid: "mock_ken" },
	{ mid: mid("u", 4), displayName: "高橋 葵", statusMessage: "", userid: "mock_aoi" },
	{ mid: mid("u", 5), displayName: "田中 翔", statusMessage: "未読あり", userid: "mock_sho" },
];
// Official account: in the contacts seed so getContacts/V3 resolve
// it (type PROMOTION_BOT / userType BOT), but excluded from
// getUserFriendIds -- it is not a friend. It has a 1:1 chat with a
// seed message so chat-category filtering can be checked.
export const OFFICIAL_MID = mid("u", 6);
export const OFFICIAL_NAME = "公式アカウント（モック）";
FRIENDS.push({
	mid: OFFICIAL_MID,
	displayName: OFFICIAL_NAME,
	statusMessage: "モックの公式アカウント",
	userid: "mock_official",
	official: true,
});
// Non-friend user: resolvable only through getContact /
// getContacts / getContactsV2 / getContactsV3 (profile-popup QA for
// an unrelated u... mid). Deliberately absent from FRIENDS, so it
// stays out of getAllContactIds / getUserFriendIds, has no 1:1 chat
// seed and no E2EE key seed. Contact.status is UNSPECIFIED (0),
// not FRIEND (1) -- see #contactFields.
export const NON_FRIEND_MID = mid("u", 7);
export const NON_FRIEND_NAME = "非友達ユーザー（モック）";
/** @type {MockFriend[]} */
export const NON_FRIEND_CONTACTS = [
	{
		mid: NON_FRIEND_MID,
		displayName: NON_FRIEND_NAME,
		statusMessage: "友だち一覧にはいないモックユーザー",
		userid: "mock_stranger",
		nonFriend: true,
	},
];
// User ticket seed: findContactBySearchIdOrTicketV3 (ticket branch)
// resolves it to NON_FRIEND_MID, and generateUserTicket-issued
// tickets resolve the same way, so generate -> resolve -> addFriend
// runs one round against the mock (a real own ticket would resolve
// to self; pointing it at the non-friend is the mock convenience
// that makes the add flow completable). Issued tickets stay valid
// alongside this seed one -- whether reissue invalidates the old
// ticket on the real server is unverified.
export const USER_TICKET = "mock-user-ticket-1";
// Placeholder in seed RICH image URLs (DOWNLOAD_URL / MARKUP_JSON
// imageUrl): the server substitutes its own baseUrl when encoding
// messages, so the URLs land on the mock's /mock/* PNG route and
// are actually fetchable. The substituted URL is http://127.0.0.1
// (plain-HTTP mock), which conflicts with an https-only image
// policy on the client side -- see README.
export const MOCK_BASE_URL_PLACEHOLDER = "__MOCK_BASE_URL__";
export const GROUP_MID = mid("c", 100);
export const GROUP_NAME = "モック開発グループ";
// Group invitation ticket (GroupExtra.invitationTicket, fid 3): the
// invite link is https://line.me/R/ti/g/<ticket>. reissueChatTicket
// replaces it (old ticket stops resolving in findChatByTicket).
export const GROUP_INVITATION_TICKET = "mock-group-ticket-1";
// Group self is invited to but has not joined: memberMids excludes
// SELF, inviteeMids contains SELF. It surfaces only in
// getAllChatMids.invitedChatMids (not memberChatMids / message
// boxes), so acceptChatInvitation / rejectChatInvitation have a
// seed target without changing joined-chat counts.
export const INVITED_GROUP_MID = mid("c", 101);
export const INVITED_GROUP_NAME = "招待中グループ（モック）";
// Friend in neither the group nor the main Square: the invite
// picker target for inviteIntoChat / inviteToSquare.
export const INVITABLE_FRIEND_MID = FRIENDS[3].mid; // 田中 翔

// Square (OpenChat) seed. MID prefixes follow the real shapes the adapter
// relies on: square "s", square chat "m", square member "p" (each + 32 hex).
export const SQUARE_MID = mid("s", 200);
export const SQUARE2_MID = mid("s", 201);
// Joinable Square self has not joined (no self SquareMember): it is
// absent from getJoinedSquares / getJoinedSquareChats and the
// fetchMyEvents bootstrap, and resolves only via its invitation
// ticket (findSquareByInvitationTicketV2 -> joinSquare).
export const JOINABLE_SQUARE_MID = mid("s", 202);
export const JOINABLE_SQUARE_NAME = "モック参加可能スクエア";
// Joinable Squares for the other two joinMethods (no self member
// until joinSquare): APPROVAL (1, admin question shown to the
// applicant; the answer lands in SquareMember.joinMessage) and
// CODE (2, checkJoinCode with CODE_SQUARE_JOIN_CODE issues a
// joinToken for joinSquare's codeValue.code).
export const APPROVAL_SQUARE_MID = mid("s", 203);
export const APPROVAL_SQUARE_NAME = "モック承認制スクエア";
export const APPROVAL_JOIN_QUESTION = "参加理由を教えてください（モック）";
export const CODE_SQUARE_MID = mid("s", 204);
export const CODE_SQUARE_NAME = "モックコード制スクエア";
export const CODE_SQUARE_JOIN_CODE = "mock-join-code";
export const SQUARE_CHAT_MID = mid("m", 400);
export const SQUARE_CHAT2_MID = mid("m", 401);
export const SQUARE_CHAT3_MID = mid("m", 402);
export const JOINABLE_SQUARE_CHAT_MID = mid("m", 403);
export const APPROVAL_SQUARE_CHAT_MID = mid("m", 404);
export const CODE_SQUARE_CHAT_MID = mid("m", 405);
export const SELF_SQUARE_MEMBER_MID = mid("p", 300);
export const SELF_SQUARE2_MEMBER_MID = mid("p", 310);
// Main-Square admin seeds (not in any SquareChat memberMids, so
// chat memberCount stays 4): existing CO_ADMIN, two JOIN_REQUESTED
// (approve one / reject the other), one BANNED (unban = KICK_OUT).
export const SQUARE_CO_ADMIN_MEMBER_MID = mid("p", 301);
export const SQUARE_PENDING_MEMBER_MID = mid("p", 320);
export const SQUARE_PENDING2_MEMBER_MID = mid("p", 321);
export const SQUARE_BANNED_MEMBER_MID = mid("p", 322);
// Square invitation tickets: link form https://line.me/ti/g2/<ticket>.
export const SQUARE_INVITATION_TICKET = "mock-square-ticket-main";
export const JOINABLE_SQUARE_TICKET = "mock-square-ticket-joinable";
export const APPROVAL_SQUARE_TICKET = "mock-square-ticket-approval";
export const CODE_SQUARE_TICKET = "mock-square-ticket-code";
// Square bot mid ("v" + 32 hex). Bots are not SquareMembers; the
// seed bot speaks in メイン雑談 and its name/icon resolve only via
// getSquareBot (/BP1).
export const SQUARE_BOT_MID = mid("v", 500);
export const SQUARE_BOT_NAME = "お知らせBot（モック）";

const T0 = 1766000000000; // fixed base time for seed messages

// contentType: 0 NONE(text) 1 IMAGE 7 STICKER 14 FILE
/** @returns {MockMessage[]} */
export function seedMessages() {
	let id = 1000000000000000000n;
	const nextId = () => String(id++);
	/**
	 * @param {string} from @param {string} to
	 * @param {number} toType MIDType numeric
	 * @param {string} [text] @param {Partial<MockMessage>} [extra]
	 * @returns {MockMessage}
	 */
	const msg = (from, to, toType, text, extra = {}) => ({
		id: nextId(),
		from,
		to,
		toType,
		createdTime: T0 + Number(id % 100000n) * 60000,
		text,
		contentType: 0,
		contentMetadata: {},
		readCount: 0,
		reactions: [],
		...extra,
	});
	const [hana, ken, aoi, sho] = FRIENDS.map((f) => f.mid);
	// History: 120 older messages in the 佐藤 花 chat so backward paging
	// (getPreviousMessagesV2WithRequest) spans multiple 50-message pages.
	const history = Array.from({ length: 120 }, (_, i) =>
		msg(i % 2 ? SELF_MID : hana, i % 2 ? hana : SELF_MID, 0, `履歴メッセージ ${i + 1}`),
	);
	// RICH (contentType 17) MARKUP_JSON: one full-canvas image plus
	// touch listeners. Image URLs carry MOCK_BASE_URL_PLACEHOLDER;
	// the server substitutes its baseUrl (http) at encode time.
	const richImageBase = `${MOCK_BASE_URL_PLACEHOLDER}/mock/rich`;
	const richMarkup = (actions, listeners) => JSON.stringify({
		canvas: { width: 1040, height: 1040, initialScene: "scene1" },
		images: {
			image1: { x: 0, y: 0, w: 1040, h: 1040, imageUrl: `${richImageBase}/basic.png` },
		},
		actions,
		scenes: {
			scene1: {
				draws: [{ image: "image1", x: 0, y: 0, w: 1040, h: 1040 }],
				listeners,
			},
		},
	});
	const richMeta = (altText, markup) => ({
		ALT_TEXT: altText,
		DOWNLOAD_URL: richImageBase,
		MARKUP_JSON: markup,
		SPEC_REV: "1",
	});
	const touch = (action, value) => ({ type: "touch", action, params: { value } });
	const flexBubble = (title, body, uri) => JSON.stringify({
		type: "bubble",
		body: { type: "box", layout: "vertical", contents: [
			{ type: "text", text: title, weight: "bold", size: "lg" },
			{ type: "text", text: body, wrap: true, margin: "md" },
		] },
		footer: { type: "box", layout: "vertical", contents: [
			{ type: "button", style: "primary", action: { type: "uri", label: "開く", uri } },
		] },
	});
	return [
		...history,
		// 1:1 with 佐藤 花
		msg(hana, SELF_MID, 0, "おはよう！モックサーバーの表示確認だよ"),
		msg(SELF_MID, hana, 0, "おはよう。legy mock から配信されてる", { readCount: 1 }),
		msg(hana, SELF_MID, 0, `リンク確認 https://example.com/path。line://nv/chat と line://ti/p/${ken} と line://au/q/secret`),
		msg(hana, SELF_MID, 0, "LIFF確認 line://app/1656508316-k7jNojXm と https://liff.line.me/1656508316-k7jNojXm"),
		msg(hana, SELF_MID, 0, "スタンプも送るね"),
		msg(hana, SELF_MID, 0, undefined, {
			contentType: 7,
			contentMetadata: { STKID: "1", STKPKGID: "1", STKVER: "100" },
		}),
		msg(SELF_MID, hana, 0, "リアクション付きメッセージ", {
			readCount: 1,
			reactions: [{ fromUserMid: hana, atMillis: T0 + 3600000, reactionType: 3 }, { fromUserMid: hana, atMillis: T0 + 3700000, reactionType: 0, paidReactionType: { productId: "mock-emoji-1", emojiId: "3", resourceType: 1, version: 1 } }],
		}),
		// 1:1 with 鈴木 健 (image placeholder + file)
		msg(ken, SELF_MID, 0, "写真を送ります"),
		msg(ken, SELF_MID, 0, undefined, {
			contentType: 1,
			contentMetadata: { OID: "mock-image-1", MEDIA_CONTENT_INFO: '{"serviceType":"OBS"}' },
			hasContent: true,
		}),
		msg(SELF_MID, ken, 0, undefined, {
			contentType: 14,
			contentMetadata: { OID: "mock-file-1", FILE_NAME: "mock-note.txt", FILE_SIZE: "128" },
			hasContent: true,
		}),
		// group
		msg(hana, GROUP_MID, 2, "グループトークのモックです"),
		msg(ken, GROUP_MID, 2, "了解。E2EEメッセージも後で届くはず"),
		msg(SELF_MID, GROUP_MID, 2, "表示確認よろしく", { readCount: 2 }),
		// Reaction official-form QA (linejs-app v0.9.6): 8 reactions --
		// all 6 predefined types (2 NICE, 3 LOVE x2, 4 FUN, 5 AMAZING,
		// 6 SAD, 7 OMG) + 1 PaidReaction. Reactors: the 4 friends +
		// official account + self + 2 unknown mids (mid("u", 901/902),
		// not contacts / not group members). Array order is
		// deliberately neither atMillis ascending nor descending; the
		// latest (T0 + 148min) is the PaidReaction, so a client-side
		// descending sort is verifiable. Placed mid-group so the
		// group's last message and unread state stay unchanged.
		msg(SELF_MID, GROUP_MID, 2, "リアクション8件確認用メッセージ", {
			readCount: 3,
			reactions: [
				{ fromUserMid: hana, atMillis: T0 + 141 * 60000, reactionType: 3 }, // LOVE
				{ fromUserMid: mid("u", 902), atMillis: T0 + 148 * 60000, reactionType: 0, paidReactionType: { productId: "mock-emoji-1", emojiId: "3", resourceType: 1, version: 1 } },
				{ fromUserMid: ken, atMillis: T0 + 145 * 60000, reactionType: 3 }, // LOVE
				{ fromUserMid: SELF_MID, atMillis: T0 + 147 * 60000, reactionType: 2 }, // NICE
				{ fromUserMid: mid("u", 901), atMillis: T0 + 142 * 60000, reactionType: 7 }, // OMG
				{ fromUserMid: aoi, atMillis: T0 + 146 * 60000, reactionType: 4 }, // FUN
				{ fromUserMid: OFFICIAL_MID, atMillis: T0 + 144 * 60000, reactionType: 6 }, // SAD
				{ fromUserMid: sho, atMillis: T0 + 143 * 60000, reactionType: 5 }, // AMAZING
			],
		}),
		msg(ken, GROUP_MID, 2, "@モック 自分 メンション確認です", {
			contentMetadata: {
				MENTION: JSON.stringify({ MENTIONEES: [{ S: "0", E: "7", M: SELF_MID }] }),
			},
		}),
		msg(hana, GROUP_MID, 2, "ありがとう (emoji) また明日", {
			contentMetadata: {
				REPLACE: JSON.stringify({ sticon: { resources: [
					{ S: 5, E: 12, productId: "mock-emoji-1", sticonId: "1", version: 1, resourceType: "STATIC" },
				] } }),
			},
		}),
		// CONTACT (13) / RICH (17) display QA, mid-group so the
		// group's last message and unread state stay unchanged
		// (senders are read-by-self friends, not 田中 翔).
		msg(hana, GROUP_MID, 2, undefined, {
			contentType: 13, // CONTACT, friend form
			contentMetadata: { mid: ken, displayName: FRIENDS[1].displayName },
		}),
		msg(ken, GROUP_MID, 2, undefined, {
			contentType: 13, // CONTACT, non-friend form (resolves via getContactsV3)
			contentMetadata: { mid: NON_FRIEND_MID, displayName: NON_FRIEND_NAME },
		}),
		msg(aoi, GROUP_MID, 2, undefined, {
			contentType: 13, // CONTACT, vCard form (no mid)
			contentMetadata: {
				displayName: "電話帳 太郎（モック）",
				vCard: "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:電話帳 太郎（モック）\r\nTEL;TYPE=CELL:+81-90-0000-0000\r\nEND:VCARD",
			},
		}),
		msg(hana, GROUP_MID, 2, undefined, {
			contentType: 17, // RICH basic: canvas + draw + web listener
			contentMetadata: richMeta(
				"モックRICHのお知らせ",
				richMarkup(
					{ action1: { type: "web", params: { linkUri: "https://example.com/" } } },
					[touch("action1", [0, 0, 1040, 1040])],
				),
			),
		}),
		msg(ken, GROUP_MID, 2, undefined, {
			contentType: 17, // RICH malicious example: javascript: linkUri must not run
			contentMetadata: richMeta(
				"悪意あるRICH（モック）",
				richMarkup(
					{ action1: { type: "web", params: { linkUri: "javascript:window.__richXss=1" } } },
					[touch("action1", [0, 0, 1040, 1040])],
				),
			),
		}),
		msg(aoi, GROUP_MID, 2, undefined, {
			contentType: 17, // RICH sendMessage + postback actions (left half / right half)
			contentMetadata: richMeta(
				"送信系アクションRICH（モック）",
				richMarkup(
					{
						action1: { type: "sendMessage", params: { text: "RICHから送信（モック）" } },
						action2: { type: "postback", params: { linkUri: "https://example.com/postback" } },
					},
					[touch("action1", [0, 0, 520, 1040]), touch("action2", [520, 0, 1040, 1040])],
				),
			),
		}),
		msg(hana, GROUP_MID, 2, undefined, {
			contentType: 17, // RICH with broken MARKUP_JSON (fallback display)
			contentMetadata: richMeta("壊れたRICH（モック）", "{broken markup json"),
		}),
		msg(ken, GROUP_MID, 2, undefined, {
			contentType: 17, // RICH ALT_TEXT only (no DOWNLOAD_URL / MARKUP_JSON)
			contentMetadata: { ALT_TEXT: "ALT_TEXTのみRICH（モック）" },
		}),
		msg(aoi, GROUP_MID, 2, undefined, {
			contentType: 22, // FLEX
			contentMetadata: {
				ALT_TEXT: "モックFlexのお知らせ",
				FLEX_JSON: flexBubble("お知らせ", "Flex Message の表示確認用バブルです。", "https://example.com/"),
			},
		}),
		msg(aoi, GROUP_MID, 2, undefined, {
			contentType: 22, // FLEX with a line:// uri action
			contentMetadata: {
				ALT_TEXT: "リンクFlex（モック）",
				FLEX_JSON: flexBubble("リンクFlex", "line:// URIアクションの確認用です。", "line://square/main"),
			},
		}),
		msg(sho, GROUP_MID, 2, undefined, {
			contentType: 22, // FLEX (malicious example: must not execute)
			contentMetadata: {
				ALT_TEXT: "悪意あるFlex（モック）",
				FLEX_JSON: flexBubble(
					"<script>window.__flexXss=1</script>",
					"<img src=x onerror=window.__flexXss=2>",
					"javascript:window.__flexXss=3",
				),
			},
		}),
		// unread from 田中 翔
		msg(sho, SELF_MID, 0, "未読メッセージ1"),
		msg(sho, SELF_MID, 0, "未読メッセージ2"),
		// 高橋 葵: chat exists, no messages yet is also fine; give one old message
		msg(aoi, SELF_MID, 0, "久しぶり！"),
		// Long-message seed (truncation + popup QA): >1000 chars.
		msg(ken, SELF_MID, 0, `長文seed開始 ${"あ".repeat(1200)} 長文seed末尾`),
		// Unsent seed: history returns it with
		// contentMetadata.UNSENT="true" and the body present.
		msg(hana, SELF_MID, 0, "取消済みseedメッセージ（モック）", { unsent: true }),
		// Official account announcement (1:1 chat).
		msg(OFFICIAL_MID, SELF_MID, 0, "公式アカウントからのお知らせ（モック）"),
	];
}


// contentType / toType: square chat messages use toType 4 (SQUARE_CHAT) and
// `from` is the sender's squareMemberMid ("p..."), not the user mid.
// Bot messages carry the bot mid ("v...") in `from` instead.
/**
 * @returns {{ squares: import("./types.mjs").MockSquare[],
 *   squareChats: import("./types.mjs").MockSquareChat[],
 *   squareMembers: import("./types.mjs").MockSquareMember[],
 *   squareBots: import("./types.mjs").MockSquareBot[],
 *   squareMessages: MockMessage[] }}
 */
function seedSquares() {
	const [hana, ken, aoi, sho] = FRIENDS;
	/**
	 * @param {number} n @param {string} squareMid @param {string} displayName
	 * @param {number} role SquareMemberRole numeric
	 * @param {string} userMid
	 * @returns {import("./types.mjs").MockSquareMember}
	 */
	const member = (n, squareMid, displayName, role, userMid, extra = {}) => ({
		squareMemberMid: mid("p", n),
		squareMid,
		displayName,
		// Member icon hash (SquareMember field 4); clients map it to
		// https://profile.line-scdn.net/<hash>. One member stays
		// hash-less so the initial-letter fallback is exercised.
		profileImageObsHash: n === 303 ? "" : `mock-square-member-icon-${n}`,
		role, // 1 ADMIN, 2 CO_ADMIN, 10 MEMBER
		membershipState: 2, // JOINED
		ableToReceiveMessage: true,
		revision: 1,
		createdAt: T0,
		userMid,
		...extra,
	});
	const squareMembers = [
		member(300, SQUARE_MID, "モック 自分", 1, SELF_MID),
		member(301, SQUARE_MID, hana.displayName, 2, hana.mid),
		member(302, SQUARE_MID, ken.displayName, 10, ken.mid),
		member(303, SQUARE_MID, aoi.displayName, 10, aoi.mid),
		member(310, SQUARE2_MID, "モック 自分", 10, SELF_MID),
		member(311, SQUARE2_MID, sho.displayName, 1, sho.mid),
		member(312, SQUARE2_MID, aoi.displayName, 10, aoi.mid),
		// Admin seeds in the main Square. membershipState 1 =
		// JOIN_REQUESTED (approval pending, joinMessage set),
		// 6 = BANNED. userMids are non-friend dummies.
		member(320, SQUARE_MID, "承認待ち 太郎", 10, mid("u", 910), {
			membershipState: 1,
			joinMessage: "参加希望です（モック）",
			createdAt: T0 + 3600000,
		}),
		member(321, SQUARE_MID, "承認待ち 花子", 10, mid("u", 911), {
			membershipState: 1,
			joinMessage: "よろしくお願いします（モック）",
			createdAt: T0 + 7200000,
		}),
		member(322, SQUARE_MID, "再参加禁止 次郎", 10, mid("u", 912), {
			membershipState: 6, // BANNED
		}),
		// Joinable Square members (no self member until joinSquare).
		member(330, JOINABLE_SQUARE_MID, sho.displayName, 1, sho.mid),
		member(331, JOINABLE_SQUARE_MID, hana.displayName, 10, hana.mid),
		// APPROVAL / CODE joinable Squares (same: no self member).
		member(332, APPROVAL_SQUARE_MID, ken.displayName, 1, ken.mid),
		member(333, APPROVAL_SQUARE_MID, aoi.displayName, 10, aoi.mid),
		member(334, CODE_SQUARE_MID, aoi.displayName, 1, aoi.mid),
		member(335, CODE_SQUARE_MID, ken.displayName, 10, ken.mid),
	];
	// One bot in メイン雑談. profileImageObsHash is a dummy hash like
	// the square/member icons: clients map it to
	// https://profile.line-scdn.net/<hash>, which 404s on the real
	// CDN, but the URL generation itself is verifiable. expiredIn is
	// a dummy TTL (1 day in ms; semantics unverified).
	/** @type {import("./types.mjs").MockSquareBot[]} */
	const squareBots = [
		{
			botMid: SQUARE_BOT_MID,
			active: true,
			displayName: SQUARE_BOT_NAME,
			profileImageObsHash: "mock-square-bot-icon-1",
			iconType: 0,
			lastModifiedAt: T0,
			expiredIn: 86400000,
			squareChatMid: SQUARE_CHAT_MID,
		},
	];
	const squares = [
		{
			mid: SQUARE_MID,
			name: "モック開発スクエア",
			profileImageObsHash: "mock-square-icon-1",
			welcomeMessage: "モック開発スクエアへようこそ",
			desc: "legy-mock-proxy の Square 表示確認用スクエア",
			searchable: true,
			type: 1, // OPEN
			categoryId: 1,
			invitationTicket: SQUARE_INVITATION_TICKET,
			invitationURL: `https://line.me/ti/g2/${SQUARE_INVITATION_TICKET}`,
			ableToUseInvitationTicket: true,
			revision: 1,
			state: 0, // ALIVE
			createdAt: T0,
		},
		{
			mid: SQUARE2_MID,
			name: "モック趣味スクエア",
			profileImageObsHash: "mock-square-icon-2",
			welcomeMessage: "",
			desc: "趣味トーク用のモックスクエア",
			searchable: true,
			type: 1,
			categoryId: 2,
			invitationTicket: "mock-square-ticket-hobby",
			invitationURL: "https://line.me/ti/g2/mock-square-ticket-hobby",
			ableToUseInvitationTicket: true,
			revision: 1,
			state: 0,
			createdAt: T0,
		},
		{
			mid: JOINABLE_SQUARE_MID,
			name: JOINABLE_SQUARE_NAME,
			profileImageObsHash: "mock-square-icon-3",
			welcomeMessage: "参加可能スクエアへようこそ",
			desc: "招待リンクから参加できるモックスクエア",
			searchable: true,
			type: 1,
			categoryId: 1,
			invitationTicket: JOINABLE_SQUARE_TICKET,
			invitationURL: `https://line.me/ti/g2/${JOINABLE_SQUARE_TICKET}`,
			ableToUseInvitationTicket: true,
			revision: 1,
			state: 0,
			createdAt: T0,
			joinMethodType: 0, // NONE
		},
		{
			mid: APPROVAL_SQUARE_MID,
			name: APPROVAL_SQUARE_NAME,
			profileImageObsHash: "mock-square-icon-4",
			welcomeMessage: "承認制スクエアへようこそ",
			desc: "参加申請に管理者の承認が要るモックスクエア",
			searchable: true,
			type: 1,
			categoryId: 1,
			invitationTicket: APPROVAL_SQUARE_TICKET,
			invitationURL: `https://line.me/ti/g2/${APPROVAL_SQUARE_TICKET}`,
			ableToUseInvitationTicket: true,
			revision: 1,
			state: 0,
			createdAt: T0,
			joinMethodType: 1, // APPROVAL
			joinApprovalMessage: APPROVAL_JOIN_QUESTION,
		},
		{
			mid: CODE_SQUARE_MID,
			name: CODE_SQUARE_NAME,
			profileImageObsHash: "mock-square-icon-5",
			welcomeMessage: "コード制スクエアへようこそ",
			desc: "参加コードが要るモックスクエア",
			searchable: true,
			type: 1,
			categoryId: 1,
			invitationTicket: CODE_SQUARE_TICKET,
			invitationURL: `https://line.me/ti/g2/${CODE_SQUARE_TICKET}`,
			ableToUseInvitationTicket: true,
			revision: 1,
			state: 0,
			createdAt: T0,
			joinMethodType: 2, // CODE
			joinCode: CODE_SQUARE_JOIN_CODE,
		},
	];
	const squareChats = [
		{
			squareChatMid: SQUARE_CHAT_MID,
			squareMid: SQUARE_MID,
			type: 4, // SQUARE_DEFAULT
			name: "メイン雑談",
			chatImageObsHash: "mock-square-chat-icon-1",
			squareChatRevision: 1,
			maxMemberCount: 5000,
			state: 0, // ALIVE
			memberMids: [mid("p", 300), mid("p", 301), mid("p", 302), mid("p", 303)],
			invitationUrl: `https://line.me/ti/g2/${SQUARE_INVITATION_TICKET}`,
			createdTime: T0,
		},
		{
			squareChatMid: SQUARE_CHAT2_MID,
			squareMid: SQUARE_MID,
			type: 1, // OPEN
			name: "開発メモ",
			chatImageObsHash: "mock-square-chat-icon-2",
			squareChatRevision: 1,
			maxMemberCount: 5000,
			state: 0,
			memberMids: [mid("p", 300), mid("p", 301), mid("p", 302)],
			createdTime: T0,
		},
		{
			squareChatMid: SQUARE_CHAT3_MID,
			squareMid: SQUARE2_MID,
			type: 4,
			name: "趣味トーク",
			squareChatRevision: 1,
			maxMemberCount: 5000,
			state: 0,
			memberMids: [mid("p", 310), mid("p", 311), mid("p", 312)],
			invitationUrl: "https://line.me/ti/g2/mock-square-ticket-hobby",
			createdTime: T0,
		},
		{
			squareChatMid: JOINABLE_SQUARE_CHAT_MID,
			squareMid: JOINABLE_SQUARE_MID,
			type: 4, // SQUARE_DEFAULT
			name: "参加可能雑談",
			chatImageObsHash: "mock-square-chat-icon-3",
			squareChatRevision: 1,
			maxMemberCount: 5000,
			state: 0,
			memberMids: [mid("p", 330), mid("p", 331)],
			invitationUrl: `https://line.me/ti/g2/${JOINABLE_SQUARE_TICKET}`,
			createdTime: T0,
		},
		{
			squareChatMid: APPROVAL_SQUARE_CHAT_MID,
			squareMid: APPROVAL_SQUARE_MID,
			type: 4, // SQUARE_DEFAULT
			name: "承認制雑談",
			chatImageObsHash: "mock-square-chat-icon-4",
			squareChatRevision: 1,
			maxMemberCount: 5000,
			state: 0,
			memberMids: [mid("p", 332), mid("p", 333)],
			invitationUrl: `https://line.me/ti/g2/${APPROVAL_SQUARE_TICKET}`,
			createdTime: T0,
		},
		{
			squareChatMid: CODE_SQUARE_CHAT_MID,
			squareMid: CODE_SQUARE_MID,
			type: 4, // SQUARE_DEFAULT
			name: "コード制雑談",
			chatImageObsHash: "mock-square-chat-icon-5",
			squareChatRevision: 1,
			maxMemberCount: 5000,
			state: 0,
			memberMids: [mid("p", 334), mid("p", 335)],
			invitationUrl: `https://line.me/ti/g2/${CODE_SQUARE_TICKET}`,
			createdTime: T0,
		},
	];
	let id = 3000000000000000000n;
	/**
	 * @param {string} from @param {string} to @param {string} [text]
	 * @param {Partial<MockMessage>} [extra] @returns {MockMessage}
	 */
	const msg = (from, to, text, extra = {}) => ({
		id: String(id++),
		from,
		to,
		toType: 4, // SQUARE_CHAT
		createdTime: T0 + Number(id % 100000n) * 60000,
		text,
		contentType: 0,
		contentMetadata: {},
		readCount: 0,
		reactions: [],
		readBySelf: true,
		...extra,
	});
	// History: 120 older messages in メイン雑談 for BACKWARD paging.
	const squareHistory = Array.from({ length: 120 }, (_, i) =>
		msg(i % 2 ? mid("p", 300) : mid("p", 301), SQUARE_CHAT_MID, `スクエア履歴 ${i + 1}`),
	);
	const squareMessages = [
		...squareHistory,
		// メイン雑談 (last message unread)
		msg(mid("p", 301), SQUARE_CHAT_MID, "スクエアのメイン雑談です。よろしく！"),
		msg(mid("p", 302), SQUARE_CHAT_MID, "Square mock の表示確認中"),
		// Reaction official-form QA: 8 reactions -- existing members
		// p300-p303 + unknown p304-p307 (not added as members, so
		// memberCount stays 4), all 6 predefined types (NICE/LOVE x2;
		// type numbers as in the Talk group seed above). atMillis are
		// all distinct and the array order is scrambled against
		// atMillis descending; the latest (T0 + 137min) is unknown
		// p307, self p300 is second latest.
		msg(mid("p", 300), SQUARE_CHAT_MID, "既読とリアクションの確認用メッセージ", {
			readCount: 2,
			reactions: [
				{ fromUserMid: mid("p", 301), atMillis: T0 + 133 * 60000, reactionType: 3 }, // LOVE
				{ fromUserMid: mid("p", 307), atMillis: T0 + 137 * 60000, reactionType: 7 }, // OMG
				{ fromUserMid: mid("p", 303), atMillis: T0 + 132 * 60000, reactionType: 6 }, // SAD
				{ fromUserMid: mid("p", 300), atMillis: T0 + 136 * 60000, reactionType: 2 }, // NICE (self)
				{ fromUserMid: mid("p", 305), atMillis: T0 + 134 * 60000, reactionType: 5 }, // AMAZING
				{ fromUserMid: mid("p", 302), atMillis: T0 + 135 * 60000, reactionType: 4 }, // FUN
				{ fromUserMid: mid("p", 306), atMillis: T0 + 130 * 60000, reactionType: 2 }, // NICE
				{ fromUserMid: mid("p", 304), atMillis: T0 + 131 * 60000, reactionType: 3 }, // LOVE
			],
		}),
		msg(mid("p", 302), SQUARE_CHAT_MID, "@モック 自分 スクエアメンション確認", {
			contentMetadata: {
				MENTION: JSON.stringify({ MENTIONEES: [{ S: "0", E: "7", M: mid("p", 300) }] }),
			},
		}),
		msg(mid("p", 301), SQUARE_CHAT_MID, undefined, {
			contentType: 1, // IMAGE (OBS object mock-square-image-1)
			contentMetadata: { OID: "mock-square-image-1", FILE_NAME: "mock-square-image.png", MEDIA_CONTENT_INFO: '{"serviceType":"OBS"}' },
			hasContent: true,
		}),
		// Bot message (from = v... bot mid, already read so the unread
		// count / last message below stay as they were). Visible via
		// fetchSquareChatEvents history and the fetchMyEvents replay;
		// name/icon resolve through getSquareBot.
		msg(SQUARE_BOT_MID, SQUARE_CHAT_MID, "Botからのお知らせです（モック）"),
		msg(mid("p", 303), SQUARE_CHAT_MID, "未読のスクエアメッセージです", { readBySelf: false }),
		// 開発メモ
		msg(mid("p", 302), SQUARE_CHAT2_MID, "開発メモ: fetchSquareChatEvents は BACKWARD"),
		msg(mid("p", 300), SQUARE_CHAT2_MID, "了解。syncToken がカーソルになる", { readCount: 1 }),
		// 趣味トーク (last message unread)
		msg(mid("p", 310), SQUARE_CHAT3_MID, "趣味トーク開始", { readCount: 1 }),
		msg(mid("p", 311), SQUARE_CHAT3_MID, "未読ありの趣味トークです", { readBySelf: false }),
	];
	return { squares, squareChats, squareMembers, squareBots, squareMessages };
}

// Note seed (group note + square note). Square notes key on the Square
// mid (homeId = SQUARE_MID), not a square chat. Internal shape carries likedBy /
// comments; the REST layer derives likeCount / liked / commentCount.
// Group note 5 is media-only (text ""), so list/detail reproduce a
// note with no body text; its media values are dummies. Group note
// 6 carries a URL preview (post.additionalContents) and group note
// 7 a 200-char no-space first line, for list/detail overflow QA.
/** @returns {import("./types.mjs").MockNote[]} */
function seedNotes() {
	const [hana, ken] = FRIENDS;
	/**
	 * @param {number} n @param {string} chatMid @param {string} text
	 * @param {string} authorMid @param {string} authorName
	 * @param {Partial<import("./types.mjs").MockNote>} [extra]
	 * @returns {import("./types.mjs").MockNote}
	 */
	const note = (n, chatMid, text, authorMid, authorName, extra = {}) => ({
		postId: `mock-note-${n}`,
		chatMid,
		text,
		authorMid,
		authorName,
		createdAt: T0 + n * 3600000,
		updatedAt: T0 + n * 3600000,
		likedBy: [],
		comments: [],
		...extra,
	});
	/**
	 * @param {number} n @param {string} postId @param {string} authorMid
	 * @param {string} authorName @param {string} text
	 * @returns {import("./types.mjs").MockNoteComment}
	 */
	const comment = (n, postId, authorMid, authorName, text) => ({
		commentId: `mock-note-comment-${n}`,
		postId,
		authorMid,
		authorName,
		text,
		createdAt: T0 + n * 1800000,
	});
	// 200 chars, no spaces/newlines: list-title overflow QA (note 7).
	const longTitle =
		"https://example.com/" +
		"abcdefghijklmnopqrstuvwxyz0123456789".repeat(5);
	return [
		note(1, GROUP_MID, "グループノートのサンプル\n\nグループnoteの表示確認用本文です。", hana.mid, hana.displayName, {
			likedBy: [SELF_MID, ken.mid],
			comments: [comment(1, "mock-note-1", SELF_MID, "モック 自分", "コメントのサンプルです")],
		}),
		note(2, GROUP_MID, "議事メモ（モック）\n\n決まったこと: note mock は REST JSON。", SELF_MID, "モック 自分", {
			likedBy: [hana.mid],
			comments: [comment(2, "mock-note-2", ken.mid, ken.displayName, "了解です")],
		}),
		note(3, SQUARE_MID, "スクエアノートのサンプル\n\nSquare noteの表示確認用本文です。", mid("p", 301), hana.displayName, {
			likedBy: [SELF_MID],
			comments: [comment(3, "mock-note-3", mid("p", 302), ken.displayName, "スクエア側コメント")],
		}),
		note(4, SQUARE_MID, "お知らせ（モック）\n\nスクエアのノート2件目。", mid("p", 300), "モック 自分", {
			comments: [comment(4, "mock-note-4", mid("p", 301), hana.displayName, "確認しました")],
		}),
		note(5, GROUP_MID, "", ken.mid, ken.displayName, {
			likedBy: [SELF_MID],
			comments: [comment(5, "mock-note-5", hana.mid, hana.displayName, "画像ノートへのコメント")],
			media: [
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
			],
		}),
		note(
			6,
			GROUP_MID,
			"リンク共有（モック）\n\nこの記事が参考になります https://example.com/article",
			hana.mid,
			hana.displayName,
			{
				additionalContents: {
					title: "Example Page Title",
					main: "Example description text for the linked page.",
					sub: "example.com",
					url: {
						type: "WEB",
						targetUrl: "https://example.com/article",
						marketUrl: "",
					},
				},
			},
		),
		note(
			7,
			GROUP_MID,
			`${longTitle}\n\n長タイトル貫通確認用の本文です。`,
			ken.mid,
			ken.displayName,
		),
	];
}

// Album seed: one group's albums (one with media, one empty, so list /
// preview / empty-state QA all have data). Media oids are seeded as OBS
// objects by the server reset. albumId/photoId are numeric strings, as
// on the (vyline-observed) wire.
/** @returns {import("./types.mjs").MockAlbum[]} */
function seedAlbums() {
	const [hana, ken] = FRIENDS;
	/**
	 * @param {number} n @param {string} oid @param {string} authorMid
	 * @param {Partial<import("./types.mjs").MockAlbumPhoto>} [extra]
	 * @returns {import("./types.mjs").MockAlbumPhoto}
	 */
	const photo = (n, oid, authorMid, extra = {}) => ({
		photoId: String(9000 + n),
		oid,
		sid: "a",
		resourceType: "IMAGE",
		width: 800,
		height: 600,
		createUserMid: authorMid,
		createTime: T0 + n * 3600000,
		...extra,
	});
	return [
		{
			albumId: "1001",
			chatId: GROUP_MID,
			title: "モック旅行アルバム",
			createTime: T0 + 3600000,
			updateTime: T0 + 3 * 3600000,
			photos: [
				photo(1, "mock-album-photo-1", hana.mid),
				photo(2, "mock-album-photo-2", SELF_MID, { width: 1024, height: 768 }),
				photo(3, "mock-album-photo-3", ken.mid, { width: 640, height: 480 }),
			],
		},
		{
			albumId: "1002",
			chatId: GROUP_MID,
			title: "空のアルバム",
			createTime: T0 + 2 * 3600000,
			updateTime: T0 + 2 * 3600000,
			photos: [],
		},
	];
}

/** @returns {SeedState} */
export function seedState() {
	const messages = seedMessages();
	// Everything is already read except 田中 翔's two messages.
	for (const m of messages) m.readBySelf = m.from !== FRIENDS[3].mid;
	const chats = [
		...FRIENDS.map((f) => ({
			chatMid: f.mid,
			type: 2, // PEER
			chatName: f.displayName,
			memberMids: [SELF_MID, f.mid],
			createdTime: T0,
		})),
		{
			chatMid: GROUP_MID,
			type: 0, // GROUP
			chatName: GROUP_NAME,
			memberMids: [SELF_MID, FRIENDS[0].mid, FRIENDS[1].mid, FRIENDS[2].mid],
			inviteeMids: [],
			invitationTicket: GROUP_INVITATION_TICKET,
			creator: SELF_MID,
			createdTime: T0,
		},
		{
			chatMid: INVITED_GROUP_MID,
			type: 0, // GROUP (self invited, not joined)
			chatName: INVITED_GROUP_NAME,
			memberMids: [FRIENDS[0].mid, FRIENDS[1].mid],
			inviteeMids: [SELF_MID],
			invitationTicket: "mock-group-ticket-invited",
			creator: FRIENDS[0].mid,
			createdTime: T0,
		},
	];
	return {
		...seedSquares(),
		notes: seedNotes(),
		albums: seedAlbums(),
		profile: {
			mid: SELF_MID,
			userid: "mock_self",
			displayName: "モック 自分",
			statusMessage: "legy-mock-proxy の自分",
			regionCode: "JP",
			picturePath: "/mock/profile/self.jpg",
			email: "mock@example.invalid",
			phone: "+81-90-0000-0000",
		},
		// Copies: addFriendByMid moves a contact into friends, and
		// that mutation must not leak into the seed template (a
		// reset has to bring the non-friend back).
		friends: FRIENDS.map((f) => ({ ...f })),
		// Non-friend contacts (getContacts系でのみ引ける。友達一覧・
		// チャットには出ない). Copies so per-instance mutation of a
		// contact never leaks into the seed template.
		contacts: NON_FRIEND_CONTACTS.map((c) => ({ ...c })),
		// Issued user tickets: ticket id -> mid it resolves to.
		// generateUserTicket adds entries (all resolving to
		// NON_FRIEND_MID, see USER_TICKET).
		userTickets: { [USER_TICKET]: NON_FRIEND_MID },
		chats,
		messages,
	};
}
