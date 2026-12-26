// legy-mock-proxy: a mock LINE legy server for linejs / linejs-app checks.
//
// - Reproduces the measured legy error pages (/sn, /eg, /ext/note/nt, /hm,
//   /api/v3p/rs, /api/v4p/rs, /api/v3/TalkService.do GET).
// - Answers Thrift RPC (compact protocol 4, binary protocol 3) for QR and
//   email login, profile, friends, chats, message history, send/react/
//   unsend/mark-read, sync polling, E2EE key registration/negotiation and
//   token refresh, profile attributes, group invite/leave/ticket,
//   user ticket issue (generateUserTicket) and Relation friend
//   search/add (findContactBySearchIdOrTicketV3 / addFriendByMid
//   on /RE4, resolving to the non-friend seed).
//   Square RPC on /SQ1 (joined squares/chats, members, member admin
//   update/search/approve/reject, leave, create/invite/join/ticket,
//   fetchSquareChatEvents, fetchMyEvents, send/mark-read/react/unsend,
//   announcements get/create/delete), Talk announcements
//   (get/create/removeChatRoomAnnouncement) likewise, with
//   RECEIVE_ANNOUNCEMENT (30) / NOTIFIED_UPDATE_SQUARE_CHAT_
//   ANNOUNCEMENT (37) pushed on create/delete,
//   SquareBot getSquareBot on /BP1 (seed v-prefix bot in メイン雑談,
//   NOTIFIED_ADD_BOT in the fetchMyEvents bootstrap) and channel-token
//   issue on /CH4 are included.
// - Note REST JSON mock: group note under /ext/note/nt/api/v57/... in
//   the measured real JSON shape (HOME channel 1341209850
//   channelAccessToken + homeId query; post/get answers
//   result.feed.post with comments/statisticInfo embedded), square
//   note under /sn/api/v57/... in the APK form (channel 1657618623
//   channelAccessToken + homeId=<Square mid> + sourceType, list as
//   result.feeds, same post shape as group; NOT live-verified).
//   GET /sn
//   and GET /ext/note/nt keep the measured error pages.
// - Album REST JSON mock under /ext/album/... (channel 1375220249
//   channelAccessToken + X-Line-Chat-Id, POST + x-lhm, {code,message,
//   result} envelope; vyline-observed form, NOT verified against the
//   real server). Album media bytes ride the OBS routes below
//   (svc=album, sid=a/v; upload keeps the client-generated oid,
//   download also answers POST /oa/r/album/...).
// - /enc speaks the LEGY encrypted transport with a mock RSA keypair.
// - /obs/* and /r/* mock OBS upload/download, gated like the official
//   clients: x-line-channeltoken (channel-token route) or an issued,
//   unexpired encrypted access token in x-line-access (OBS_GENERAL;
//   OBS_VIDEO via Cookie: la= on playback.obs). The normal auth token
//   is rejected with 401. Seed objects are the one exemption (direct
//   <img> fetch cannot attach headers). /stickers/* serves sticker
//   placeholder images for <img> tags.
// - Chat-detail event injection (CHAT-DETAIL-EVENTS.md): admin APIs
//   mutate chat/contact/SquareChat detail state and push the matching
//   Talk operation (121/122/49/...) or SquareEvent (12/13/14/30/31)
//   into the sync / fetchMyEvents logs, so clients can be checked for
//   event-driven name/pin/mute/memberCount updates. The request log
//   records getChats/getContacts/getNotificationSettings batch sizes
//   for TTL-burst assertions.
// - Library use: mock.on("service.method" | "service.*" | "*",
//   handler) intercepts thrift RPCs (override / wrap via ctx.next(),
//   ctx.mock(), ctx.legy() upstream forwarding); createLegyMock
//   default/defaults pick the standard processing per RPC. Handler
//   args/results are field-name-keyed by default (typed: true, see
//   src/typed.mjs); typed: false keeps the fid-keyed form, and RPCs
//   without a schema fall back to fid form either way. See
//   src/handlers.mjs and CONFIG-DESIGN.md.
// - QR login approval is controllable via /__mock__/qr-login
//   (immediate default / manual hold + approve / expired Timeout,
//   polling budget); held checks abort cleanly on client disconnect
//   and log outcome/aborted in the request log.
// - No CORS headers anywhere: same-origin access is the point. Admin APIs
//   under /__mock__/ are the only JSON endpoints.
//
// By default no real LINE server is contacted; only an explicit
// ctx.legy() handler call or default/defaults "legy" routing forwards
// to the upstream. Mock tokens are clearly marked (legacy:
// "mock-legacy-token-...", V3: JWT with mock claims).

import { createServer } from "node:http";
import {
	constants,
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	privateDecrypt,
	randomBytes,
} from "node:crypto";
import { readMessage, writeMessage, writeStruct } from "./thrift.mjs";
import { MOCK_BASE_URL_PLACEHOLDER, NON_FRIEND_MID, seedState, SELF_MID } from "./seed.mjs";
import { LIFF_APP_HTML } from "./liff-app.mjs";
import { encryptE2EETextV2, generateE2EEKeyPair } from "./e2ee.mjs";
import {
	decryptLegyRequest,
	encryptLegyResponse,
	generateLegyKeyPair,
} from "./legy.mjs";
import {
	assertHandlerKey,
	decodeRpcResultBody,
	encodeArgsBody,
	forwardToUpstream,
	handlerKeyMatches,
	isLoopbackHost,
	resolveUpstreamTarget,
	serviceForPath,
} from "./handlers.mjs";
import {
	fidToNamed,
	namedResultToRpcResult,
	namedToFid,
	rpcResultToNamed,
	rpcSchemaFor,
	schemaFields,
} from "./typed.mjs";

export { SERVICE_FOR_PATH, SERVICE_PATHS, serviceForPath } from "./handlers.mjs";

/** @typedef {import("./types.mjs").NestedArray} NestedArray */
/** @typedef {import("./types.mjs").ThriftStruct} ThriftStruct */
/** @typedef {import("./types.mjs").RpcResult} RpcResult */
/** @typedef {import("./types.mjs").MockMessage} MockMessage */
/** @typedef {import("./types.mjs").MockChat} MockChat */
/** @typedef {import("./types.mjs").MockFriend} MockFriend */
/** @typedef {import("./types.mjs").MockOperation} MockOperation */
/** @typedef {import("./types.mjs").MockSquare} MockSquare */
/** @typedef {import("./types.mjs").MockSquareChat} MockSquareChat */
/** @typedef {import("./types.mjs").MockSquareMember} MockSquareMember */
/** @typedef {import("./types.mjs").MockSquareBot} MockSquareBot */
/** @typedef {import("./types.mjs").MockSquareEvent} MockSquareEvent */
/** @typedef {import("./types.mjs").MockAnnouncement} MockAnnouncement */
/** @typedef {import("./types.mjs").MockNote} MockNote */
/** @typedef {import("./types.mjs").MockNoteComment} MockNoteComment */
/** @typedef {import("./types.mjs").NoteDto} NoteDto */
/** @typedef {import("./types.mjs").NoteCommentDto} NoteCommentDto */
/** @typedef {import("./types.mjs").NotePostWireDto} NotePostWireDto */
/** @typedef {import("./types.mjs").NoteCommentWireDto} NoteCommentWireDto */
/** @typedef {import("./types.mjs").NoteUserInfoWireDto} NoteUserInfoWireDto */
/** @typedef {import("./types.mjs").MockNoteMedia} MockNoteMedia */
/** @typedef {import("./types.mjs").MockAlbum} MockAlbum */
/** @typedef {import("./types.mjs").MockAlbumPhoto} MockAlbumPhoto */
/** @typedef {import("./types.mjs").RpcContext} RpcContext */
/** @typedef {import("./types.mjs").RpcHandler} RpcHandler */
/** @typedef {import("./types.mjs").RpcDelegateOptions} RpcDelegateOptions */
/** @typedef {import("./types.mjs").UpstreamOptions} UpstreamOptions */

/**
 * @typedef {object} MockOptions
 * @property {string} [qrPinCode]
 * @property {string} [email]
 * @property {string} [password]
 * @property {string} [emailPinCode]
 * @property {boolean} [acceptQrCertificate]
 * @property {boolean} [forceRefreshOnce]
 * @property {boolean} [log]
 * @property {"mock" | "legy"} [default] standard processing for RPCs
 *   with no matching handler and for the end of a handler chain
 *   (ctx.next()): the builtin mock, or forwarding to the upstream
 *   legy. Default "mock".
 * @property {Record<string, "mock" | "legy">} [defaults] per-service
 *   ("square") or per-method ("talk.sendMessage") override of
 *   `default`; method wins over service wins over `default`.
 * @property {UpstreamOptions} [upstream] ctx.legy() / default "legy"
 *   destination. Default: the proxy's original Host header when the
 *   flow came through the proxy, else https://legy-jp.line-apps.com.
 * @property {boolean} [typed] handler args/results in field-name-keyed
 *   form (ctx.args named, ctx.rawArgs fid-keyed, name-keyed results
 *   accepted and returned by ctx.mock()/legy()/next()). Default true.
 *   false keeps the fid-keyed form throughout; RPCs without a schema
 *   use fid form either way (ctx.typed === false).
 */

/**
 * @typedef {object} E2EEKeyEntry
 * @property {number} keyId
 * @property {Buffer} publicKey
 * @property {Buffer} [privateKey]
 * @property {number} [createdTime]
 */

/**
 * Full mock state: seed structs plus runtime maps/logs.
 * @typedef {import("./types.mjs").SeedState & {
 *   tokens: Map<string, { kind: string, mid: string }>,
 *   refreshTokens: Map<string, { mid: string }>,
 *   sessions: Map<string, { pinCode: string, nonce: string, verified?: boolean }>,
 *   certificates: Set<string>,
 *   operations: MockOperation[],
 *   revision: number,
 *   messageSeq: bigint,
 *   obsObjects: Map<string, { data: Buffer, contentType: string, params: Record<string, any>, path?: string }>,
 *   obsSeq: number,
 *   selfE2EEKeys: E2EEKeyEntry[],
 *   friendE2EEKeys: Map<string, E2EEKeyEntry>,
 *   e2eeSeededFor: Set<number>,
 *   verifiers: Map<string, { email: string, e2eePublicKey?: Buffer }>,
 *   forceRefreshArmed: boolean,
 *   requestLog: Record<string, any>[],
 *   squareEvents: MockSquareEvent[],
 *   squareEventSeq: number,
 *   noteSeq: number,
 *   noteCommentSeq: number,
 *   albumSeq: number,
 *   albumPhotoSeq: number,
 *   channelTokens: Set<string>,
 *   liffShares: any[],
 *   encryptedAccessTokens: Map<string, EncryptedAccessTokenEntry>,
 *   encryptedAccessTokenIssueCount: number,
 *   encryptedAccessTokenTtlSeconds: number,
 *   notificationSettings: Map<string, boolean>,
 *   ticketSeq: number,
 *   squareSeq: number,
 *   squareChatSeq: number,
 *   squareMemberSeq: number,
 *   joinTokens: Map<string, string>,
 *   joinTokenSeq: number,
 *   announcements: Map<string, MockAnnouncement[]>,
 *   announcementSeq: number,
 *   qrLogin: QrLoginControl,
 * }} MockState
 *
 * QR login approval control (admin API /__mock__/qr-login):
 * mode/pinMode "immediate" (default) | "manual" (hold the check
 * RPC until approve) | "expired" (Timeout exception each poll).
 * @typedef {object} QrLoginControl
 * @property {string} mode checkQrCodeVerified mode
 * @property {string} pinMode checkPinCodeVerified mode
 * @property {number} longPollingMaxCount createQrCodeForSecure field 2
 * @property {number} longPollingIntervalSec createQrCodeForSecure field 3
 * @property {Set<any>} pendingQr held checkQrCodeVerified waiters
 * @property {Set<any>} pendingPin held checkPinCodeVerified waiters
 * @property {boolean} armedQr approve with no waiter: next QR check passes
 * @property {boolean} armedPin approve with no waiter: next PIN check passes
 * @property {{ checkQrCodeVerified: number, checkPinCodeVerified: number,
 *   aborted: number }} counts
 */

/**
 * Issued encrypted access token (OBS-only, purpose-bound, expiring).
 * featureType: 1 OBS_VIDEO / 2 OBS_GENERAL / 3 OBS_RINGBACK_TONE.
 * @typedef {object} EncryptedAccessTokenEntry
 * @property {number} featureType
 * @property {number} issuedAt epoch ms
 * @property {number} ttlSeconds
 * @property {boolean} revoked
 */

/** @typedef {(status: number, data: Buffer | string, headers?: Record<string, string>) => void} SendFn */
/** @typedef {(status: number, obj: any) => void} SendJsonFn */

const NGINX_400 =
	"<html>\r\n<head><title>400 Bad Request</title></head>\r\n<body>\r\n" +
	"<center><h1>400 Bad Request</h1></center>\r\n<hr><center>nginx</center>\r\n" +
	"</body>\r\n</html>\r\n";
const NGINX_404 =
	"<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n" +
	"<center><h1>404 Not Found</h1></center>\r\n<hr><center>nginx</center>\r\n" +
	"</body>\r\n</html>\r\n";
const WHITELABEL_404 =
	"<html><body><h1>Whitelabel Error Page</h1><p>This application has no " +
	"explicit mapping for /error, so you are seeing this as a fallback.</p>" +
	"<div id='created'>mock</div><div>There was an unexpected error " +
	"(type=Not Found, status=404).</div><div>No message available</div></body></html>";
const NOT_ALLOWED = "<html><body>NOT ALLOWED</body></html>"; // 37 bytes, as measured

// 1x1 transparent PNG
const PNG_1PX = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);

/** @param {Buffer | string} buf @returns {string} */
const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** First value of a possibly-array header.
 * @param {string | string[] | undefined} value @returns {string | undefined} */
/** OBS X-Obs-Params type -> LINE ContentType numeric. */
const OBS_CONTENT_TYPES = { image: 1, gif: 1, video: 2, audio: 3, file: 14 };

/**
 * Stored-object MIME type: the upload content-type is octet-stream for
 * plain OBS (and ciphertext for E2EE), so prefer the file-name extension,
 * then the OBS type, then the header.
 * @param {Record<string, any>} params @param {string | undefined} headerType
 * @returns {string}
 */
function obsContentType(params, headerType) {
	const name = String(params?.name ?? "").toLowerCase();
	const byExt = {
		png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
		webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
		m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
		pdf: "application/pdf", txt: "text/plain",
	};
	const ext = name.split(".").at(-1) ?? "";
	if (byExt[ext]) return byExt[ext];
	if (headerType && headerType !== "application/octet-stream") return headerType;
	return { image: "image/jpeg", gif: "image/gif", video: "video/mp4", audio: "audio/mp4" }[params?.type]
		?? "application/octet-stream";
}

function headerValue(value) {
	return Array.isArray(value) ? value[0] : value;
}

/** @param {Record<string, any>} claims @returns {string} */
function mockJwt(claims) {
	const header = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
	const payload = b64url(JSON.stringify(claims));
	return `${header}.${payload}.${b64url("mock-signature")}`;
}

// Uniquely-named Square / Channel RPCs (sendMessage and unsendMessage are
// shared with Talk and route by path /SQ1 instead).
const SQUARE_METHODS = new Set([
	"getJoinedSquares",
	"getJoinedSquareChats",
	"getSquareChatMembers",
	"fetchSquareChatEvents",
	"fetchMyEvents",
	"markAsRead",
	"reactToMessage",
	"getSquare",
	"getSquareChat",
	"getSquareMember",
	"getSquareMembers",
	"destroyMessage",
	"updateSquareMember",
	"updateSquareMembers",
	"searchSquareMembers",
	"approveSquareMembers",
	"rejectSquareMembers",
	"leaveSquare",
	"leaveSquareChat",
	"getInvitationTicketUrl",
	"inviteToSquare",
	"createSquare",
	"joinSquare",
	"checkJoinCode",
	"findSquareByInvitationTicketV2",
	"findSquareByInvitationTicket",
	"getSquareAuthority",
	"getSquareEmid",
	"getSquareChatAnnouncements",
	"createSquareChatAnnouncement",
	"deleteSquareChatAnnouncement",
]);
const CHANNEL_METHODS = new Set(["issueChannelToken", "approveChannelAndIssueChannelToken"]);
// SquareBotService (/BP1): getSquareBot only.
const BOT_METHODS = new Set(["getSquareBot"]);
const SHOP_METHODS = new Set(["getOwnedProductSummaries", "getProductByVersion", "createCombinationSticker", "canCreateCombinationSticker", "isStickerAvailableForCombinationSticker"]);
// Mock owned sticker/emoji packages (shop service /TSHOP4).
const SHOP_PACKAGES = [
	{ id: "1", name: "モックスタンプ1", stickerStart: 1, stickerSize: 8, combinationUseType: 1 },
	{ id: "2", name: "モックスタンプ2", stickerStart: 9, stickerSize: 8, combinationUseType: 2 },
	{ id: "mock-emoji-1", name: "モックLINE絵文字", sticonIds: ["1", "2", "3", "4", "5", "6", "7", "8"] },
];

// Note channel ids: group note goes through the HOME channel
// (measured; the old NOTE channel 1655599932 answers code 401),
// square note keeps its channel (unverified).
export const NOTE_CHANNEL_ID = "1341209850";
export const SQUARE_NOTE_CHANNEL_ID = "1657618623";
// Album (Moa) channel: /ext/album/... authenticates with this
// channel's channelAccessToken (vyline-observed, unverified live).
export const ALBUM_CHANNEL_ID = "1375220249";

// Encrypted access token (acquireEncryptedAccessToken, /S4): the real
// response is "<ttlSeconds>\x1e<token>"; OBS accepts the token in
// x-line-access instead of the normal auth token. Default ttl is a
// guess (real value is server-chosen); admin API can shorten it.
export const DEFAULT_ENCRYPTED_ACCESS_TOKEN_TTL_SECONDS = 3600;
const OBS_FEATURE_VIDEO = 1;
const OBS_FEATURE_GENERAL = 2;
// Seed OBS objects exempt from OBS auth on download: seed images are
// fetched directly by <img> tags in client QA, which cannot attach
// x-line-access. Everything uploaded at runtime requires auth.
const SEED_OBS_OIDS = new Set(["mock-image-1", "mock-square-image-1", "mock-file-1"]);

// QR login control defaults: immediate approval (existing QA
// compatibility) and the historical createQrCodeForSecure polling
// values. Admin API can switch to manual/expired and shrink the
// polling budget so expiry reproduces quickly.
export const QR_LOGIN_MODES = ["immediate", "manual", "expired"];
export const DEFAULT_QR_LONG_POLLING_MAX_COUNT = 12;
export const DEFAULT_QR_LONG_POLLING_INTERVAL_SEC = 1;
/** @returns {QrLoginControl} */
function defaultQrLoginControl() {
	return {
		mode: "immediate",
		pinMode: "immediate",
		longPollingMaxCount: DEFAULT_QR_LONG_POLLING_MAX_COUNT,
		longPollingIntervalSec: DEFAULT_QR_LONG_POLLING_INTERVAL_SEC,
		pendingQr: new Set(),
		pendingPin: new Set(),
		armedQr: false,
		armedPin: false,
		counts: { checkQrCodeVerified: 0, checkPinCodeVerified: 0, aborted: 0 },
	};
}

let tokenCounter = 0;
/** @param {MockState} state @param {"v3" | "legacy"} kind
 * @returns {{ accessToken: string, refreshToken?: string,
 *   durationUntilRefreshInSec?: number, tokenIssueTimeEpochSec?: number,
 *   loginSessionId?: string }} */
function issueTokens(state, kind) {
	tokenCounter++;
	const nowSec = Math.floor(Date.now() / 1000);
	if (kind === "v3") {
		const accessToken = mockJwt({
			ver: "3.1",
			scp: "LINE_AUTH",
			sub: SELF_MID,
			iat: nowSec,
			exp: nowSec + 3600,
			mock: true,
			jti: `mock-access-${tokenCounter}`,
		});
		const refreshToken = mockJwt({
			ver: "3.1",
			scp: "LINE_AUTH_REFRESH",
			sub: SELF_MID,
			iat: nowSec,
			exp: nowSec + 86400 * 30,
			mock: true,
			jti: `mock-refresh-${tokenCounter}`,
		});
		state.tokens.set(accessToken, { kind, mid: SELF_MID });
		state.refreshTokens.set(refreshToken, { mid: SELF_MID });
		return {
			accessToken,
			refreshToken,
			durationUntilRefreshInSec: 3600,
			tokenIssueTimeEpochSec: nowSec,
			loginSessionId: `mock-session-${tokenCounter}`,
		};
	}
	const accessToken = `mock-legacy-token-${tokenCounter}-${randomBytes(8).toString("hex")}`;
	state.tokens.set(accessToken, { kind, mid: SELF_MID });
	return { accessToken };
}

/** @param {ReturnType<typeof issueTokens>} t @returns {NestedArray} */
function tokenV3Fields(t) {
	return [
		[11, 1, t.accessToken],
		[11, 2, t.refreshToken],
		[10, 3, t.durationUntilRefreshInSec],
		[12, 4, [[10, 1, 1000], [10, 2, 60000], [4, 3, 2.0], [4, 4, 0.1]]],
		[11, 5, t.loginSessionId],
		[10, 6, t.tokenIssueTimeEpochSec],
	];
}

export class LegyMock {
	/** @type {Required<MockOptions>} */
	options;
	/** @type {{ publicKeyPem: string, privateKeyPem: string }} */
	legyKeys;
	/** @type {{ publicKey: import("node:crypto").KeyObject,
	 *   privateKey: import("node:crypto").KeyObject,
	 *   jwk: import("node:crypto").JsonWebKey }} */
	rsaKeys;
	/** @type {MockState} */
	state;
	/** @type {import("node:http").Server} */
	http;
	/** @type {number} */
	port;
	/** @type {string} */
	host;
	/** @type {string} */
	baseUrl;
	// RPC handlers registered with on(), in registration order. Kept
	// on the instance, not in state: reset() reseeds state and must
	// not drop handler registrations.
	/** @type {{ key: string, handler: RpcHandler }[]} */
	#rpcHandlers = [];

	/** @param {MockOptions} [options] */
	constructor(options = {}) {
		if (options.default !== undefined
			&& options.default !== "mock" && options.default !== "legy") {
			throw new TypeError(
				`createLegyMock: default must be "mock" or "legy", got ${JSON.stringify(options.default)}`,
			);
		}
		for (const [key, value] of Object.entries(options.defaults ?? {})) {
			if (value !== "mock" && value !== "legy") {
				throw new TypeError(
					`createLegyMock: defaults[${JSON.stringify(key)}] must be "mock" or "legy", got ${JSON.stringify(value)}`,
				);
			}
		}
		if (options.typed !== undefined && typeof options.typed !== "boolean") {
			throw new TypeError(
				`createLegyMock: typed must be a boolean, got ${JSON.stringify(options.typed)}`,
			);
		}
		if (options.upstream !== undefined) {
			const { protocol, host, port, timeoutMs } = options.upstream;
			if (protocol !== undefined && protocol !== "http" && protocol !== "https") {
				throw new TypeError(
					`createLegyMock: upstream.protocol must be "http" or "https", got ${JSON.stringify(protocol)}`,
				);
			}
			if (host !== undefined && (typeof host !== "string" || !host)) {
				throw new TypeError("createLegyMock: upstream.host must be a non-empty string");
			}
			if (port !== undefined
				&& (!Number.isInteger(port) || port < 1 || port > 65535)) {
				throw new TypeError("createLegyMock: upstream.port must be an integer 1..65535");
			}
			if (timeoutMs !== undefined
				&& (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
				throw new TypeError("createLegyMock: upstream.timeoutMs must be a positive number");
			}
		}
		this.options = {
			qrPinCode: options.qrPinCode ?? "123456",
			email: options.email ?? "mock@example.invalid",
			password: options.password ?? "mock-password",
			// linejs email login defaults its constant pincode to 114514 and
			// encrypts the E2EE secret with SHA256(pincode).
			emailPinCode: options.emailPinCode ?? "114514",
			// When true, verifyCertificate succeeds and QR login skips PIN.
			acceptQrCertificate: options.acceptQrCertificate ?? false,
			// When true, the first Talk RPC after V3 login answers
			// MUST_REFRESH_V3_TOKEN once, to exercise token refresh.
			forceRefreshOnce: options.forceRefreshOnce ?? false,
			log: options.log ?? false,
			default: options.default ?? "mock",
			defaults: { ...(options.defaults ?? {}) },
			upstream: options.upstream ? { ...options.upstream } : undefined,
			typed: options.typed ?? true,
		};
		this.legyKeys = generateLegyKeyPair();
		// RSA keypair for email-login credentials (getRSAKeyInfo).
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
		this.rsaKeys = {
			publicKey: rsa.publicKey,
			privateKey: rsa.privateKey,
			jwk: rsa.publicKey.export({ format: "jwk" }),
		};
		this.reset();
		this.http = createServer((req, res) => {
			this.#handle(req, res).catch((err) => {
				if (this.options.log) console.error("[legy-mock-proxy]", err);
				if (!res.headersSent && !res.destroyed) {
					res.writeHead(500, { "content-type": "text/plain" });
				}
				if (!res.destroyed && !res.writableEnded) res.end("mock internal error\n");
			});
		});
	}

	/** @returns {void} */
	reset() {
		// Held QR/PIN checks from before the reset must not leak:
		// release them with a Timeout exception (the session they
		// were polling no longer exists).
		if (this.state?.qrLogin) {
			this.#releaseQrWaiters("qr", this.#qrTimeoutResult("checkQrCodeVerified"));
			this.#releaseQrWaiters("pin", this.#qrTimeoutResult("checkPinCodeVerified"));
		}
		const seed = seedState();
		this.state = {
			...seed,
			tokens: new Map(),
			refreshTokens: new Map(),
			sessions: new Map(), // authSessionId -> { pinCode, nonce, verified }
			certificates: new Set(),
			operations: [],
			revision: 1,
			messageSeq: 4000000000000000000n,
			obsObjects: new Map(), // oid -> { data, contentType, params }
			obsSeq: 0,
			// E2EE: self keypair (keyId 1, issued via email keychain) plus
			// keys registered by clients; friend keypairs for negotiation.
			selfE2EEKeys: [{ keyId: 1, ...generateE2EEKeyPair(), createdTime: Date.now() }],
			friendE2EEKeys: new Map(
				seed.friends.map((f) => [f.mid, { keyId: 1, ...generateE2EEKeyPair() }]),
			),
			e2eeSeededFor: new Set(),
			verifiers: new Map(), // verifier -> { email, e2eePublicKey }
			forceRefreshArmed: this.options.forceRefreshOnce,
			requestLog: [],
			// Square event log (fetchMyEvents / FORWARD chat events) and
			// note id sequences. Seed membership becomes
			// NOTIFIED_CREATE_SQUARE_MEMBER / _CHAT_MEMBER bootstrap
			// events, then seed square messages become message events;
			// fetchMyEvents without a syncToken replays from the start
			// so clients can reconstruct joined Squares/SquareChats
			// (getJoinedSquareChats does not work on the real server).
			squareEvents: [],
			squareEventSeq: 0,
			noteSeq: 100,
			noteCommentSeq: 100,
			albumSeq: 2000,
			albumPhotoSeq: 10000,
			channelTokens: new Set(),
			liffShares: [], // LIFF sendMessages/share mock records
			encryptedAccessTokens: new Map(), // token -> entry (never logged)
			encryptedAccessTokenIssueCount: 0,
			encryptedAccessTokenTtlSeconds: DEFAULT_ENCRYPTED_ACCESS_TOKEN_TTL_SECONDS,
			// 1:1 chat mute by peer mid (getNotificationSettings).
			notificationSettings: new Map(),
			ticketSeq: 1,
			// createSquare mids start clear of the seed ranges
			// (squares s..c8-cc, chats m..190-195, members p..190+).
			squareSeq: 1000,
			squareChatSeq: 1000,
			squareMemberSeq: 400,
			// checkJoinCode-issued joinTokens: token -> squareMid.
			// Single-use: joinSquare consumes the token it accepts.
			joinTokens: new Map(),
			joinTokenSeq: 0,
			// Announcements by chatMid (Talk group/room + SquareChat
			// share the map; mids do not collide). Seeded below with
			// one Talk group + one SquareChat announcement.
			announcements: new Map(),
			announcementSeq: 0,
			qrLogin: defaultQrLoginControl(),
		};
		// Announcement seed: announce one existing seed message in
		// the Talk group and in the main SquareChat, so banner/list
		// display is exercisable without a create first.
		const seedTalkMessage = seed.messages.find(
			(m) => m.toType === 2 && m.text === "グループトークのモックです",
		);
		if (seedTalkMessage) {
			this.state.announcements.set(seedTalkMessage.to, [{
				seq: ++this.state.announcementSeq,
				type: 0, // MESSAGE
				text: seedTalkMessage.text,
				creatorMid: seedTalkMessage.from,
				createdTime: seedTalkMessage.createdTime,
			}]);
		}
		const seedSquareMessage = seed.squareMessages.find(
			(m) => m.text === "スクエアのメイン雑談です。よろしく！",
		);
		if (seedSquareMessage) {
			this.state.announcements.set(seedSquareMessage.to, [{
				seq: ++this.state.announcementSeq,
				type: 0, // TEXT_MESSAGE
				text: seedSquareMessage.text,
				creatorMid: seedSquareMessage.from,
				createdTime: seedSquareMessage.createdTime,
				messageId: seedSquareMessage.id,
				senderMid: seedSquareMessage.from,
			}]);
		}
		// Bootstrap only for Squares/chats self has joined: the
		// joinable seed Square must not reconstruct as joined.
		for (const sq of this.#joinedSquares()) {
			this.#pushSquareEvent({
				type: 15, // NOTIFIED_CREATE_SQUARE_MEMBER
				squareMid: sq.mid,
				createdTime: Number(sq.createdAt),
			});
		}
		for (const chat of this.#joinedSquareChats()) {
			this.#pushSquareEvent({
				type: 16, // NOTIFIED_CREATE_SQUARE_CHAT_MEMBER
				squareChatMid: chat.squareChatMid,
				squareMid: chat.squareMid,
			});
		}
		for (const bot of seed.squareBots) {
			// Bot membership is learned from NOTIFIED_ADD_BOT (bots are
			// not SquareMembers, so no create-member event carries
			// them); replay it before the bot's seed message.
			this.#pushSquareEvent({
				type: 33, // NOTIFIED_ADD_BOT
				squareChatMid: bot.squareChatMid,
				botMid: bot.botMid,
				botDisplayName: bot.displayName,
			});
		}
		for (const m of seed.squareMessages) {
			this.#pushSquareEvent({
				type: this.#isSelfSquareMember(m.from) ? 1 : 0, // SEND / RECEIVE
				squareChatMid: m.to,
				message: m,
				createdTime: m.createdTime,
			});
		}
		// Seed OBS objects referenced by seed messages.
		this.state.obsObjects.set("mock-image-1", {
			data: PNG_1PX,
			contentType: "image/png",
			params: { type: "image", name: "mock-image.png" },
		});
		this.state.obsObjects.set("mock-square-image-1", {
			data: PNG_1PX,
			contentType: "image/png",
			params: { type: "image", name: "mock-square-image.png" },
			path: "/r/g2/m/seed",
		});
		// Seed OBS objects referenced by seed album media. Not in
		// SEED_OBS_OIDS: album download must prove the channel token.
		for (const album of seed.albums) {
			for (const photo of album.photos) {
				this.state.obsObjects.set(photo.oid, {
					data: PNG_1PX,
					contentType: "image/png",
					params: { type: "image", name: `${photo.oid}.png` },
					path: `/r/album/${photo.sid}/${photo.oid}`,
				});
			}
		}
		this.state.obsObjects.set("mock-file-1", {
			data: Buffer.from("legy-mock-proxy file content\n"),
			contentType: "text/plain",
			params: { type: "file", name: "mock-note.txt" },
		});
	}

	/** @param {number} [port] @param {string} [host] @returns {Promise<LegyMock>} */
	listen(port = 0, host = "127.0.0.1") {
		return new Promise((resolve) => {
			this.http.listen(port, host, () => {
				const addr = this.http.address();
				this.port = typeof addr === "object" && addr ? addr.port : port;
				this.host = host;
				this.baseUrl = `http://${host}:${this.port}`;
				resolve(this);
			});
		});
	}

	/** @returns {Promise<void>} */
	close() {
		if (this.state?.qrLogin) {
			this.#releaseQrWaiters("qr", this.#qrTimeoutResult("checkQrCodeVerified"));
			this.#releaseQrWaiters("pin", this.#qrTimeoutResult("checkPinCodeVerified"));
		}
		return new Promise((resolve) => {
			this.http.closeAllConnections?.();
			this.http.close(() => resolve());
		});
	}

	/**
	 * Register an RPC handler. Key is "service.method" (exact),
	 * "service.*" (whole service), or "*" (every RPC); the service
	 * comes from the request path (see SERVICE_PATHS/serviceForPath).
	 * Multiple handlers may match one RPC: they chain in registration
	 * order, each advancing with ctx.next() (returning undefined also
	 * advances). Handlers survive reset(). Returns an unsubscribe
	 * function for this registration.
	 * @param {string} key @param {RpcHandler} handler
	 * @returns {() => void}
	 */
	on(key, handler) {
		assertHandlerKey(key);
		if (typeof handler !== "function") {
			throw new TypeError("mock.on: handler must be a function");
		}
		const entry = { key, handler };
		this.#rpcHandlers.push(entry);
		return () => {
			const index = this.#rpcHandlers.indexOf(entry);
			if (index !== -1) this.#rpcHandlers.splice(index, 1);
		};
	}

	/**
	 * Remove one registration of `handler` under `key` (the earliest
	 * when the same pair was registered more than once). Returns
	 * whether anything was removed.
	 * @param {string} key @param {RpcHandler} handler @returns {boolean}
	 */
	off(key, handler) {
		const index = this.#rpcHandlers.findIndex(
			(entry) => entry.key === key && entry.handler === handler,
		);
		if (index === -1) return false;
		this.#rpcHandlers.splice(index, 1);
		return true;
	}

	// ---------- helpers ----------

	/** @param {Record<string, any>} entry */
	#log(entry) {
		this.state.requestLog.push({ at: Date.now(), ...entry });
		// Cap is generous: long QA sessions (reloads, blocked-RPC phases)
		// count RPCs from this log, and truncation silently breaks counts.
		if (this.state.requestLog.length > 5000) this.state.requestLog.shift();
		if (this.options.log) console.log("[legy-mock-proxy]", JSON.stringify(entry));
	}

	/** Like #log but returns the stored entry so a held QR/PIN check
	 * can record its outcome (approved / timeout / aborted) in place.
	 * @param {Record<string, any>} entry @returns {Record<string, any>} */
	#logEntry(entry) {
		const stored = { at: Date.now(), ...entry };
		this.state.requestLog.push(stored);
		if (this.state.requestLog.length > 5000) this.state.requestLog.shift();
		if (this.options.log) console.log("[legy-mock-proxy]", JSON.stringify(stored));
		return stored;
	}

	// ---------- QR login control ----------

	/** @returns {RpcResult} */
	#qrVerifiedResult() {
		return { fields: [[12, 0, [[2, 1, true]]]] };
	}

	/** Timeout exception for an expired poll. linejs keeps polling
	 * while the error message matches /Timeout|status=408|status=410/
	 * and gives up (TimeoutError) at longPollingMaxCount, so the
	 * reason carries both markers.
	 * @param {string} name @returns {RpcResult} */
	#qrTimeoutResult(name) {
		return { exception: [408, `mock: ${name} Timeout status=408 (QR login expired)`] };
	}

	/** Public summary of the QR login control (admin API / state).
	 * @returns {Record<string, any>} */
	#qrLoginSummary() {
		const q = this.state.qrLogin;
		return {
			mode: q.mode,
			pinMode: q.pinMode,
			longPollingMaxCount: q.longPollingMaxCount,
			longPollingIntervalSec: q.longPollingIntervalSec,
			pending: { qr: q.pendingQr.size, pin: q.pendingPin.size },
			armed: { qr: q.armedQr, pin: q.armedPin },
			counts: { ...q.counts },
		};
	}

	/** Resolve every held waiter of one kind; returns how many.
	 * @param {"qr" | "pin"} kind @param {RpcResult} result @returns {number} */
	#releaseQrWaiters(kind, result) {
		const pending = kind === "qr"
			? this.state.qrLogin.pendingQr
			: this.state.qrLogin.pendingPin;
		let released = 0;
		for (const waiter of [...pending]) {
			if (waiter.settle(result)) released++;
		}
		return released;
	}

	/** Approve QR and/or PIN login: release held checks, or arm the
	 * next check when none is held yet (approve-before-poll race).
	 * @param {"qr" | "pin" | "both"} target
	 * @returns {{ released: { qr: number, pin: number } }} */
	approveQrLogin(target = "both") {
		const q = this.state.qrLogin;
		const released = { qr: 0, pin: 0 };
		if (target === "qr" || target === "both") {
			released.qr = this.#releaseQrWaiters("qr", this.#qrVerifiedResult());
			if (released.qr === 0) q.armedQr = true;
		}
		if (target === "pin" || target === "both") {
			released.pin = this.#releaseQrWaiters("pin", this.#qrVerifiedResult());
			if (released.pin === 0) q.armedPin = true;
		}
		return { released };
	}

	/** Apply a QR login control update (admin API). Switching a kind
	 * to "immediate" releases its held checks as approved, to
	 * "expired" as Timeout; an explicit mode also clears its armed
	 * approval so the new mode is deterministic. null restores the
	 * default for that field. Throws on invalid input.
	 * @param {Record<string, any>} input @returns {Record<string, any>} */
	setQrLoginControl(input) {
		const q = this.state.qrLogin;
		const checkMode = (value, field) => {
			if (value === undefined) return undefined;
			if (value === null) return "immediate";
			if (!QR_LOGIN_MODES.includes(value)) {
				throw new Error(`${field} must be one of ${QR_LOGIN_MODES.join("/")} or null`);
			}
			return value;
		};
		const mode = checkMode(input.mode, "mode");
		const pinMode = checkMode(input.pinMode, "pinMode");
		let maxCount;
		if (input.longPollingMaxCount !== undefined) {
			if (input.longPollingMaxCount === null) {
				maxCount = DEFAULT_QR_LONG_POLLING_MAX_COUNT;
			} else if (Number.isInteger(input.longPollingMaxCount)
				&& input.longPollingMaxCount >= 1 && input.longPollingMaxCount <= 1000) {
				maxCount = input.longPollingMaxCount;
			} else {
				throw new Error("longPollingMaxCount must be an integer 1..1000 or null");
			}
		}
		let intervalSec;
		if (input.longPollingIntervalSec !== undefined) {
			if (input.longPollingIntervalSec === null) {
				intervalSec = DEFAULT_QR_LONG_POLLING_INTERVAL_SEC;
			} else if (typeof input.longPollingIntervalSec === "number"
				&& Number.isFinite(input.longPollingIntervalSec)
				&& input.longPollingIntervalSec >= 0 && input.longPollingIntervalSec <= 3600) {
				intervalSec = input.longPollingIntervalSec;
			} else {
				throw new Error("longPollingIntervalSec must be a number 0..3600 or null");
			}
		}
		if (maxCount !== undefined) q.longPollingMaxCount = maxCount;
		if (intervalSec !== undefined) q.longPollingIntervalSec = intervalSec;
		const applyMode = (kind, next) => {
			if (next === undefined) return;
			if (kind === "qr") { q.mode = next; q.armedQr = false; }
			else { q.pinMode = next; q.armedPin = false; }
			if (next === "immediate") {
				this.#releaseQrWaiters(kind, this.#qrVerifiedResult());
			} else if (next === "expired") {
				this.#releaseQrWaiters(kind, this.#qrTimeoutResult(
					kind === "qr" ? "checkQrCodeVerified" : "checkPinCodeVerified",
				));
			}
		};
		applyMode("qr", mode);
		applyMode("pin", pinMode);
		return this.#qrLoginSummary();
	}

	/** checkQrCodeVerified / checkPinCodeVerified under the control:
	 * immediate (or armed) approves at once, expired answers a
	 * Timeout exception, manual holds until approve / mode switch /
	 * reset / client abort. An abort removes the waiter (no leak)
	 * and marks the request-log entry aborted.
	 * @param {"qr" | "pin"} kind
	 * @param {{ signal?: AbortSignal, logEntry?: Record<string, any> }} [ctx]
	 * @returns {Promise<RpcResult & { aborted?: boolean }>} */
	async #checkQrLogin(kind, ctx = {}) {
		const q = this.state.qrLogin;
		const name = kind === "qr" ? "checkQrCodeVerified" : "checkPinCodeVerified";
		q.counts[name]++;
		const mode = kind === "qr" ? q.mode : q.pinMode;
		if (ctx.logEntry) {
			ctx.logEntry.qrLoginMode = mode;
			ctx.logEntry.pending = mode === "manual";
		}
		const finish = (result, outcome) => {
			if (ctx.logEntry) {
				ctx.logEntry.pending = false;
				ctx.logEntry.outcome = outcome;
				if (result.exception) ctx.logEntry.exception = result.exception[1];
			}
			return result;
		};
		if (mode === "expired") return finish(this.#qrTimeoutResult(name), "timeout");
		if (mode === "immediate") return finish(this.#qrVerifiedResult(), "immediate");
		// manual
		const armed = kind === "qr" ? q.armedQr : q.armedPin;
		if (armed) {
			if (kind === "qr") q.armedQr = false;
			else q.armedPin = false;
			return finish(this.#qrVerifiedResult(), "approved");
		}
		if (ctx.signal?.aborted) {
			q.counts.aborted++;
			if (ctx.logEntry) ctx.logEntry.aborted = true;
			return finish({ aborted: true }, "aborted");
		}
		return new Promise((resolve) => {
			const pending = kind === "qr" ? q.pendingQr : q.pendingPin;
			const waiter = {
				settled: false,
				/** @param {RpcResult & { aborted?: boolean }} result */
				settle: (result) => {
					if (waiter.settled) return false;
					waiter.settled = true;
					pending.delete(waiter);
					ctx.signal?.removeEventListener("abort", onAbort);
					const outcome = result.aborted
						? "aborted"
						: result.exception ? "timeout" : "approved";
					resolve(finish(result, outcome));
					return true;
				},
			};
			const onAbort = () => {
				if (waiter.settled) return;
				q.counts.aborted++;
				if (ctx.logEntry) ctx.logEntry.aborted = true;
				waiter.settle({ aborted: true });
			};
			pending.add(waiter);
			ctx.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/**
	 * Argument summary merged into the requestLog RPC entry, for QA
	 * assertions that need more than the method name (DB-cache QA:
	 * fetchMyEvents must carry a syncToken after bootstrap;
	 * getPreviousMessagesV2WithRequest per chat). Values only, never
	 * tokens: syncToken presence is a boolean.
	 * @param {string} name @param {any} args @returns {Record<string, any>}
	 */
	#rpcLogSummary(name, args) {
		if (name === "fetchMyEvents") {
			const req = args?.[1] ?? {};
			return { hasSyncToken: Boolean(req[4] ?? req[2]) };
		}
		if (name === "getPreviousMessagesV2WithRequest") {
			const req = args?.[2] ?? {};
			return { chatMid: req[1], count: req[3] };
		}
		if (name === "getSquareBot") {
			// GetSquareBotRequest.botMid is field 1 of the req struct.
			return { botMid: args?.[1]?.[1] };
		}
		if (name === "getChats") {
			// Batch-size evidence for detail-refresh QA: a TTL expiry
			// must arrive as a few 100-chat batches, not one request
			// per chat. Mock mids only, no tokens.
			const chatMids = args?.[1]?.[1] ?? [];
			return { chatMidCount: chatMids.length, chatMids: [...chatMids] };
		}
		if (name === "getContacts" || name === "getContactsV2" || name === "getContactsV3") {
			// Mock mids only, no tokens: QA checks the argument mids
			// themselves (u... only, never p... square members).
			// getContactsV3 targets are structs { 1: mid, ... }.
			const raw = args?.[2] ?? args?.[1]?.[1] ?? [];
			const mids = (Array.isArray(raw) ? raw : []).map((m) =>
				typeof m === "string" ? m : m?.[1],
			);
			return { contactMidCount: mids.length, contactMids: [...mids] };
		}
		if (name === "sendMessage") {
			// contentMetadata keys only (CSSTKID form QA); values are
			// sticker ids, but keys suffice and avoid logging bodies.
			const meta = args?.[2]?.[18] ?? {};
			return { contentMetadataKeys: Object.keys(meta) };
		}
		if (name === "getNotificationSettings") {
			const chatMids = args?.[1]?.[1] ?? [];
			return { chatMidCount: chatMids.length, chatMids: [...chatMids] };
		}
		if (name === "generateUserTicket") {
			return { expirationTime: args?.[3], maxUseCount: args?.[4] };
		}
		if (name === "findContactBySearchIdOrTicketV3") {
			// Mock searchId / ticket values only, for QA assertions
			// on which union branch the client sent.
			const identifier = args?.[1]?.[1] ?? {};
			return identifier[1] !== undefined
				? { searchId: identifier[1] }
				: { ticket: identifier[2] };
		}
		if (name === "addFriendByMid") {
			// trackingMeta union fid (3 bySearchId / 4 byUserTicket)
			// and its hint, so QA can verify the provenance the
			// client sent. Mock values only.
			const req = args?.[1] ?? {};
			const meta = req[3]?.[2] ?? {};
			const fid = Object.keys(meta)[0];
			return {
				userMid: req[2],
				reference: req[3]?.[1],
				trackingMetaFid: fid === undefined ? undefined : Number(fid),
				trackingMetaHint: fid === undefined ? undefined : meta[fid]?.[1],
			};
		}
		return {};
	}

	/** @returns {string} */
	#nextMessageId() {
		return String(this.state.messageSeq++);
	}

	/** @param {string} mid @returns {MockChat | undefined} */
	#chatOf(mid) {
		return this.state.chats.find((c) => c.chatMid === mid);
	}

	/** @param {string} chatMid @returns {MockMessage[]} */
	#messagesIn(chatMid) {
		return this.state.messages
			.filter((m) =>
				m.toType === 0
					? (m.from === chatMid && m.to === SELF_MID) || (m.from === SELF_MID && m.to === chatMid)
					: m.to === chatMid,
			)
			.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
	}

	/** @param {Omit<MockOperation, "revision" | "createdTime">} op @returns {MockOperation} */
	#pushOperation(op) {
		const revision = ++this.state.revision;
		const operation = { revision, createdTime: Date.now(), ...op };
		this.state.operations.push(operation);
		return operation;
	}

	/** @param {MockMessage} message @param {number} opType @returns {MockMessage} */
	#addMessage(message, opType) {
		this.state.messages.push(message);
		this.#pushOperation({
			type: opType,
			param1: message.toType === 0 ? (message.from === SELF_MID ? message.to : message.from) : message.to,
			param2: message.id,
			// Snapshot so a later unsend does not rewrite the
			// original receive operation (body cleared on the wire).
			message: {
				...message,
				contentMetadata: { ...(message.contentMetadata ?? {}) },
				reactions: (message.reactions ?? []).map((r) => ({ ...r })),
			},
		});
		return message;
	}

	/** Chat mid a Talk message belongs to (1:1 = the peer mid).
	 * @param {MockMessage} m @returns {string} */
	#talkChatMidOf(m) {
		return m.toType === 0 ? (m.from === SELF_MID ? m.to : m.from) : m.to;
	}

	/**
	 * Push a Talk reaction operation in the real wire format (APK
	 * 26.18.2 is8/m4 139 / is8/l2 140, parser ms8/b$a):
	 * param1 = messageId, param2 = JSON {"chatMid", "curr"?}
	 * (curr absent = cancelled; curr.predefinedReactionType = int,
	 * curr.paidReactionType = {productId, emojiId, resourceType:
	 * "STATIC"|"ANIMATION", version}), param3 = reactor mid (140
	 * only; 139 is own).
	 * @param {MockMessage} m @param {string} actorMid
	 * @param {object | null} curr
	 * @returns {MockOperation}
	 */
	#pushTalkReaction(m, actorMid, curr) {
		const own = actorMid === SELF_MID;
		return this.#pushOperation({
			type: own ? 139 : 140, // SEND_REACTION / NOTIFIED_SEND_REACTION
			param1: m.id,
			param2: JSON.stringify({
				chatMid: this.#talkChatMidOf(m),
				...(curr ? { curr } : {}),
			}),
			param3: own ? undefined : actorMid,
		});
	}

	/**
	 * Inject a Talk reaction from another user (admin API / tests):
	 * mutates the stored message's reactions (mid-keyed replace, so
	 * history fetches agree) and pushes NOTIFIED_SEND_REACTION
	 * (140) -- or SEND_REACTION (139) when from = self.
	 * @param {{ from?: string, to?: string, messageId?: string,
	 *   reactionType?: number | string, paid?: { productId: string,
	 *   emojiId: string, resourceType?: number | string,
	 *   version?: number }, cancel?: boolean }} [input]
	 *   from = reactor mid (default: the peer / first other member),
	 *   to = chatMid (default: chat of the latest message),
	 *   messageId = target (default: latest in chat),
	 *   reactionType = MessageReactionType number or name
	 *   (default "LOVE"; 1/"UNDO"/0 or cancel:true removes),
	 *   paid = PaidReaction instead of a predefined type.
	 * @returns {{ chatMid: string, messageId: string, from: string,
	 *   revision: number }}
	 */
	injectReaction({ from, to, messageId, reactionType = "LOVE", paid, cancel } = {}) {
		let message;
		if (messageId) {
			message = this.state.messages.find((m) => m.id === String(messageId));
		} else if (to) {
			message = this.#messagesIn(to).at(-1);
		} else {
			message = this.state.messages.at(-1);
		}
		if (!message) throw new Error("inject-reaction: no target message");
		const chatMid = this.#talkChatMidOf(message);
		let actorMid = from;
		if (!actorMid) {
			const chat = this.#chatOf(chatMid);
			actorMid = chat?.memberMids?.find((m) => m !== SELF_MID)
				?? (message.from !== SELF_MID ? message.from : this.state.friends[0].mid);
		}
		const typeNum = typeof reactionType === "number"
			? reactionType
			: { ALL: 0, UNDO: 1, NICE: 2, LOVE: 3, FUN: 4, AMAZING: 5, SAD: 6, OMG: 7 }[reactionType];
		if (!paid && typeNum === undefined) {
			throw new Error(`inject-reaction: unknown reactionType ${reactionType}`);
		}
		const removing = cancel || (!paid && typeNum <= 1);
		message.reactions = (message.reactions ?? []).filter(
			(r) => r.fromUserMid !== actorMid,
		);
		let curr = null;
		if (!removing && paid) {
			const resourceType = paid.resourceType === "ANIMATION" || paid.resourceType === 2
				? 2
				: 1;
			message.reactions.push({
				fromUserMid: actorMid,
				atMillis: Date.now(),
				reactionType: 0,
				paidReactionType: {
					productId: String(paid.productId),
					emojiId: String(paid.emojiId),
					resourceType,
					version: Number(paid.version ?? 1),
				},
			});
			curr = {
				paidReactionType: {
					productId: String(paid.productId),
					emojiId: String(paid.emojiId),
					resourceType: resourceType === 2 ? "ANIMATION" : "STATIC",
					version: Number(paid.version ?? 1),
				},
			};
		} else if (!removing) {
			message.reactions.push({
				fromUserMid: actorMid,
				atMillis: Date.now(),
				reactionType: typeNum,
			});
			curr = { predefinedReactionType: typeNum };
		}
		const op = this.#pushTalkReaction(message, actorMid, curr);
		return { chatMid, messageId: message.id, from: actorMid, revision: op.revision };
	}

	/** Inject an incoming message (admin API / tests). */
	/** @param {{ from?: string, to?: string, text?: string, contentType?: number,
	 *   contentMetadata?: Record<string, string>, e2ee?: boolean }} input
	 * @returns {MockMessage} */
	injectMessage({ from, to, text, contentType = 0, contentMetadata = {}, e2ee = false }) {
		const fromMid = from ?? this.state.friends[0].mid;
		const toMid = to ?? SELF_MID;
		const toType = toMid.startsWith("c") ? 2 : 0;
		const message = {
			id: this.#nextMessageId(),
			from: fromMid,
			to: toMid,
			toType,
			createdTime: Date.now(),
			text,
			contentType,
			contentMetadata,
			readCount: 0,
			reactions: [],
		};
		if (e2ee) {
			const chunks = this.#encryptForSelf(fromMid, text ?? "");
			if (!chunks) throw new Error("no self E2EE key registered yet; login first");
			message.text = undefined;
			message.chunks = chunks;
			message.contentMetadata = { e2eeVersion: "2", contentType: "0", e2eeMark: "2" };
		}
		return this.#addMessage(message, 26); // RECEIVE_MESSAGE
	}

/**
	 * Inject an unsend (admin API / tests): mark the message unsent
	 * and push DESTROY (Talk 65) / NOTIFIED_DESTROY_MESSAGE
	 * (Square 5). The message stays in state; history returns it
	 * body-cleared (Square: state=UNSENT), like the real server.
	 * @param {{ to?: string, messageId?: string, square?: boolean }} [input]
	 *   to = chatMid / squareChatMid (default: chat of the latest
	 *   message), messageId = target (default: latest in chat),
	 *   square = target a Square chat (implied by an m/t `to`)
	 * @returns {{ chatMid: string, messageId: string, square: boolean }}
	 */
	injectUnsend({ to, messageId, square } = {}) {
		const isSquare = square ?? Boolean(to && (to.startsWith("m") || to.startsWith("t")));
		if (isSquare) {
			const message = messageId
				? this.state.squareMessages.find((m) => m.id === String(messageId))
				: this.#squareMessagesIn(to ?? this.state.squareChats[0]?.squareChatMid).at(-1);
			if (!message) throw new Error("inject-unsend: no target square message");
			message.unsent = true;
			this.#pushSquareEvent({
				type: 5, // NOTIFIED_DESTROY_MESSAGE
				squareChatMid: message.to,
				messageId: message.id,
			});
			return { chatMid: message.to, messageId: message.id, square: true };
		}
		const message = messageId
			? this.state.messages.find((m) => m.id === String(messageId))
			: to
				? this.#messagesIn(to).at(-1)
				: this.state.messages.at(-1);
		if (!message) throw new Error("inject-unsend: no target message");
		message.unsent = true;
		const chatMid = this.#talkChatMidOf(message);
		this.#pushOperation({
			type: 65, // NOTIFIED_DESTROY_MESSAGE
			param1: chatMid,
			param2: message.id,
		});
		return { chatMid, messageId: message.id, square: false };
	}

	// ---------- Square state helpers ----------

	/** @param {string} mid @returns {MockSquareChat | undefined} */
	#squareChatOf(mid) {
		return this.state.squareChats.find((c) => c.squareChatMid === mid);
	}

	/** @param {string} mid @returns {MockSquare | undefined} */
	#squareOf(mid) {
		return this.state.squares.find((sq) => sq.mid === mid);
	}

	/** @param {string} mid @returns {MockSquareMember | undefined} */
	#squareMemberOf(mid) {
		return this.state.squareMembers.find((m) => m.squareMemberMid === mid);
	}

	/** @param {string} mid @returns {MockSquareBot | undefined} */
	#squareBotOf(mid) {
		return this.state.squareBots.find((b) => b.botMid === mid);
	}

	/** Sender display name for square events/status: member or bot.
	 * @param {string} mid @returns {string | undefined} */
	#senderDisplayName(mid) {
		return this.#squareMemberOf(mid)?.displayName ?? this.#squareBotOf(mid)?.displayName;
	}

	/** @param {string} mid @returns {boolean} */
	#isSelfSquareMember(mid) {
		return this.#squareMemberOf(mid)?.userMid === SELF_MID;
	}

	/** @param {string} squareMid @returns {MockSquareMember | undefined} */
	#selfSquareMember(squareMid) {
		return this.state.squareMembers.find(
			(m) => m.squareMid === squareMid && m.userMid === SELF_MID,
		);
	}

	/** @param {string} chatMid @returns {MockMessage[]} */
	#squareMessagesIn(chatMid) {
		return this.state.squareMessages
			.filter((m) => m.to === chatMid)
			.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
	}

	/** @param {string} chatMid @returns {number} */
	#squareUnreadCount(chatMid) {
		return this.#squareMessagesIn(chatMid).filter(
			(m) => !this.#isSelfSquareMember(m.from) && !m.readBySelf,
		).length;
	}

	/** @param {Omit<MockSquareEvent, "seq" | "createdTime"> & { createdTime?: number }} ev @returns {MockSquareEvent} */
	#pushSquareEvent(ev) {
		const seq = ++this.state.squareEventSeq;
		const chat = this.#squareChatOf(ev.squareChatMid);
		const event = {
			seq,
			createdTime: ev.createdTime ?? Date.now(),
			squareMid: ev.squareMid ?? chat?.squareMid,
			senderDisplayName:
				ev.senderDisplayName ??
				(ev.message ? this.#senderDisplayName(ev.message.from) : undefined),
			...ev,
			// Snapshot so later react/unsend does not rewrite history events.
			message: ev.message
				? {
						...ev.message,
						contentMetadata: { ...(ev.message.contentMetadata ?? {}) },
						reactions: (ev.message.reactions ?? []).map((r) => ({ ...r })),
					}
				: undefined,
		};
		this.state.squareEvents.push(event);
		return event;
	}

	/** @param {MockMessage} message @param {number} eventType @returns {MockMessage} */
	#addSquareMessage(message, eventType) {
		this.state.squareMessages.push(message);
		this.#pushSquareEvent({
			type: eventType,
			squareChatMid: message.to,
			messageId: message.id,
			message,
		});
		return message;
	}

	/** Inject an incoming square message (admin API / tests). */
	/** @param {{ from?: string, to?: string, text?: string, contentType?: number,
	 *   contentMetadata?: Record<string, string> }} [input]
	 * @returns {MockMessage} */
	injectSquareMessage({ from, to, text, contentType = 0, contentMetadata = {} } = {}) {
		const chatMid = to ?? this.state.squareChats[0]?.squareChatMid;
		const chat = this.#squareChatOf(chatMid);
		if (!chat) throw new Error(`unknown squareChatMid: ${chatMid}`);
		let fromMid = from;
		if (!fromMid) {
			fromMid = chat.memberMids.find((m) => !this.#isSelfSquareMember(m));
		} else if (fromMid.startsWith("u")) {
			// Accept a user mid and map it to that user's square member.
			fromMid =
				this.state.squareMembers.find(
					(m) => m.squareMid === chat.squareMid && m.userMid === fromMid,
				)?.squareMemberMid ?? fromMid;
		}
		const message = {
			id: this.#nextMessageId(),
			from: fromMid,
			to: chatMid,
			toType: 4, // SQUARE_CHAT
			createdTime: Date.now(),
			text,
			contentType,
			contentMetadata,
			readCount: 0,
			reactions: [],
			readBySelf: false,
		};
		return this.#addSquareMessage(message, 0); // RECEIVE_MESSAGE
	}

	/**
	 * Inject a Square read receipt (admin API / tests): a member other
	 * than self marks messages up to messageId as read. Pushes a
	 * NOTIFIED_MARK_AS_READ event (type 6) and bumps readCount of the
	 * messages it covers (once per reader).
	 * @param {{ from?: string, to?: string, messageId?: string }} [input]
	 *   from = reader squareMemberMid or user mid (default: first other
	 *   member), to = squareChatMid (default: first chat),
	 *   messageId = read up to here (default: latest message in chat)
	 * @returns {{ squareChatMid: string, sMemberMid: string, messageId: string }}
	 */
	injectSquareRead({ from, to, messageId } = {}) {
		const chatMid = to ?? this.state.squareChats[0]?.squareChatMid;
		const chat = this.#squareChatOf(chatMid);
		if (!chat) throw new Error(`unknown squareChatMid: ${chatMid}`);
		let readerMid = from;
		if (!readerMid) {
			readerMid = chat.memberMids.find((m) => !this.#isSelfSquareMember(m));
		} else if (readerMid.startsWith("u")) {
			readerMid =
				this.state.squareMembers.find(
					(m) => m.squareMid === chat.squareMid && m.userMid === readerMid,
				)?.squareMemberMid ?? readerMid;
		}
		if (!readerMid) throw new Error(`no reader member in square chat: ${chatMid}`);
		const messages = this.#squareMessagesIn(chatMid);
		const upTo = messageId ?? messages.at(-1)?.id;
		if (!upTo) throw new Error(`no messages in square chat: ${chatMid}`);
		for (const m of messages) {
			if (BigInt(m.id) > BigInt(upTo) || m.from === readerMid) continue;
			m.readByMids = m.readByMids ?? [];
			if (!m.readByMids.includes(readerMid)) {
				m.readByMids.push(readerMid);
				m.readCount = (m.readCount ?? 0) + 1;
			}
		}
		this.#pushSquareEvent({
			type: 6, // NOTIFIED_MARK_AS_READ
			squareChatMid: chatMid,
			messageId: upTo,
			sMemberMid: readerMid,
		});
		return { squareChatMid: chatMid, sMemberMid: readerMid, messageId: upTo };
	}

	/**
	 * Inject a Square reaction from another member (admin API /
	 * tests): mutates the stored message's reactions and pushes
	 * NOTIFIED_UPDATE_MESSAGE_STATUS (46, aggregate
	 * SquareMessageReactionStatus -- the sync path) plus
	 * NOTIFICATION_MESSAGE_REACTION (47, notification payload with
	 * reactorName only, no mid). Pass `events` to push a subset,
	 * e.g. [47] alone checks clients do not double-count it.
	 * @param {{ from?: string, to?: string, messageId?: string,
	 *   reactionType?: number | string, cancel?: boolean,
	 *   events?: number[] }} [input]
	 *   from = reactor squareMemberMid or user mid (default: first
	 *   other member), to = squareChatMid (default: first chat),
	 *   messageId = target (default: latest in chat),
	 *   reactionType = number or name (default "LOVE";
	 *   1/"UNDO"/0 or cancel:true removes).
	 * @returns {{ squareChatMid: string, messageId: string,
	 *   from: string, squareEventSeq: number, pushedTypes: number[] }}
	 */
	injectSquareReaction({ from, to, messageId, reactionType = "LOVE", cancel, events } = {}) {
		const chatMid = to ?? this.state.squareChats[0]?.squareChatMid;
		const chat = this.#squareChatOf(chatMid);
		if (!chat) throw new Error(`unknown squareChatMid: ${chatMid}`);
		let reactorMid = from;
		if (!reactorMid) {
			reactorMid = chat.memberMids.find((m) => !this.#isSelfSquareMember(m));
		} else if (reactorMid.startsWith("u")) {
			reactorMid =
				this.state.squareMembers.find(
					(m) => m.squareMid === chat.squareMid && m.userMid === reactorMid,
				)?.squareMemberMid ?? reactorMid;
		}
		if (!reactorMid) throw new Error(`no reactor member in square chat: ${chatMid}`);
		const messages = this.#squareMessagesIn(chatMid);
		const message = messageId
			? messages.find((m) => m.id === String(messageId))
			: messages.at(-1);
		if (!message) throw new Error(`no target message in square chat: ${chatMid}`);
		const typeNum = typeof reactionType === "number"
			? reactionType
			: { ALL: 0, UNDO: 1, NICE: 2, LOVE: 3, FUN: 4, AMAZING: 5, SAD: 6, OMG: 7 }[reactionType];
		if (typeNum === undefined) {
			throw new Error(`inject-square-reaction: unknown reactionType ${reactionType}`);
		}
		const removing = cancel || typeNum <= 1;
		message.reactions = (message.reactions ?? []).filter(
			(r) => r.fromUserMid !== reactorMid,
		);
		if (!removing) {
			message.reactions.push({
				fromUserMid: reactorMid,
				atMillis: Date.now(),
				reactionType: typeNum,
			});
		}
		const types = [...new Set(events ?? [46, 47])];
		for (const type of types) {
			this.#pushSquareEvent({
				type,
				squareChatMid: chatMid,
				squareMid: chat.squareMid,
				messageId: message.id,
				// Snapshot for the 46 status encode (counts/myReaction
				// are derived from it at encode time).
				message,
				reactorName: this.#senderDisplayName(reactorMid),
				reactionType: removing ? 1 : typeNum,
				messageText: message.text,
			});
		}
		return {
			squareChatMid: chatMid,
			messageId: message.id,
			from: reactorMid,
			squareEventSeq: this.state.squareEventSeq,
			pushedTypes: types,
		};
	}

	// ---------- chat-detail event injection ----------
	// Talk detail operations carry no new values (param1 = chatMid
	// only), so injection = mutate the mock state a later getChats /
	// getContacts / getNotificationSettings will return, then push
	// the operation into the sync log. Square detail events carry
	// the new values in the payload; state is mutated to match so
	// refetches (getSquareChat after a type-31 icon signal) agree.

	/**
	 * Push a raw Talk operation (admin API / tests). Covers the
	 * membership ops 123-133, SEND_CHAT_REMOVED (41),
	 * SEND_CHAT_HIDDEN (137), JOIN/LEAVE (60/61),
	 * CHAT_META_SYNC_ALL (138), UPDATE_ROOM (80), ... Params follow
	 * CHAT-DETAIL-EVENTS.md; multiple mids are \x1e-separated
	 * (pass an array to join them).
	 * @param {{ type: number, param1?: string, param2?: string | string[],
	 *   param3?: string | string[] }} input
	 * @returns {MockOperation}
	 */
	injectOperation({ type, param1, param2, param3 }) {
		if (!Number.isInteger(type)) throw new Error("inject-operation: type (number) is required");
		const join = (v) => (Array.isArray(v) ? v.join("\x1e") : v);
		return this.#pushOperation({
			type,
			param1,
			param2: join(param2),
			param3: join(param3),
		});
	}

	/**
	 * Mutate a group/room chat's detail and push UPDATE_CHAT (121,
	 * own change) or NOTIFIED_UPDATE_CHAT (122, default). The next
	 * getChats for this chat returns the new name/icon/pin/mute.
	 * @param {{ chatMid?: string, type?: number, chatName?: string,
	 *   picturePath?: string, notificationDisabled?: boolean,
	 *   favoriteTimestamp?: number, memberMids?: string[],
	 *   inviteeMids?: string[] }} [input]
	 * @returns {{ chatMid: string, revision: number }}
	 */
	injectChatDetail({
		chatMid,
		type = 122,
		chatName,
		picturePath,
		notificationDisabled,
		favoriteTimestamp,
		memberMids,
		inviteeMids,
	} = {}) {
		const chat = chatMid
			? this.#chatOf(chatMid)
			: this.state.chats.find((c) => c.type === 0);
		if (!chat) throw new Error(`unknown chatMid: ${chatMid}`);
		if (chatName !== undefined) chat.chatName = chatName;
		if (picturePath !== undefined) chat.picturePath = picturePath;
		if (notificationDisabled !== undefined) {
			chat.notificationDisabled = notificationDisabled;
		}
		if (favoriteTimestamp !== undefined) {
			chat.favoriteTimestamp = favoriteTimestamp;
		}
		if (memberMids !== undefined) chat.memberMids = [...memberMids];
		if (inviteeMids !== undefined) chat.inviteeMids = [...inviteeMids];
		const op = this.#pushOperation({ type, param1: chat.chatMid });
		return { chatMid: chat.chatMid, revision: op.revision };
	}

	/**
	 * Mutate a 1:1 contact's detail (display name / pin / mute) and
	 * push UPDATE_CONTACT (49). Name and pin are read back through
	 * getContacts (displayNameOverridden / favoriteTime), mute
	 * through getNotificationSettings. param2 is the attribute mask
	 * as a decimal string; its bit meanings are unverified, so the
	 * caller may pass `attributeMask` (default "0").
	 * @param {{ mid?: string, displayName?: string,
	 *   displayNameOverridden?: string, favoriteTime?: number,
	 *   mute?: boolean, attributeMask?: string }} [input]
	 * @returns {{ mid: string, revision: number }}
	 */
	injectContactDetail({
		mid,
		displayName,
		displayNameOverridden,
		favoriteTime,
		mute,
		attributeMask = "0",
	} = {}) {
		const friend = mid
			? this.state.friends.find((f) => f.mid === mid)
			: this.state.friends[0];
		if (!friend) throw new Error(`unknown contact mid: ${mid}`);
		if (displayName !== undefined) friend.displayName = displayName;
		if (displayNameOverridden !== undefined) {
			friend.displayNameOverridden = displayNameOverridden || undefined;
		}
		if (favoriteTime !== undefined) friend.favoriteTime = favoriteTime;
		if (mute !== undefined) {
			this.state.notificationSettings.set(friend.mid, mute);
		}
		const op = this.#pushOperation({
			type: 49, // UPDATE_CONTACT
			param1: friend.mid,
			param2: String(attributeMask),
		});
		return { mid: friend.mid, revision: op.revision };
	}

	/**
	 * Mutate a SquareChat's detail and push the matching Square
	 * events: rename -> 30 + 12, icon -> 31 + 12, memberCount ->
	 * 13, mute -> 14. Pass `events` (array of type numbers) to push
	 * only a subset -- e.g. [31] alone checks the icon refetch path
	 * (the payload carries no hash; getSquareChat returns the new
	 * one), [13] / [14] alone check payload-only updates.
	 * @param {{ squareChatMid?: string, name?: string,
	 *   chatImageObsHash?: string, memberCount?: number,
	 *   muted?: boolean, events?: number[] }} [input]
	 * @returns {{ squareChatMid: string, squareEventSeq: number,
	 *   pushedTypes: number[] }}
	 */
	injectSquareChatDetail({
		squareChatMid,
		name,
		chatImageObsHash,
		memberCount,
		muted,
		events,
	} = {}) {
		const chat = squareChatMid
			? this.#squareChatOf(squareChatMid)
			: this.state.squareChats[0];
		if (!chat) throw new Error(`unknown squareChatMid: ${squareChatMid}`);
		const wanted = [];
		if (name !== undefined) {
			chat.name = name;
			wanted.push(30, 12);
		}
		if (chatImageObsHash !== undefined) {
			chat.chatImageObsHash = chatImageObsHash;
			wanted.push(31, 12);
		}
		if (memberCount !== undefined) {
			chat.memberCountOverride = memberCount;
			wanted.push(13);
		}
		if (muted !== undefined) {
			chat.notificationForMessage = !muted;
			wanted.push(14);
		}
		const types = [...new Set(events ?? wanted)];
		for (const type of types) {
			this.#pushSquareEvent({
				type,
				squareChatMid: chat.squareChatMid,
				squareMid: chat.squareMid,
				memberCount: chat.memberCountOverride,
				notificationForMessage: chat.notificationForMessage,
				updatedChatName: chat.name,
			});
		}
		return {
			squareChatMid: chat.squareChatMid,
			squareEventSeq: this.state.squareEventSeq,
			pushedTypes: types,
		};
	}

	/** @param {string} fromMid @param {string} text @returns {Buffer[] | null} */
	#encryptForSelf(fromMid, text) {
		const friendKey = this.state.friendE2EEKeys.get(fromMid);
		const selfKey = this.state.selfE2EEKeys[this.state.selfE2EEKeys.length - 1];
		if (!friendKey || !selfKey) return null;
		return encryptE2EETextV2({
			from: fromMid,
			to: SELF_MID,
			text,
			senderPrivateKey: friendKey.privateKey,
			senderKeyId: friendKey.keyId,
			receiverPublicKey: selfKey.publicKey,
			receiverKeyId: selfKey.keyId,
		});
	}

	// After a client registers its E2EE key (QR login) or receives the
	// keychain (email login), drop one E2EE message into the first chat so
	// display checks can see linejs decrypt it.
	/** @param {number} receiverKeyId */
	#seedE2EEMessage(receiverKeyId) {
		if (this.state.e2eeSeededFor.has(receiverKeyId)) return;
		this.state.e2eeSeededFor.add(receiverKeyId);
		const from = this.state.friends[0].mid;
		const chunks = this.#encryptForSelf(from, "これはE2EEメッセージ（モック）です");
		if (!chunks) return;
		this.#addMessage(
			{
				id: this.#nextMessageId(),
				from,
				to: SELF_MID,
				toType: 0,
				createdTime: Date.now(),
				contentType: 0,
				contentMetadata: { e2eeVersion: "2", contentType: "0", e2eeMark: "2" },
				chunks,
				readCount: 0,
				reactions: [],
			},
			26,
		);
	}

	// ---------- thrift struct encoders (NestedArray) ----------

	/** @returns {NestedArray} */
	#profileFields() {
		const p = this.state.profile;
		return [
			[11, 1, p.mid],
			[11, 3, p.userid],
			[11, 10, p.phone],
			[11, 11, p.email],
			[11, 12, p.regionCode],
			[11, 20, p.displayName],
			[11, 21, p.phoneticName],
			[11, 24, p.statusMessage],
			[2, 31, p.allowSearchByUserid ?? true],
			[2, 32, p.allowSearchByEmail ?? false],
			// Cleared by PICTURE delete; replaced by OBS talk/p upload.
			[11, 33, p.picturePath],
			[13, 36, [11, 11, p.statusMessageMeta]],
		];
	}

	/**
	 * Contact lookup for getContact / getContacts / V2 / V3: friends
	 * (incl. the official account) plus non-friend contacts, which
	 * resolve only here -- never via getAllContactIds /
	 * getUserFriendIds. Unknown mids stay absent from the response.
	 * @param {string} mid @returns {MockFriend | undefined}
	 */
	#contactOf(mid) {
		const S = this.state;
		return S.friends.find((f) => f.mid === mid)
			?? (S.contacts ?? []).find((f) => f.mid === mid);
	}

	/** @param {MockFriend} f @returns {NestedArray} */
	#contactFields(f) {
		return [
			[11, 1, f.mid],
			[10, 2, 1766000000000],
			[8, 10, f.official ? 8 : 0], // ContactType.PROMOTION_BOT / MID
			// ContactStatus.FRIEND / UNSPECIFIED for non-friend contacts
			[8, 11, f.nonFriend ? 0 : 1],
			[11, 22, f.displayName],
			[11, 26, f.statusMessage],
			[11, 27, f.displayNameOverridden],
			[10, 28, f.favoriteTime],
			[2, 31, true],
			[2, 32, true],
			[11, 37, `/mock/profile/${f.userid}.jpg`],
		];
	}

	/**
	 * GetContactV3Response fields, shared by getContactsV3 and
	 * findContactBySearchIdOrTicketV3. friendDetail (fid 4 union):
	 * 3 notFriend for non-friend contacts, 2 bot for the official
	 * account, 1 user otherwise -- so addFriendByMid's state
	 * transition is visible here too.
	 * @param {MockFriend} f @returns {NestedArray}
	 */
	#contactV3Fields(f) {
		return [
			[11, 1, f.mid],
			[8, 2, f.official ? 2 : 1], // userType BOT / USER
			[
				12,
				3,
				[
					[10, 1, Date.now()],
					[11, 2, f.displayName],
					[11, 3, `/mock/profile/${f.userid}.jpg`],
				],
			],
			[
				12,
				4,
				f.nonFriend
					? [[12, 3, []]] // notFriend (empty struct)
					: f.official
						? [[12, 2, [[10, 1, 1766000000000]]]] // bot
						: [[12, 1, [[10, 1, 1766000000000]]]], // user
			],
		];
	}

	/** @param {MockMessage} m @returns {NestedArray} */
	#messageFields(m) {
		// Seed RICH image URLs carry MOCK_BASE_URL_PLACEHOLDER;
		// substitute this server's baseUrl so they resolve to the
		// /mock/* PNG route (http -- see seed.mjs).
		const meta = {
			...(m.contentMetadata ?? {}),
			...(m.unsent && m.toType !== 4 ? { UNSENT: "true" } : {}),
		};
		for (const key of Object.keys(meta)) {
			if (typeof meta[key] === "string" && meta[key].includes(MOCK_BASE_URL_PLACEHOLDER)) {
				meta[key] = meta[key].replaceAll(
					MOCK_BASE_URL_PLACEHOLDER,
					this.baseUrl ?? "http://127.0.0.1:8917",
				);
			}
		}
		return [
			[11, 1, m.from],
			[11, 2, m.to],
			[8, 3, m.toType],
			[11, 4, m.id],
			[10, 5, m.createdTime],
			[10, 6, m.createdTime],
			// Unsent Talk: history carries contentMetadata
			// UNSENT="true" (real-device confirmed 2026-12-21) with
			// the body still present. Unsent Square (toType 4):
			// state=UNSENT and the body is cleared on the wire.
			[11, 10, m.unsent && m.toType === 4 ? undefined : m.text],
			[2, 14, m.hasContent ?? false],
			[8, 15, m.contentType],
			[13, 18, [11, 11, meta]],
			[3, 19, 0],
			[15, 20, [11, m.chunks]],
			[11, 21, m.relatedMessageId],
			[8, 22, m.messageRelationType],
			[8, 23, m.readCount ?? 0],
			[8, 24, m.relatedMessageServiceCode],
			[
				15,
				27,
				[
					12,
					(m.reactions ?? []).map((r) => [
						[11, 1, r.fromUserMid],
						[10, 2, r.atMillis],
						[12, 3, r.paidReactionType
							? [[12, 2, [
								[11, 1, r.paidReactionType.productId],
								[11, 2, r.paidReactionType.emojiId],
								[8, 3, r.paidReactionType.resourceType ?? 1],
								[10, 4, r.paidReactionType.version ?? 1],
							]]]
							: [[8, 1, r.reactionType]]],
					]),
				],
			],
		];
	}

	/** @param {MockChat} c @returns {NestedArray} */
	#chatFields(c) {
		const extra =
			c.type === 0
				? [
						[
							12,
							1,
							[
								[11, 1, c.creator ?? SELF_MID],
								[2, 2, false], // preventedJoinByTicket
								[11, 3, c.invitationTicket],
								[13, 4, [11, 10, Object.fromEntries(c.memberMids.map((m) => [m, 1766000000000]))]],
								[13, 5, [11, 10, Object.fromEntries((c.inviteeMids ?? []).map((m) => [m, 1766000000000]))]],
								[2, 6, false],
								[2, 7, false],
								[2, 8, false],
								[2, 9, false],
							],
						],
					]
				: [[12, 2, [[11, 1, c.chatMid]]]];
		return [
			[8, 1, c.type],
			[11, 2, c.chatMid],
			[10, 3, c.createdTime],
			[2, 4, c.notificationDisabled ?? false],
			[10, 5, c.favoriteTimestamp ?? 0],
			[11, 6, c.chatName],
			[11, 7, c.picturePath ?? `/mock/chat/${c.chatMid.slice(0, 8)}.jpg`],
			[12, 8, extra],
		];
	}

	/** ChatRoomAnnouncement { 1: announcementSeq, 2: type,
	 * 3: contents { 1: displayFields, 2: text, 3: link,
	 * 4: thumbnail }, 4: creatorMid, 5: createdTime }
	 * (line-26.18.2.thrift).
	 * @param {MockAnnouncement} a @returns {NestedArray} */
	#talkAnnouncementFields(a) {
		return [
			[10, 1, a.seq],
			[8, 2, a.type],
			[12, 3, [
				[8, 1, a.displayFields],
				[11, 2, a.text],
				[11, 3, a.link],
				[11, 4, a.thumbnail],
			]],
			[11, 4, a.creatorMid],
			[10, 5, a.createdTime],
		];
	}

	/** SquareChatAnnouncement { 1: announcementSeq, 2: type,
	 * 3: contents { 1: textMessageAnnouncementContents {
	 * 1: messageId, 2: text, 3: senderSquareMemberMid,
	 * 4: createdAt } }, 4: createdAt, 5: creator }.
	 * @param {MockAnnouncement} a @returns {NestedArray} */
	#squareAnnouncementFields(a) {
		return [
			[10, 1, a.seq],
			[8, 2, a.type],
			[12, 3, [[12, 1, [
				[11, 1, a.messageId],
				[11, 2, a.text],
				[11, 3, a.senderMid],
				[10, 4, a.createdTime],
			]]]],
			[10, 4, a.createdTime],
			[11, 5, a.creatorMid],
		];
	}

	/** @param {MockOperation} op @returns {NestedArray} */
	#operationFields(op) {
		return [
			[10, 1, op.revision],
			[10, 2, op.createdTime],
			[8, 3, op.type],
			[8, 4, op.reqSeq ?? 0],
			[11, 10, op.param1],
			[11, 11, op.param2],
			[11, 12, op.param3],
			[12, 20, op.message ? this.#messageFields(op.message) : undefined],
		];
	}

	// ---------- Square thrift encoders ----------
	// Field ids from linejs packages/types thrift definitions.

	/** @param {MockSquare} sq @returns {NestedArray} */
	#squareFields(sq) {
		// joinMethod { 1: type (0 NONE / 1 APPROVAL / 2 CODE),
		// 2: value { 1: approvalValue { 1: message },
		//            2: codeValue { 1: code } } }.
		// The approval question is shown to applicants, so it is
		// always on the wire; the join code is a management-side
		// secret, so codeValue is only sent when self is a joined
		// ADMIN/CO_ADMIN of the Square (real-server stripping is
		// unverified; the ticket preview must not leak the code).
		const joinMethodType = sq.joinMethodType ?? 0;
		const selfMember = this.#selfSquareMember(sq.mid);
		const canSeeJoinCode = !!selfMember
			&& (selfMember.membershipState ?? 2) === 2
			&& [1, 2].includes(selfMember.role ?? 10);
		/** @type {NestedArray | undefined} */
		const joinMethodValue = joinMethodType === 1 && sq.joinApprovalMessage
			? [[12, 1, [[11, 1, sq.joinApprovalMessage]]]]
			: joinMethodType === 2 && sq.joinCode && canSeeJoinCode
				? [[12, 2, [[11, 1, sq.joinCode]]]]
				: undefined;
		return [
			[11, 1, sq.mid],
			[11, 2, sq.name],
			[11, 3, sq.welcomeMessage],
			[11, 4, sq.profileImageObsHash],
			[11, 5, sq.desc],
			[2, 6, sq.searchable ?? true],
			[8, 7, sq.type ?? 1], // SquareType.OPEN
			[8, 8, sq.categoryId ?? 1],
			[11, 9, sq.invitationURL],
			[10, 10, sq.revision ?? 1],
			[2, 11, sq.ableToUseInvitationTicket ?? true],
			[8, 12, sq.state ?? 0], // SquareState.ALIVE
			[15, 13, [8, []]],
			[12, 14, [
				[8, 1, joinMethodType],
				[12, 2, joinMethodValue],
			]],
			[8, 15, sq.adultOnly ?? 1], // adultOnly BooleanState (default OFF)
			[15, 16, [11, sq.svcTags ?? []]],
			[10, 17, sq.createdAt],
			[2, 18, false],
		];
	}

	/** @param {MockSquareMember} m @returns {NestedArray} */
	#squareMemberFields(m) {
		return [
			[11, 1, m.squareMemberMid],
			[11, 2, m.squareMid],
			[11, 3, m.displayName],
			[11, 4, m.profileImageObsHash],
			[2, 5, m.ableToReceiveMessage ?? true],
			[8, 7, m.membershipState ?? 2], // JOINED
			[8, 8, m.role ?? 10], // MEMBER
			[10, 9, m.revision ?? 1],
			[12, 10, [[10, 1, 0], [2, 2, true]]], // preference
			[11, 11, m.joinMessage],
			[10, 12, m.createdAt],
			[11, 13, m.selfIntroduction],
			[15, 14, [11, m.socialMediaAccountUrls ?? []]],
		];
	}

	/** @param {MockSquareBot} b @returns {NestedArray} */
	#squareBotFields(b) {
		// SquareBot { 1: botMid, 2: active, 3: displayName,
		// 4: profileImageObsHash, 5: iconType, 6: lastModifiedAt,
		// 7: expiredIn }
		return [
			[11, 1, b.botMid],
			[2, 2, b.active ?? true],
			[11, 3, b.displayName],
			[11, 4, b.profileImageObsHash],
			[8, 5, b.iconType ?? 0],
			[10, 6, b.lastModifiedAt],
			[10, 7, b.expiredIn],
		];
	}

	/** @param {MockSquareChat} c @returns {NestedArray} */
	#squareChatFields(c) {
		return [
			[11, 1, c.squareChatMid],
			[11, 2, c.squareMid],
			[8, 3, c.type ?? 1], // OPEN / SQUARE_DEFAULT
			[11, 4, c.name],
			[11, 5, c.chatImageObsHash],
			[10, 6, c.squareChatRevision ?? 1],
			[8, 7, c.maxMemberCount ?? 5000],
			[8, 8, c.state ?? 0], // ALIVE
			[11, 9, c.invitationUrl],
			[
				12,
				10,
				[
					[2, 1, true],
					[2, 2, true],
					[2, 3, true],
				],
			], // messageVisibility
			[8, 11, 2], // ableToSearchMessage = BooleanState.ON
		];
	}

	/** @param {MockSquareChat} chat @param {MockSquareMember} [member] @returns {NestedArray} */
	#squareChatMemberFields(chat, member) {
		const self = member ?? this.#selfSquareMember(chat.squareMid);
		return [
			[11, 1, self?.squareMemberMid],
			[11, 2, chat.squareChatMid],
			[10, 3, 1],
			// SquareChatMembershipState JOINED=1 / LEFT=2
			[8, 4, self && chat.memberMids.includes(self.squareMemberMid) ? 1 : 2],
			[2, 5, chat.notificationForMessage ?? true],
			[2, 6, true],
		];
	}

	/** @param {MockSquareChat} chat @returns {number} */
	#squareChatMemberCount(chat) {
		return chat.memberCountOverride ?? chat.memberMids.length;
	}

	/** @param {string} squareMid @returns {NestedArray} */
	#squareAuthorityFields(squareMid) {
		// Roles required per action; MEMBER (10) everywhere for the mock.
		/** @type {NestedArray} */
		const fields = [[11, 1, squareMid]];
		for (const fid of [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15]) {
			fields.push([8, fid, 10]);
		}
		fields.push([10, 11, 1]); // revision (out of order is fine: delta<0
		// falls back to explicit fid in the compact writer)
		return fields.sort((a, b) => a[1] - b[1]);
	}

	/** @param {MockSquare} sq @returns {NestedArray} */
	#squareStatusFields(sq) {
		// SquareStatus { 1: memberCount (JOINED only: pending/banned
		// admin seeds must not inflate it), 2: joinRequestCount,
		// 3: lastJoinRequestAt, 4: openChatCount }
		const members = this.state.squareMembers.filter((m) => m.squareMid === sq.mid);
		const pending = members.filter((m) => (m.membershipState ?? 2) === 1);
		return [
			[8, 1, members.filter((m) => (m.membershipState ?? 2) === 2).length],
			[8, 2, pending.length],
			[10, 3, pending.length ? Math.max(...pending.map((m) => Number(m.createdAt ?? 0))) : undefined],
			[8, 4, this.state.squareChats.filter((c) => c.squareMid === sq.mid).length],
		];
	}

	/** Squares self is a JOINED member of (joinable seed excluded).
	 * @returns {MockSquare[]} */
	#joinedSquares() {
		return this.state.squares.filter(
			(sq) => (this.#selfSquareMember(sq.mid)?.membershipState ?? 0) === 2,
		);
	}

	/** SquareChats self has joined (chat memberMids carries self).
	 * @returns {MockSquareChat[]} */
	#joinedSquareChats() {
		return this.state.squareChats.filter((chat) => {
			const self = this.#selfSquareMember(chat.squareMid);
			return self && (self.membershipState ?? 2) === 2
				&& chat.memberMids.includes(self.squareMemberMid);
		});
	}

	/** @param {MockSquare} sq @returns {NestedArray} */
	#squareFeatureSetFields(sq) {
		return [
			[11, 1, sq.mid],
			[10, 2, sq.revision ?? 1],
		];
	}

	/** @param {MockSquareChat} chat @returns {NestedArray} */
	#squareChatFeatureSetFields(chat) {
		// Feature slots (fids 11/12) stay unset, like
		// #squareFeatureSetFields: defaults apply client-side.
		return [
			[11, 1, chat.squareChatMid],
			[10, 2, chat.squareChatRevision ?? 1],
		];
	}

	/** @param {MockSquareChat} chat @returns {NestedArray} */
	#squareChatStatusWithoutMessageFields(chat) {
		return [
			[8, 1, this.#squareChatMemberCount(chat)],
			[8, 2, this.#squareUnreadCount(chat.squareChatMid)],
			[11, 3, chat.markedAsReadMessageId],
		];
	}

	/** @param {string} squareMid @returns {NestedArray} */
	#noteStatusFields(squareMid) {
		// Notes belong to the Square itself (homeId = Square mid).
		const notes = this.state.notes.filter((n) => n.chatMid === squareMid);
		return [
			[8, 1, notes.length],
			[10, 2, notes.length ? Math.max(...notes.map((n) => n.createdAt)) : undefined],
		];
	}

	/** @param {MockMessage} m @param {number} [state] SquareMessageState @returns {NestedArray} */
	#squareMessageFields(m, state = m.unsent ? 4 : 1) {
		return [
			[12, 1, this.#messageFields(m)],
			// fromType: MIDType.BOT (6) for v-prefix bot senders,
			// SQUARE_MEMBER (5) otherwise.
			[8, 3, m.from.startsWith("v") ? 6 : 5],
			[10, 4, 4], // squareMessageRevision
			[8, 5, state], // SquareMessageState: 1 SENT, 4 UNSENT
		];
	}

	/** @param {MockSquareChat} chat @returns {NestedArray} */
	#squareChatStatusFields(chat) {
		const msgs = this.#squareMessagesIn(chat.squareChatMid);
		const last = msgs[msgs.length - 1];
		return [
			[12, 3, last ? this.#squareMessageFields(last) : undefined],
			[11, 4, last ? this.#senderDisplayName(last.from) : undefined],
			[12, 5, this.#squareChatStatusWithoutMessageFields(chat)],
		];
	}

	/** @param {MockMessage} m @returns {NestedArray} */
	#reactionStatusFields(m) {
		const counts = {};
		for (const r of m.reactions ?? []) {
			counts[r.reactionType] = (counts[r.reactionType] ?? 0) + 1;
		}
		const mine = (m.reactions ?? []).find((r) => this.#isSelfSquareMember(r.fromUserMid));
		const self = mine ? this.#squareMemberOf(mine.fromUserMid) : undefined;
		return [
			[8, 1, (m.reactions ?? []).length],
			[13, 2, [8, 8, counts]],
			[
				12,
				3,
				mine
					? [
							[8, 1, mine.reactionType],
							[12, 2, self ? this.#squareMemberFields(self) : undefined],
							[10, 3, mine.atMillis],
							[10, 4, mine.atMillis],
						]
					: undefined,
			],
		];
	}

	/** @param {MockSquareEvent} ev @returns {NestedArray} */
	#squareEventFields(ev) {
		const m = ev.message;
		const squareMessage = m ? this.#squareMessageFields(m) : undefined;
		let payload;
		switch (ev.type) {
			case 0: // RECEIVE_MESSAGE -> payload.receiveMessage (fid 1)
				payload = [
					[
						12,
						1,
						[
							[11, 1, ev.squareChatMid],
							[12, 2, squareMessage],
							[11, 3, ev.senderDisplayName],
							[12, 4, m ? this.#reactionStatusFields(m) : undefined],
							[11, 6, ev.squareMid],
						],
					],
				];
				break;
			case 1: // SEND_MESSAGE -> payload.sendMessage (fid 2)
				payload = [
					[
						12,
						2,
						[
							[11, 1, ev.squareChatMid],
							[12, 2, squareMessage],
							[8, 3, ev.reqSeq ?? 0],
							[11, 4, ev.senderDisplayName],
							[12, 5, m ? this.#reactionStatusFields(m) : undefined],
						],
					],
				];
				break;
			case 5: // NOTIFIED_DESTROY_MESSAGE -> fid 6
				payload = [
					[
						12,
						6,
						[
							[11, 1, ev.squareChatMid],
							[11, 3, ev.messageId],
						],
					],
				];
				break;
			case 6: // NOTIFIED_MARK_AS_READ -> fid 7
				payload = [
					[
						12,
						7,
						[
							[11, 1, ev.squareChatMid],
							[11, 2, ev.sMemberMid],
							[11, 4, ev.messageId],
						],
					],
				];
				break;
			case 15: { // NOTIFIED_CREATE_SQUARE_MEMBER -> payload fid 16
				const sq = this.#squareOf(ev.squareMid);
				const self = sq ? this.#selfSquareMember(sq.mid) : undefined;
				payload = sq
					? [
							[
								12,
								16,
								[
									[12, 1, this.#squareFields(sq)],
									[12, 2, this.#squareAuthorityFields(sq.mid)],
									[12, 3, this.#squareStatusFields(sq)],
									[12, 4, self ? this.#squareMemberFields(self) : undefined],
								],
							],
						]
					: [];
				break;
			}
			case 16: { // NOTIFIED_CREATE_SQUARE_CHAT_MEMBER -> payload fid 17
				const chat = this.#squareChatOf(ev.squareChatMid);
				payload = chat
					? [
							[
								12,
								17,
								[
									[12, 1, this.#squareChatFields(chat)],
									[12, 2, this.#squareChatStatusFields(chat)],
									[12, 3, this.#squareChatMemberFields(chat)],
									[10, 4, ev.createdTime],
								],
							],
						]
					: [];
				break;
			}
			case 8: { // NOTIFIED_UPDATE_SQUARE -> payload fid 9
				const sq = this.#squareOf(ev.squareMid);
				payload = sq
					? [[12, 9, [[11, 1, sq.mid], [12, 2, this.#squareFields(sq)]]]]
					: [];
				break;
			}
			case 9: { // NOTIFIED_UPDATE_SQUARE_STATUS -> payload fid 14
				const sq = this.#squareOf(ev.squareMid);
				payload = sq
					? [[12, 14, [[11, 1, sq.mid], [12, 2, this.#squareStatusFields(sq)]]]]
					: [];
				break;
			}
			case 12: { // NOTIFIED_UPDATE_SQUARE_CHAT -> payload fid 11
				const chat = this.#squareChatOf(ev.squareChatMid);
				payload = chat
					? [
							[
								12,
								11,
								[
									[11, 1, chat.squareMid],
									[11, 2, chat.squareChatMid],
									[12, 3, this.#squareChatFields(chat)],
								],
							],
						]
					: [];
				break;
			}
			case 13: { // NOTIFIED_UPDATE_SQUARE_CHAT_STATUS -> payload fid 15
				const chat = this.#squareChatOf(ev.squareChatMid);
				payload = [
					[
						12,
						15,
						[
							[11, 1, ev.squareChatMid],
							[
								12,
								2,
								[
									[8, 1, ev.memberCount ?? (chat ? this.#squareChatMemberCount(chat) : 0)],
									[8, 2, chat ? this.#squareUnreadCount(chat.squareChatMid) : 0],
									[11, 3, chat?.markedAsReadMessageId],
								],
							],
						],
					],
				];
				break;
			}
			case 14: { // NOTIFIED_UPDATE_SQUARE_CHAT_MEMBER -> payload fid 12
				const chat = this.#squareChatOf(ev.squareChatMid);
				const memberFields = chat
					? this.#squareChatMemberFields(chat).map((f) =>
							f[1] === 5 && ev.notificationForMessage !== undefined
								? [2, 5, ev.notificationForMessage]
								: f,
						)
					: [];
				payload = [
					[
						12,
						12,
						[
							[11, 1, ev.squareChatMid],
							[12, 3, memberFields],
						],
					],
				];
				break;
			}
			case 20: { // NOTIFIED_DELETE_SQUARE_CHAT -> payload fid 21
				const chat = this.#squareChatOf(ev.squareChatMid);
				payload = chat
					? [[12, 21, [[12, 1, this.#squareChatFields(chat)]]]]
					: [[12, 21, [[12, 1, [[11, 1, ev.squareChatMid]]]]]];
				break;
			}
			case 30: { // NOTIFIED_UPDATE_SQUARE_CHAT_PROFILE_NAME -> payload fid 31
				const chat = this.#squareChatOf(ev.squareChatMid);
				const editor = chat ? this.#selfSquareMember(chat.squareMid) : undefined;
				payload = [
					[
						12,
						31,
						[
							[11, 1, ev.squareChatMid],
							[12, 2, editor ? this.#squareMemberFields(editor) : undefined],
							[11, 3, ev.updatedChatName ?? chat?.name],
						],
					],
				];
				break;
			}
			case 31: { // NOTIFIED_UPDATE_SQUARE_CHAT_PROFILE_IMAGE -> payload fid 32
				// No new hash in the payload (editor only), like the
				// real event: clients refetch or wait for type 12.
				const chat = this.#squareChatOf(ev.squareChatMid);
				const editor = chat ? this.#selfSquareMember(chat.squareMid) : undefined;
				payload = [
					[
						12,
						32,
						[
							[11, 1, ev.squareChatMid],
							[12, 2, editor ? this.#squareMemberFields(editor) : undefined],
						],
					],
				];
				break;
			}
			case 33: { // NOTIFIED_ADD_BOT -> payload fid 34
				const chat = this.#squareChatOf(ev.squareChatMid);
				const operator = chat ? this.#selfSquareMember(chat.squareMid) : undefined;
				payload = [
					[
						12,
						34,
						[
							[11, 1, ev.squareChatMid],
							[12, 2, operator ? this.#squareMemberFields(operator) : undefined],
							[11, 3, ev.botMid],
							[11, 4, ev.botDisplayName],
						],
					],
				];
				break;
			}
			case 37: // NOTIFIED_UPDATE_SQUARE_CHAT_ANNOUNCEMENT -> fid 37
				// { squareChatMid, announcementSeq } only.
				payload = [
					[
						12,
						37,
						[
							[11, 1, ev.squareChatMid],
							[10, 2, ev.announcementSeq],
						],
					],
				];
				break;
			case 41: // MUTATE_MESSAGE -> fid 41 (react / edit reflection)
				payload = [
					[
						12,
						41,
						[
							[11, 1, ev.squareChatMid],
							[12, 2, squareMessage],
							[11, 4, ev.senderDisplayName],
						],
					],
				];
				break;
			case 46: // NOTIFIED_UPDATE_MESSAGE_STATUS -> payload fid 44
				// { squareChatMid, messageId, messageStatus {
				//   squareChatMid, globalMessageId, type =
				//   MESSAGE_REACTION (1), contents {
				//   messageReactionStatus }, publishedAt } }
				payload = [
					[
						12,
						44,
						[
							[11, 1, ev.squareChatMid],
							[11, 2, ev.messageId],
							[
								12,
								3,
								[
									[11, 1, ev.squareChatMid],
									[11, 2, ev.messageId],
									[8, 3, 1], // MessageStatusType.MESSAGE_REACTION
									[
										12,
										4,
										[[12, 1, m ? this.#reactionStatusFields(m) : undefined]],
									],
									[10, 5, ev.createdTime],
								],
							],
						],
					],
				];
				break;
			case 47: { // NOTIFICATION_MESSAGE_REACTION -> payload fid 45
				// Notification payload: no reactor mid, name only.
				const chat = this.#squareChatOf(ev.squareChatMid);
				payload = [
					[
						12,
						45,
						[
							[11, 1, ev.squareChatMid],
							[11, 2, ev.messageId],
							[11, 3, chat?.name],
							[11, 4, ev.reactorName],
							[11, 6, ev.messageText],
							[8, 7, ev.reactionType],
						],
					],
				];
				break;
			}
			case 2: { // NOTIFIED_JOIN_SQUARE_CHAT -> payload fid 3
				const member = ev.squareMember
					?? (ev.squareMemberMid ? this.#squareMemberOf(ev.squareMemberMid) : undefined);
				payload = [[12, 3, [
					[11, 1, ev.squareChatMid],
					[12, 2, member ? this.#squareMemberFields(member) : undefined],
				]]];
				break;
			}
			case 4: { // NOTIFIED_LEAVE_SQUARE_CHAT -> payload fid 5
				const member = ev.squareMember
					?? (ev.squareMemberMid ? this.#squareMemberOf(ev.squareMemberMid) : undefined);
				payload = [[12, 5, [
					[11, 1, ev.squareChatMid],
					[11, 2, ev.squareMemberMid ?? member?.squareMemberMid],
					[2, 3, ev.sayGoodbye ?? false],
					[12, 4, member ? this.#squareMemberFields(member) : undefined],
				]]];
				break;
			}
			case 11: { // NOTIFIED_UPDATE_SQUARE_MEMBER -> payload fid 10
				const member = ev.squareMember
					?? (ev.squareMemberMid ? this.#squareMemberOf(ev.squareMemberMid) : undefined);
				payload = [[12, 10, [
					[11, 1, ev.squareMid ?? member?.squareMid],
					[11, 2, ev.squareMemberMid ?? member?.squareMemberMid],
					[12, 3, member ? this.#squareMemberFields(member) : undefined],
				]]];
				break;
			}
			case 21: { // NOTIFICATION_JOIN_REQUEST -> payload fid 22
				const sq = this.#squareOf(ev.squareMid);
				payload = [[12, 22, [
					[11, 1, ev.squareMid],
					[11, 2, sq?.name],
					[11, 3, ev.requestMemberName],
					[11, 4, ev.squareMember?.profileImageObsHash],
				]]];
				break;
			}
			case 23: // NOTIFICATION_PROMOTED_COADMIN -> fid 24
			case 24: // NOTIFICATION_PROMOTED_ADMIN -> fid 25
			case 25: { // NOTIFICATION_DEMOTED_MEMBER -> fid 26
				const sq = this.#squareOf(ev.squareMid);
				payload = [[12, ev.type + 1, [
					[11, 1, ev.squareMid],
					[11, 2, sq?.name],
					[11, 3, sq?.profileImageObsHash],
				]]];
				break;
			}
			default:
				payload = [];
		}
		return [
			[10, 2, ev.createdTime],
			[8, 3, ev.type],
			[12, 4, payload],
			[11, 5, ev.syncToken ?? `mock-sq-sync-${ev.seq}`],
			[8, 6, 1], // eventStatus = NORMAL
		];
	}

	/** Push NOTIFIED_UPDATE_SQUARE_MEMBER (11) with a member snapshot.
	 * @param {MockSquareMember} member @returns {void} */
	#pushSquareMemberUpdate(member) {
		this.#pushSquareEvent({
			type: 11,
			squareMid: member.squareMid,
			squareMemberMid: member.squareMemberMid,
			squareMember: { ...member },
		});
	}

	/** @param {number} code SquareErrorCode @param {string} reason @returns {RpcResult} */
	#squareException(code, reason) {
		// SquareException { 1: errorCode, 3: reason }
		return {
			exception: [code, reason],
			exceptionFields: [
				[8, 1, code],
				[11, 3, reason],
			],
		};
	}

	/** @param {number} code ChannelErrorCode @param {string} reason @returns {RpcResult} */
	#channelException(code, reason) {
		// ChannelException { 1: code, 2: reason, 3: parameterMap }
		return {
			exception: [code, reason],
			exceptionFields: [
				[8, 1, code],
				[11, 2, reason],
				[13, 3, [11, 11, {}]],
			],
		};
	}

	/** @param {number} code BotErrorCode @param {string} reason @returns {RpcResult} */
	#botException(code, reason) {
		// BotException { 1: errorCode, 2: reason, 3: parameterMap }
		// Codes: 1 BOT_NOT_FOUND, 2 BOT_NOT_AVAILABLE,
		// 400 ILLEGAL_ARGUMENT, 401 AUTHENTICATION_FAILED.
		return {
			exception: [code, reason],
			exceptionFields: [
				[8, 1, code],
				[11, 2, reason],
				[13, 3, [11, 11, {}]],
			],
		};
	}

	/** @param {E2EEKeyEntry} k @returns {NestedArray} */
	#e2eePublicKeyFields(k) {
		return [
			[8, 1, 1],
			[8, 2, k.keyId],
			[11, 4, k.publicKey],
			[10, 5, k.createdTime ?? 1766000000000],
		];
	}

	/** @param {number} code @param {string} reason @returns {NestedArray} */
	#exceptionFields(code, reason) {
		// TalkException { 1: code (ErrorCode), 2: reason, 3: parameterMap }
		return [
			[8, 1, code],
			[11, 2, reason],
			[13, 3, [11, 11, {}]],
		];
	}

	// ---------- RPC dispatch ----------
	// Returns { fields } for success (result struct NestedArray) or
	// { exception: [code, reason] }.

	/** @param {string} path @param {string} name @param {ThriftStruct} args @param {string} [authToken]
	 * @param {{ signal?: AbortSignal, logEntry?: Record<string, any> }} [ctx]
	 * @returns {Promise<RpcResult & { aborted?: boolean }>} */
	async #rpc(path, name, args, authToken, ctx) {
		const S = this.state;
		const arg1 = args?.[1] ?? {};
		switch (name) {
			// ----- QR login (/acct/lgn/sq/v1, /acct/lp/lgn/sq/v1) -----
			case "createSession": {
				const authSessionId = `mock-auth-session-${randomBytes(8).toString("hex")}`;
				S.sessions.set(authSessionId, { pinCode: this.options.qrPinCode, nonce: randomBytes(8).toString("hex") });
				return { fields: [[12, 0, [[11, 1, authSessionId]]]] };
			}
			case "createQrCode": {
				const sessionId = arg1[1];
				return {
					fields: [[12, 0, [[11, 1, `https://line.me/R/au/l/mock-qr?session=${sessionId}`]]]],
				};
			}
			case "createQrCodeForSecure": {
				const sessionId = arg1[1];
				const session = S.sessions.get(sessionId) ?? { pinCode: "", nonce: "mock-nonce" };
				return {
					fields: [
						[
							12,
							0,
							[
								[11, 1, `https://line.me/R/au/l/mock-qr-secure?session=${sessionId}`],
								// longPollingMaxCount / IntervalSec: admin
								// API (/__mock__/qr-login) can shrink these
								// so QR expiry reproduces quickly.
								[8, 2, S.qrLogin.longPollingMaxCount],
								[8, 3, S.qrLogin.longPollingIntervalSec],
								[11, 4, session.nonce ?? "mock-nonce"],
							],
						],
					],
				};
			}
			case "checkQrCodeVerified":
				// Default immediate approval; admin API can hold
				// (manual) or expire (Timeout) the poll. See
				// #checkQrLogin / POST /__mock__/qr-login.
				return this.#checkQrLogin("qr", ctx);
			case "checkPinCodeVerified":
				// Same control via pinMode, immediate by default; the
				// PIN is still shown by the client because
				// verifyCertificate fails first (default).
				return this.#checkQrLogin("pin", ctx);
			case "verifyCertificate": {
				const cert = arg1[2];
				if (this.options.acceptQrCertificate || (cert && S.certificates.has(cert))) {
					return { fields: [[12, 0, [[2, 1, true]]]] };
				}
				return { exception: [43, "mock: certificate not accepted, PIN required"] };
			}
			case "createPinCode":
				return { fields: [[12, 0, [[11, 1, this.options.qrPinCode]]]] };
			case "qrCodeLogin": {
				const cert = `mock-qr-cert-${randomBytes(6).toString("hex")}`;
				S.certificates.add(cert);
				const t = issueTokens(S, "legacy");
				return {
					fields: [
						[
							12,
							0,
							[
								[11, 1, cert],
								[11, 2, t.accessToken],
								[11, 5, SELF_MID],
							],
						],
					],
				};
			}
			case "qrCodeLoginV2":
			case "qrCodeLoginV2ForSecure": {
				const cert = `mock-qr-cert-${randomBytes(6).toString("hex")}`;
				S.certificates.add(cert);
				const t = issueTokens(S, "v3");
				const legacy = issueTokens(S, "legacy");
				return {
					fields: [
						[
							12,
							0,
							[
								[11, 1, cert],
								[11, 2, legacy.accessToken],
								[12, 3, tokenV3Fields(t)],
								[11, 4, SELF_MID],
								[10, 5, Date.now()],
								[13, 6, [11, 11, {}]],
							],
						],
					],
				};
			}

			// ----- email login (/api/v3p/rs, /api/v4p/rs, /api/v3/TalkService.do) -----
			case "getRSAKeyInfo": {
				const n = Buffer.from(this.rsaKeys.jwk.n, "base64url").toString("hex");
				const e = Buffer.from(this.rsaKeys.jwk.e, "base64url").toString("hex");
				return {
					fields: [
						[
							12,
							0,
							[
								[11, 1, "mock-rsa-key"],
								[11, 2, n],
								[11, 3, e],
								[11, 4, "mock-session-key"],
							],
						],
					],
				};
			}
			case "loginZ":
			case "loginV2":
				return this.#emailLogin(name, args?.[2] ?? {});
			case "confirmE2EELogin":
				return { fields: [[11, 0, "mock-e2ee-verifier"]] };

			// ----- token refresh -----
			case "refresh": {
				const refreshToken = arg1[1];
				if (!S.refreshTokens.has(refreshToken)) {
					return { exception: [1, "mock: unknown refresh token"] };
				}
				S.refreshTokens.delete(refreshToken);
				const t = issueTokens(S, "v3");
				return { fields: [[12, 0, tokenV3Fields(t)]] };
			}
			case "reportRefreshedAccessToken":
				return { fields: [] };

			case "registerE2EEPublicKey":
				// linejs registers the key pair inside the QR login flow,
				// before the auth token is installed on the client.
				return this.#talkRpc(path, name, args, arg1);
			default:
				break;
		}

		// Everything below needs a valid mock auth token.
		if (!authToken || !S.tokens.has(authToken)) {
			if (path === "/SQ1") {
				return this.#squareException(401, "mock: AUTHENTICATION_FAILURE (unknown token)");
			}
			if (path === "/CH4") {
				return this.#channelException(3, "mock: AUTHENTICATIONI_FAILED (unknown token)");
			}
			if (path === "/BP1") {
				return this.#botException(401, "mock: AUTHENTICATION_FAILED (unknown token)");
			}
			return { exception: [1, "mock: AUTHENTICATION_FAILED (unknown token)"] };
		}
		if (S.forceRefreshArmed && S.tokens.get(authToken).kind === "v3" && path === "/S4") {
			S.forceRefreshArmed = false;
			return { exception: [119, "MUST_REFRESH_V3_TOKEN"] };
		}
		// Square sendMessage/unsendMessage share names with Talk, so the
		// path decides; uniquely-named Square/Channel methods also route
		// here if a client sends them elsewhere.
		if (path === "/BP1" || BOT_METHODS.has(name)) {
			return this.#squareBotRpc(path, name, arg1);
		}
		if (path === "/SQ1" || SQUARE_METHODS.has(name)) {
			return this.#squareRpc(path, name, args, arg1);
		}
		if (path === "/CH4" || CHANNEL_METHODS.has(name)) {
			return this.#channelRpc(path, name, args, arg1);
		}
		if (path === "/TSHOP4" || SHOP_METHODS.has(name)) {
			return this.#shopRpc(name, args);
		}
		if (path === "/LIFF1" || name === "issueLiffView") {
			return this.#liffRpc(name, args, arg1);
		}
		return this.#talkRpc(path, name, args, arg1);
	}

	/** LIFF /LIFF1 mock: issueLiffView only. Tokens are recognizably mock.
	 * @param {string} name @param {any} args @param {any} arg1 @returns {RpcResult} */
	#liffRpc(name, args, arg1) {
		if (name !== "issueLiffView") {
			return { exception: [1, `mock: liff method not implemented: ${name}`] };
		}
		const req = arg1 ?? {};
		const liffId = String(req[1] ?? "mock-liff");
		// LiffContext union must carry exactly one slot: 1 none
		// (empty struct), 2 chat, 3 squareChat. An empty union
		// (client writer omitted the empty none struct) is a protocol
		// error on the real server; mirror that here.
		const context = req[2] ?? {};
		const contextSlots = [1, 2, 3].filter((fid) => context[fid] !== undefined);
		if (contextSlots.length !== 1) {
			return { appException: ["Unrecognized type 0", 7] };
		}
		if (liffId === "mock-consent-required") {
			// LiffException { 1: code=3 CONSENT_REQUIRED, 2: message,
			// 3: payload { 3: consentRequired { 1: channelId, 2: consentUrl } } }
			return {
				exception: [3, "mock: CONSENT_REQUIRED"],
				exceptionFields: [
					[8, 1, 3],
					[11, 2, "mock: CONSENT_REQUIRED"],
					[12, 3, [[12, 3, [
						[11, 1, "mock-channel"],
						[11, 2, `${this.baseUrl ?? ""}/liff-consent`],
					]]]],
				],
			};
		}
		const base = this.baseUrl ?? "http://127.0.0.1:8917";
		return {
			fields: [[12, 0, [
				[12, 1, [ // view
					[11, 1, "full"],
					[11, 2, `${base}/liff-app/${encodeURIComponent(liffId)}`],
					[11, 22, "モックLIFF"],
				]],
				[11, 2, "mock-liff-context-token"],
				[11, 3, `mock-liff-access-${liffId}`],
				[11, 4, "mock-liff-feature-token"],
				[15, 5, [8, []]],
				[11, 6, "mock-channel"],
				[11, 7, "mock-liff-id-token"],
				[15, 8, [11, ["profile", "chat_message.write"]]],
				[10, 13, 3600],
				[11, 15, liffId],
			]]],
		};
	}

	/** @param {string} name @param {ThriftStruct} req @returns {RpcResult} */
	#emailLogin(name, req) {
		const S = this.state;
		// req: 1 loginType, 2 identityProvider, 3 keynm, 4 encryptedMessage,
		// 7 deviceName, 8 certificate, 9 verifier, 10 e2eeData(secret)
		let email, password;
		try {
			const plain = privateDecrypt(
				{ key: this.rsaKeys.privateKey, padding: constants.RSA_PKCS1_PADDING },
				Buffer.from(req[4], "hex"),
			).toString("utf8");
			let off = 0;
			const readPart = () => {
				const len = plain.charCodeAt(off++);
				const part = plain.slice(off, off + len);
				off += len;
				return part;
			};
			readPart(); // sessionKey
			email = readPart();
			password = readPart();
		} catch {
			return { exception: [18, "mock: cannot decrypt credentials"] };
		}
		if (email !== this.options.email || password !== this.options.password) {
			return { exception: [18, "mock: INVALID_IDENTITY_CREDENTIAL"] };
		}
		const cert = req[8];
		const verifier = req[9];
		const certOk = cert && S.certificates.has(cert);
		if (!certOk && !verifier) {
			// First round: issue a verifier; client fetches /LF1 (E2EE) or
			// /Q, then retries with the verifier.
			const v = `mock-verifier-${randomBytes(8).toString("hex")}`;
			let e2eePublicKey;
			if (req[10]) {
				// e2eeData = AES-256-ECB(SHA256(pincode), clientPublicKey)
				try {
					const key = createHash("sha256").update(this.options.emailPinCode).digest();
					const decipher = createDecipheriv("aes-256-ecb", key, null);
					decipher.setAutoPadding(false);
					e2eePublicKey = Buffer.concat([
						decipher.update(Buffer.from(req[10])),
						decipher.final(),
					]);
				} catch {
					e2eePublicKey = undefined;
				}
			}
			S.verifiers.set(v, { email, e2eePublicKey });
			if (name === "loginZ") {
				return {
					fields: [
						[
							12,
							0,
							[
								[11, 3, v],
								[11, 4, this.options.emailPinCode],
								[8, 5, 1],
							],
						],
					],
				};
			}
			return {
				fields: [
					[
						12,
						0,
						[
							[11, 3, v],
							[11, 4, this.options.emailPinCode],
						],
					],
				],
			};
		}
		const newCert = `mock-email-cert-${randomBytes(6).toString("hex")}`;
		S.certificates.add(newCert);
		if (name === "loginZ") {
			const t = issueTokens(S, "legacy");
			return {
				fields: [
					[
						12,
						0,
						[
							[11, 1, t.accessToken],
							[11, 2, newCert],
							[8, 5, 0],
							[11, 10, SELF_MID],
						],
					],
				],
			};
		}
		const t = issueTokens(S, "v3");
		return {
			fields: [
				[
					12,
					0,
					[
						[11, 2, newCert],
						[12, 9, tokenV3Fields(t)],
						[11, 10, SELF_MID],
					],
				],
			],
		};
	}

	/** @param {string} path @param {string} name @param {ThriftStruct} args @param {any} arg1 @returns {RpcResult} */
	#talkRpc(path, name, args, arg1) {
		const S = this.state;
		switch (name) {
			case "noop":
				return { fields: [] };
			case "getServerTime":
				return { fields: [[10, 0, Date.now()]] };
			case "getProfile":
				return { fields: [[12, 0, this.#profileFields()]] };
			case "getSettings":
				return {
					fields: [
						[
							12,
							0,
							[
								[2, 10, true],
								[2, 61, true],
								[11, 50, "ja_JP"],
							],
						],
					],
				};
			case "getConfigurations":
				// Configurations { 1: revision, 2: configMap }. The
				// left-members LIFF scheme is server-delivered config
				// (APK has no fallback); mock value is a dummy LIFF URL
				// so clients can build <scheme>?to=leftSquareMember&
				// squareEmid=... against the mock.
				return {
					fields: [[12, 0, [
						[10, 1, 1],
						[13, 2, [11, 11, {
							"function.square.left_square_members_webview.scheme":
								"https://liff.line.me/mock-left-members",
						}]],
					]]],
				};
			case "getAllContactIds":
				return { fields: [[15, 0, [11, S.friends.map((f) => f.mid)]]] };
			case "getBlockedContactIds":
			case "getBlockedRecommendationIds":
				return { fields: [[15, 0, [11, []]]] };
			case "getContact": {
				const mid = args?.[2];
				const f = this.#contactOf(mid);
				if (!f) return { exception: [5, "mock: contact not found"] };
				return { fields: [[12, 0, this.#contactFields(f)]] };
			}
			case "getContacts": {
				const mids = args?.[2] ?? [];
				const list = mids
					.map((mid) => this.#contactOf(mid))
					.filter(Boolean)
					.map((f) => this.#contactFields(f));
				return { fields: [[15, 0, [12, list]]] };
			}
			case "getContactsV2": {
				const mids = arg1[1] ?? [];
				const contacts = {};
				for (const mid of mids) {
					const f = this.#contactOf(mid);
					if (f) contacts[mid] = [[12, 3, this.#contactFields(f)]];
				}
				return { fields: [[12, 0, [[13, 1, [11, 12, contacts]]]]] };
			}
			case "getAllChatMids": {
				// { 1: memberChatMids, 2: invitedChatMids }: the
				// invited-group seed (self in inviteeMids, not
				// memberMids) goes to fid 2 only.
				const member = S.chats.filter(
					(c) => c.type !== 0 || c.memberMids.includes(SELF_MID),
				);
				const invited = S.chats.filter(
					(c) => c.type === 0 && !c.memberMids.includes(SELF_MID)
						&& (c.inviteeMids ?? []).includes(SELF_MID),
				);
				return {
					fields: [[12, 0, [
						[14, 1, [11, member.map((c) => c.chatMid)]],
						[14, 2, [11, invited.map((c) => c.chatMid)]],
					]]],
				};
			}
			case "getChats": {
				const chatMids = arg1[1] ?? S.chats.map((c) => c.chatMid);
				const chats = chatMids
					.map((mid) => this.#chatOf(mid))
					.filter(Boolean)
					.map((c) => this.#chatFields(c));
				return { fields: [[12, 0, [[15, 1, [12, chats]]]]] };
			}
			case "getNotificationSettings": {
				// Request { 1: chatMids (set), 2: syncReason };
				// response { 1: map<chatMid, { 1: { 1: mute } }> }.
				const chatMids = arg1[1] ?? [];
				const entries = {};
				for (const mid of chatMids) {
					entries[mid] = [
						[12, 1, [[2, 1, S.notificationSettings.get(mid) ?? false]]],
					];
				}
				return { fields: [[12, 0, [[13, 1, [11, 12, entries]]]]] };
			}
			case "getMessageBoxes": {
				const req = args?.[2] ?? {};
				const limit = req[4] ?? 100;
				const lastPerBox = req[6] ?? 1;
				const boxes = S.chats
					.filter((c) => c.type !== 0 || c.memberMids.includes(SELF_MID))
					.slice(0, limit).map((c) => {
					const msgs = this.#messagesIn(c.chatMid);
					const last = msgs[msgs.length - 1];
					const unread = msgs.filter((m) => m.from !== SELF_MID && !m.readBySelf).length;
					return [
						[11, 1, c.chatMid],
						[8, 2, c.type === 0 ? 2 : 0],
						[
							12,
							4,
							last
								? [
										[10, 1, last.createdTime],
										[10, 2, BigInt(last.id)],
									]
								: undefined,
						],
						[10, 6, unread],
						[15, 7, [12, msgs.slice(-lastPerBox).map((m) => this.#messageFields(m))]],
					];
				});
				return {
					fields: [
						[
							12,
							0,
							[
								[15, 1, [12, boxes]],
								[2, 2, false],
							],
						],
					],
				};
			}
			case "getPreviousMessagesV2WithRequest": {
				const req = args?.[2] ?? {};
				const chatMid = req[1];
				const count = req[3] ?? 50;
				const endId = req[2]?.[2];
				let msgs = this.#messagesIn(chatMid);
				if (endId !== undefined) {
					msgs = msgs.filter((m) => BigInt(m.id) < BigInt(endId));
				}
				return {
					fields: [[15, 0, [12, msgs.slice(-count).map((m) => this.#messageFields(m))]]],
				};
			}
			case "getRecentMessagesV2": {
				const chatMid = args?.[2];
				const count = args?.[3] ?? 50;
				const msgs = this.#messagesIn(chatMid);
				return {
					fields: [[15, 0, [12, msgs.slice(-count).map((m) => this.#messageFields(m))]]],
				};
			}
			case "sendMessage": {
				const m = args?.[2] ?? {};
				const to = m[2];
				const message = {
					id: this.#nextMessageId(),
					from: SELF_MID,
					to,
					toType: m[3] ?? (to?.startsWith("c") ? 2 : 0),
					createdTime: Date.now(),
					text: m[10],
					contentType: m[15] ?? 0,
					contentMetadata: m[18] ?? {},
					chunks: m[20],
					relatedMessageId: m[21],
					messageRelationType: m[22],
					relatedMessageServiceCode: m[24],
					hasContent: m[14] ?? false,
					readCount: 0,
					reactions: [],
				};
				this.#addMessage(message, 25); // SEND_MESSAGE
				return { fields: [[12, 0, this.#messageFields(message)]] };
			}
			case "sendChatChecked": {
				const chatMid = args?.[2];
				const lastMessageId = args?.[3];
				for (const m of this.#messagesIn(chatMid)) {
					if (BigInt(m.id) <= BigInt(lastMessageId ?? 0)) m.readBySelf = true;
				}
				this.#pushOperation({ type: 40, param1: chatMid, param2: lastMessageId });
				return { fields: [] };
			}
			case "unsendMessage": {
				const messageId = args?.[2];
				const message = S.messages.find((m) => m.id === String(messageId));
				if (!message) return { exception: [64, "mock: MESSAGE_NOT_FOUND"] };
				// Kept in state/history with the body cleared on the
				// wire; only the unsent flag flips.
				message.unsent = true;
				this.#pushOperation({
					type: 65, // NOTIFIED_DESTROY_MESSAGE
					param1: this.#talkChatMidOf(message),
					param2: message.id,
				});
				return { fields: [] };
			}
			case "getChatRoomAnnouncements": {
				// args: 2 chatRoomMid (fid 1 unused) ->
				// list<ChatRoomAnnouncement>
				const list = S.announcements.get(args?.[2]) ?? [];
				return {
					fields: [[15, 0, [12, list.map((a) => this.#talkAnnouncementFields(a))]]],
				};
			}
			case "createChatRoomAnnouncement": {
				// args: 1 reqSeq, 2 chatRoomMid, 3 type,
				// 4 contents { 1 displayFields, 2 text, 3 link,
				// 4 thumbnail, 5 contentMetadata }
				const chatMid = args?.[2];
				const contents = args?.[4] ?? {};
				const announcement = {
					seq: ++S.announcementSeq,
					type: args?.[3] ?? 0,
					text: contents[2] ?? "",
					creatorMid: SELF_MID,
					createdTime: Date.now(),
					displayFields: contents[1],
					link: contents[3],
					thumbnail: contents[4],
				};
				S.announcements.set(chatMid, [
					...(S.announcements.get(chatMid) ?? []),
					announcement,
				]);
				// RECEIVE_ANNOUNCEMENT (30): param1 = chatMid,
				// param2 = announcementSeq, param3 = creator mid
				// (param2/3 form unverified against the real server).
				this.#pushOperation({
					type: 30,
					param1: chatMid,
					param2: String(announcement.seq),
					param3: SELF_MID,
				});
				return { fields: [[12, 0, this.#talkAnnouncementFields(announcement)]] };
			}
			case "removeChatRoomAnnouncement": {
				// args: 1 reqSeq, 2 chatRoomMid, 3 announcementSeq
				const chatMid = args?.[2];
				const seq = Number(args?.[3]);
				const list = S.announcements.get(chatMid) ?? [];
				if (!list.some((a) => a.seq === seq)) {
					return { exception: [64, "mock: announcement not found"] };
				}
				S.announcements.set(chatMid, list.filter((a) => a.seq !== seq));
				this.#pushOperation({
					type: 30, // RECEIVE_ANNOUNCEMENT (removal likewise)
					param1: chatMid,
					param2: String(seq),
					param3: SELF_MID,
				});
				return { fields: [] };
			}
			case "react": {
				const req = arg1;
				const messageId = String(req[2]);
				const paid = req[3]?.[2];
				const reactionType = req[3]?.[1] ?? 2;
				const m = S.messages.find((x) => x.id === messageId);
				if (!m) return { exception: [64, "mock: MESSAGE_NOT_FOUND"] };
				m.reactions = (m.reactions ?? []).filter((r) => r.fromUserMid !== SELF_MID);
				if (paid) {
					m.reactions.push({
						fromUserMid: SELF_MID, atMillis: Date.now(), reactionType: 0,
						paidReactionType: {
							productId: String(paid[1] ?? ""), emojiId: String(paid[2] ?? ""),
							resourceType: paid[3] ?? 1, version: Number(paid[4] ?? 1),
						},
					});
				} else if (reactionType !== 1) {
					m.reactions.push({ fromUserMid: SELF_MID, atMillis: Date.now(), reactionType });
				}
				this.#pushTalkReaction(m, SELF_MID, paid
					? {
							paidReactionType: {
								productId: String(paid[1] ?? ""),
								emojiId: String(paid[2] ?? ""),
								resourceType: (paid[3] ?? 1) === 2 ? "ANIMATION" : "STATIC",
								version: Number(paid[4] ?? 1),
							},
						}
					: reactionType !== 1
						? { predefinedReactionType: reactionType }
						: null);
				return { fields: [] };
			}
			case "cancelReaction": {
				const req = arg1;
				const messageId = String(req[2]);
				const m = S.messages.find((x) => x.id === messageId);
				if (!m) return { exception: [64, "mock: MESSAGE_NOT_FOUND"] };
				m.reactions = (m.reactions ?? []).filter((r) => r.fromUserMid !== SELF_MID);
				this.#pushTalkReaction(m, SELF_MID, null);
				return { fields: [] };
			}
			case "updateChat": {
				// Pin/unpin a group/room: request { 1: reqSeq,
				// 2: chat { 2: chatMid, 5: favoriteTimestamp },
				// 3: updatedAttribute (32 = FAVORITE_TIMESTAMP) }.
				// The client sends favoriteTimestamp 1|0 (APK); the
				// real server stamps the actual time, read back on
				// the next getChats after the UPDATE_CHAT (121) op.
				const req = arg1;
				const chatMid = req[2]?.[2];
				const chat = chatMid ? this.#chatOf(chatMid) : undefined;
				if (!chat) return { exception: [5, "mock: chat not found"] };
				if (Number(req[3]) === 32) {
					chat.favoriteTimestamp = Number(req[2][5]) ? Date.now() : 0;
				}
				this.#pushOperation({ type: 121, param1: chat.chatMid }); // UPDATE_CHAT
				return { fields: [[12, 0, []]] }; // success: empty struct
			}
			case "updateContactSetting": {
				// Pin/unpin a 1:1 contact: args { 1: reqSeq, 2: mid,
				// 3: flag (8 = CONTACT_SETTING_FAVORITE),
				// 4: value "true"|"false" }. Other flags are accepted
				// as no-ops. The UPDATE_CONTACT (49) op carries
				// param1 = mid, param2 = attribute mask ("8").
				const mid = args?.[2];
				if (Number(args?.[3]) === 8) {
					const friend = S.friends.find((f) => f.mid === mid);
					if (!friend) return { exception: [5, "mock: contact not found"] };
					friend.favoriteTime = args[4] === "true" ? Date.now() : 0;
					this.#pushOperation({ type: 49, param1: friend.mid, param2: "8" });
				}
				return { fields: [] };
			}
			case "updateProfileAttributes": {
				// args { 1: reqSeq, 2: request { 1: profileAttributes
				// map<ProfileAttribute, ProfileContent{1:value,2:meta}> } }
				// Partial update: only the sent attributes change.
				const attrs = args?.[2]?.[1] ?? {};
				const profile = S.profile;
				for (const [key, content] of Object.entries(attrs)) {
					const value = content?.[1];
					switch (Number(key)) {
						case 1: profile.email = value; break; // EMAIL
						case 2: profile.displayName = value; break; // DISPLAY_NAME
						case 4: profile.phoneticName = value; break; // PHONETIC_NAME
						case 8: profile.picturePath = value ?? undefined; break; // PICTURE (null = delete)
						case 16: // STATUS_MESSAGE (+ decoration meta)
							profile.statusMessage = value ?? "";
							profile.statusMessageMeta = content?.[2];
							break;
						case 32: profile.allowSearchByUserid = value === "true"; break;
						case 64: profile.allowSearchByEmail = value === "true"; break;
						default: break; // MUSIC/AVATAR/etc: accepted, not modelled
					}
				}
				return { fields: [] }; // void: result carries only TalkException
			}
			case "inviteIntoChat":
			case "cancelChatInvitation":
			case "acceptChatInvitation":
			case "rejectChatInvitation":
			case "deleteSelfFromChat":
			case "deleteOtherFromChat":
			case "acceptChatInvitationByTicket": {
				// Request structs (arg1): { 1: reqSeq, 2: chatMid,
				// 3: targetUserMids (invite/cancel/deleteOther) |
				// ticketId (acceptByTicket) }.
				const req = arg1;
				const chat = this.#chatOf(req[2]);
				if (!chat || chat.type !== 0) {
					return { exception: [5, "mock: group chat not found"] };
				}
				chat.inviteeMids = chat.inviteeMids ?? [];
				const targets = Array.isArray(req[3]) ? req[3] : [];
				/** @param {number} type @param {string} [param3] @returns {RpcResult} */
				const done = (type, param3) => {
					this.#pushOperation({
						type,
						param1: chat.chatMid,
						param2: SELF_MID,
						param3,
					});
					return { fields: [[12, 0, []]] }; // empty success struct
				};
				switch (name) {
					case "inviteIntoChat":
						for (const mid of targets) {
							if (!chat.memberMids.includes(mid)
								&& !chat.inviteeMids.includes(mid)) {
								chat.inviteeMids.push(mid);
							}
						}
						return done(123, targets.join("\x1e")); // INVITE_INTO_CHAT
					case "cancelChatInvitation":
						chat.inviteeMids = chat.inviteeMids.filter(
							(m) => !targets.includes(m),
						);
						return done(125, targets.join("\x1e")); // CANCEL_CHAT_INVITATION
					case "acceptChatInvitation":
						if (!chat.inviteeMids.includes(SELF_MID)) {
							return { exception: [108, "mock: NOT_AN_INVITEE"] };
						}
						chat.inviteeMids = chat.inviteeMids.filter((m) => m !== SELF_MID);
						if (!chat.memberMids.includes(SELF_MID)) chat.memberMids.push(SELF_MID);
						return done(129); // ACCEPT_CHAT_INVITATION
					case "rejectChatInvitation":
						if (!chat.inviteeMids.includes(SELF_MID)) {
							return { exception: [108, "mock: NOT_AN_INVITEE"] };
						}
						chat.inviteeMids = chat.inviteeMids.filter((m) => m !== SELF_MID);
						return done(131); // REJECT_CHAT_INVITATION
					case "deleteSelfFromChat":
						if (!chat.memberMids.includes(SELF_MID)) {
							return { exception: [10, "mock: NOT_A_MEMBER"] };
						}
						chat.memberMids = chat.memberMids.filter((m) => m !== SELF_MID);
						return done(127); // DELETE_SELF_FROM_CHAT
					case "deleteOtherFromChat":
						chat.memberMids = chat.memberMids.filter(
							(m) => !targets.includes(m),
						);
						chat.inviteeMids = chat.inviteeMids.filter(
							(m) => !targets.includes(m),
						);
						return done(132, targets.join("\x1e")); // DELETE_OTHER_FROM_CHAT
					default: // acceptChatInvitationByTicket
						if (!chat.invitationTicket || req[3] !== chat.invitationTicket) {
							return { exception: [73, "mock: PREVENTED_JOIN_BY_TICKET"] };
						}
						chat.inviteeMids = chat.inviteeMids.filter((m) => m !== SELF_MID);
						if (!chat.memberMids.includes(SELF_MID)) chat.memberMids.push(SELF_MID);
						return done(129);
				}
			}
			case "reissueChatTicket": {
				// { 1: reqSeq, 2: groupMid } -> { 1: ticketId }.
				// The old ticket stops resolving (findChatByTicket).
				const chat = this.#chatOf(arg1[2]);
				if (!chat || chat.type !== 0) {
					return { exception: [5, "mock: group chat not found"] };
				}
				chat.invitationTicket = `mock-group-ticket-${++S.ticketSeq}`;
				return { fields: [[12, 0, [[11, 1, chat.invitationTicket]]]] };
			}
			case "findChatByTicket": {
				// { 1: ticketId } -> { 1: chat } (join preview).
				// Age-verification requirement: TalkException reason
				// text only (the app displays it verbatim).
				if (arg1[1] === "mock-group-ticket-age") {
					return { exception: [73, "年齢確認が完了していないため、このグループに参加できません。年齢確認を行ってください。"] };
				}
				const chat = S.chats.find(
					(c) => c.type === 0 && c.invitationTicket
						&& c.invitationTicket === arg1[1],
				);
				if (!chat) return { exception: [5, "mock: ticket not found"] };
				return { fields: [[12, 0, [[12, 1, this.#chatFields(chat)]]]] };
			}
			case "sync": {
				const req = arg1;
				const lastRevision = Number(req[1] ?? 0);
				const count = req[2] ?? 100;
				const ops = S.operations.filter((op) => op.revision > lastRevision).slice(0, count);
				return {
					fields: [
						[
							12,
							0,
							[
								[
									12,
									1,
									[
										[15, 1, [12, ops.map((op) => this.#operationFields(op))]],
										[2, 2, S.operations.some((op) => op.revision > lastRevision + ops.length)],
										[12, 3, [[10, 2, S.revision]]],
										[12, 4, [[10, 2, S.revision]]],
									],
								],
								[12, 2, [[10, 2, S.revision]]],
							],
						],
					],
				};
			}
			case "fetchOperations": {
				const req = arg1;
				const lastRevision = Number(req[1] ?? req[2] ?? 0);
				const ops = S.operations.filter((op) => op.revision > lastRevision);
				return {
					fields: [
						[
							12,
							0,
							[
								[15, 1, [12, ops.map((op) => this.#operationFields(op))]],
								[2, 2, false],
							],
						],
					],
				};
			}
			case "getLastOpRevision":
				return { fields: [[10, 0, S.revision]] };
			case "acquireEncryptedAccessToken": {
				// args { 2: featureType } (1 OBS_VIDEO / 2 OBS_GENERAL /
				// 3 OBS_RINGBACK_TONE). Real response format, as parsed by
				// the official clients: "<ttlSeconds>\x1e<token>".
				const featureType = Number(args?.[2]);
				if (![1, 2, 3].includes(featureType)) {
					return { exception: [5, `mock: invalid featureType ${String(args?.[2])}`] };
				}
				const ttlSeconds = S.encryptedAccessTokenTtlSeconds;
				const token = `mock-encrypted-access-${featureType}-${randomBytes(12).toString("hex")}`;
				S.encryptedAccessTokens.set(token, {
					featureType,
					issuedAt: Date.now(),
					ttlSeconds,
					revoked: false,
				});
				S.encryptedAccessTokenIssueCount++;
				this.#log({ encryptedAccessTokenIssued: featureType, ttlSeconds });
				return { fields: [[11, 0, `${ttlSeconds}\x1e${token}`]] };
			}

			// ----- E2EE keys -----
			case "getE2EEPublicKeys":
				return {
					fields: [[15, 0, [12, S.selfE2EEKeys.map((k) => this.#e2eePublicKeyFields(k))]]],
				};
			case "getE2EEPublicKey": {
				const mid = args?.[2] ?? arg1[1];
				const k = S.friendE2EEKeys.get(mid);
				if (!k) return { exception: [5, "mock: no E2EE key for mid"] };
				return { fields: [[12, 0, this.#e2eePublicKeyFields(k)]] };
			}
			case "getLastE2EEPublicKeys": {
				const map = {};
				for (const [mid, k] of S.friendE2EEKeys) map[mid] = this.#e2eePublicKeyFields(k);
				return { fields: [[13, 0, [11, 12, map]]] };
			}
			case "registerE2EEPublicKey": {
				const req = args?.[2] ?? {};
				const publicKey = req[4];
				const keyId = Math.max(...S.selfE2EEKeys.map((k) => k.keyId)) + 1;
				const entry = {
					keyId,
					publicKey: Buffer.from(publicKey),
					privateKey: undefined,
					createdTime: Date.now(),
				};
				S.selfE2EEKeys.push(entry);
				this.#seedE2EEMessage(keyId);
				return { fields: [[12, 0, this.#e2eePublicKeyFields(entry)]] };
			}
			case "negotiateE2EEPublicKey": {
				const mid = args?.[2] ?? arg1[1];
				const k = S.friendE2EEKeys.get(mid);
				if (!k) {
					return {
						fields: [
							[
								12,
								0,
								[
									[14, 1, [8, []]],
									[8, 3, -1],
								],
							],
						],
					};
				}
				return {
					fields: [
						[
							12,
							0,
							[
								[14, 1, [8, [0, 1, 2, 14, 15]]],
								[12, 2, this.#e2eePublicKeyFields(k)],
								[8, 3, 2],
							],
						],
					],
				};
			}
			case "getE2EEGroupSharedKey":
			case "getLastE2EEGroupSharedKey":
			case "registerE2EEGroupKey":
				return { exception: [98, "mock: group E2EE not implemented (E2EE_RETRY_PLAIN)"] };

			case "getUserFriendIds":
				return {
					fields: [[12, 0, [[14, 1, [11, S.friends.filter((f) => !f.official).map((f) => f.mid)]]]]],
				};
			case "getContactsV3": {
				const targets = arg1[1] ?? [];
				const responses = targets
					.map((t) => this.#contactOf(t[1]))
					.filter(Boolean)
					.map((f) => this.#contactV3Fields(f));
				return { fields: [[12, 0, [[15, 1, [12, responses]]]]] };
			}
			case "generateUserTicket": {
				// Talk /S4: args { 3: expirationTime i64,
				// 4: maxUseCount i32 } -> Ticket { 1: id,
				// 10: expirationTime, 21: maxUseCount }, echoing the
				// request values (their real units/limits are
				// unverified). The issued ticket is registered in
				// userTickets resolving to NON_FRIEND_MID, sharing
				// the seed USER_TICKET's target so generate ->
				// findContact -> addFriend runs one round; reissue
				// changes the id and older tickets stay valid.
				const id = `mock-user-ticket-${++S.ticketSeq}`;
				S.userTickets[id] = NON_FRIEND_MID;
				return {
					fields: [[12, 0, [
						[11, 1, id],
						[10, 10, args?.[3]],
						[8, 21, args?.[4]],
					]]],
				};
			}
			case "findContactBySearchIdOrTicketV3": {
				// Relation /RE4: request { 1: identifier union
				// { 1: searchId, 2: ticket } } -> GetContactV3Response
				// (friendDetail notFriend while unadded). searchId
				// matches the seed userid; ticket matches issued
				// userTickets. Unknown identifier is an exception.
				const identifier = arg1[1] ?? {};
				let f;
				if (typeof identifier[1] === "string") {
					f = [...S.friends, ...(S.contacts ?? [])]
						.find((c) => c.userid === identifier[1]);
				} else if (typeof identifier[2] === "string") {
					const mid = S.userTickets[identifier[2]];
					f = mid ? this.#contactOf(mid) : undefined;
				}
				if (!f) return { exception: [5, "mock: contact not found"] };
				return { fields: [[12, 0, this.#contactV3Fields(f)]] };
			}
			case "addFriendByMid": {
				// Relation /RE4: request { 1: reqSeq, 2: userMid,
				// 3: tracking { 1: reference, 2: trackingMeta union } }
				// -> empty AddFriendByMidResponse. Moves a non-friend
				// contact into friends (getUserFriendIds /
				// getContactsV3 / getAllContactIds reflect it);
				// re-adding a friend is idempotent; unknown mid is
				// an exception. trackingMeta fid/hint land in the
				// request log via #rpcLogSummary.
				const mid = arg1[2];
				if (!this.#contactOf(mid)) {
					return { exception: [5, "mock: contact not found"] };
				}
				const index = (S.contacts ?? []).findIndex((c) => c.mid === mid);
				if (index >= 0) {
					const [contact] = S.contacts.splice(index, 1);
					delete contact.nonFriend;
					S.friends.push(contact);
				}
				return { fields: [[12, 0, []]] };
			}
			default:
				return { exception: [117, `mock: NOT_AVAILABLE_API ${name} (${path})`] };
		}
	}

	// ---------- Shop RPC (/TSHOP4) ----------
	/** @param {string} name @param {ThriftStruct} args @returns {RpcResult} */
	#shopRpc(name, args) {
		switch (name) {
			case "getOwnedProductSummaries": {
				// ProductSummaryList-shaped: 1 productList, 2 offset, 3 totalSize.
				// ProductSummary fids: 1 id, 11 name, 21 latestVersion.
				// shopId (args fid 2): stickershop lists sticker packages,
				// sticonshop lists LINE-emoji packages only (real server
				// separates them; returning both for each shop made the
				// app mark sticker packages as emoji).
				const shopId = String(args?.[2] ?? "stickershop");
				const summaries = SHOP_PACKAGES
					.filter((pkg) => shopId === "sticonshop" ? pkg.sticonIds : !pkg.sticonIds)
					.map((pkg) => [
					[11, 1, pkg.id],
					[11, 11, pkg.name],
						[10, 21, 1],
					]);
				return {
					fields: [[12, 0, [
						[15, 1, [12, summaries]],
						[8, 2, 0],
						[10, 3, summaries.length],
					]]],
				};
			}
			case "getProductByVersion": {
				const productId = String(args?.[3] ?? "");
				const pkg = SHOP_PACKAGES.find((p) => p.id === productId);
				if (!pkg) return { exception: [1, "mock: PRODUCT_NOT_FOUND"] };
				// Real ProductDetail shape (APK thrift 26.18.2): 1 id,
				// 11 name, 21 latestVersion, 95 productProperty union
				// {1 stickerProperty {9 stickerIds, 16
				// availableForCombinationSticker, 17
				// combinationStickerProperty {1 useType}},
				// 3 sticonProperty {2 sticonIds}}.
				const property = pkg.sticonIds
					? [[12, 3, [[15, 2, [11, pkg.sticonIds]]]]]
					: [[12, 1, [
						[15, 9, [11, Array.from({ length: pkg.stickerSize }, (_, i) => String(pkg.stickerStart + i))]],
						[2, 16, true],
						[12, 17, [[8, 1, pkg.combinationUseType ?? 1]]],
					]]];
				return {
					fields: [[12, 0, [
						[11, 1, pkg.id],
						[11, 11, pkg.name],
						[10, 21, 1],
						[12, 95, property],
					]]],
				};
			}
			case "canCreateCombinationSticker": {
				const req = args?.[1] ?? {};
				const packageIds = (req[1] ?? []).map(String);
				const usable = packageIds.filter((id) => id === "1" || id === "2");
				return { fields: [[12, 0, [
					[2, 1, usable.length > 0],
					[15, 2, [11, usable]],
				]]] };
			}
			case "isStickerAvailableForCombinationSticker": {
				const req = args?.[1] ?? {};
				const packageId = String(req[1] ?? "");
				const available = packageId === "1" || packageId === "2";
				const useType = packageId === "2" ? 2 : available ? 1 : 0;
				return { fields: [[12, 0, [
					[2, 1, available],
					[12, 2, [[8, 1, useType]]],
				]]] };
			}
			case "createCombinationSticker": {
				// Real form (thrift 26.18.2): args { 2: request } --
				// decoded args are keyed by field id (src/thrift.mjs),
				// so the request is args[2], not args[1] (that is
				// canCreateCombinationSticker's request fid). An empty
				// args (the old linejs bug: arguments sent empty, the
				// real server answered UNKNOWN) must fail here too,
				// as must any missing/mistyped required field:
				// request { 1: metadata, 2: stickers,
				//   3: idOfPreviousVersionOfCombinationSticker? }
				// metadata { 1: version i64, 2: canvasWidth double,
				//   3: canvasHeight double, 4: stickerLayouts }
				// stickerLayout { 1: layoutInfo { 1: width, 2: height,
				//     3: rotation, 4: x, 5: y (all double) },
				//   2: stickerInfo { 1: stickerId i64, 2: productId i64,
				//     3: stickerHash?, 4: stickerOptions?,
				//     5: stickerVersion i64 } }
				// stickerData { 1: packageId string, 2: stickerId string,
				//   3: version i64 }
				/** @param {string} what @returns {RpcResult} */
				const bad = (what) => ({
					exception: [1, `mock: createCombinationSticker invalid request: ${what}`],
				});
				/** @param {any} v @returns {boolean} */
				const isStruct = (v) => typeof v === "object" && v !== null && !Array.isArray(v) && !Buffer.isBuffer(v);
				/** @param {any} v @returns {boolean} i64 as decoded: integer number, or bigint when unsafe */
				const isI64 = (v) => typeof v === "bigint" || (typeof v === "number" && Number.isInteger(v));
				/** @param {any} v @returns {boolean} */
				const isDouble = (v) => typeof v === "number" && Number.isFinite(v);
				/** @param {any} v @returns {boolean} */
				const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

				const req = args?.[2];
				if (!isStruct(req)) return bad("missing request (args field 2)");
				if (req[3] !== undefined && typeof req[3] !== "string") {
					return bad("idOfPreviousVersionOfCombinationSticker (request.3) must be a string");
				}

				const metadata = req[1];
				if (!isStruct(metadata)) return bad("missing metadata (request.1)");
				if (!isI64(metadata[1])) return bad("metadata.version (metadata.1) must be i64");
				if (!isDouble(metadata[2]) || metadata[2] <= 0) {
					return bad("metadata.canvasWidth (metadata.2) must be a positive double");
				}
				if (!isDouble(metadata[3]) || metadata[3] <= 0) {
					return bad("metadata.canvasHeight (metadata.3) must be a positive double");
				}
				const layouts = metadata[4];
				if (!Array.isArray(layouts) || layouts.length < 1 || layouts.length > 6) {
					return bad("metadata.stickerLayouts (metadata.4) must be a list of 1-6 layouts");
				}
				for (const [i, layout] of layouts.entries()) {
					const at = `metadata.stickerLayouts[${i}]`;
					if (!isStruct(layout)) return bad(`${at} must be a struct`);
					const layoutInfo = layout[1];
					if (!isStruct(layoutInfo)) return bad(`${at}.layoutInfo (layout.1) missing`);
					if (!isDouble(layoutInfo[1]) || layoutInfo[1] <= 0) {
						return bad(`${at}.layoutInfo.width must be a positive double`);
					}
					if (!isDouble(layoutInfo[2]) || layoutInfo[2] <= 0) {
						return bad(`${at}.layoutInfo.height must be a positive double`);
					}
					for (const [fid, field] of [[3, "rotation"], [4, "x"], [5, "y"]]) {
						if (layoutInfo[fid] !== undefined && !isDouble(layoutInfo[fid])) {
							return bad(`${at}.layoutInfo.${field} must be a double`);
						}
					}
					const stickerInfo = layout[2];
					if (!isStruct(stickerInfo)) return bad(`${at}.stickerInfo (layout.2) missing`);
					if (!isI64(stickerInfo[1])) return bad(`${at}.stickerInfo.stickerId must be i64`);
					if (!isI64(stickerInfo[2])) return bad(`${at}.stickerInfo.productId must be i64`);
					for (const [fid, field] of [[3, "stickerHash"], [4, "stickerOptions"]]) {
						if (stickerInfo[fid] !== undefined && typeof stickerInfo[fid] !== "string") {
							return bad(`${at}.stickerInfo.${field} must be a string`);
						}
					}
					if (stickerInfo[5] !== undefined && !isI64(stickerInfo[5])) {
						return bad(`${at}.stickerInfo.stickerVersion must be i64`);
					}
				}

				const stickers = req[2];
				if (!Array.isArray(stickers) || stickers.length < 1 || stickers.length > 6) {
					return bad("stickers (request.2) must be a list of 1-6 stickers");
				}
				if (layouts.length !== stickers.length) {
					return bad(
						`metadata.stickerLayouts count (${layouts.length}) != stickers count (${stickers.length})`,
					);
				}
				for (const [i, sticker] of stickers.entries()) {
					const at = `stickers[${i}]`;
					if (!isStruct(sticker)) return bad(`${at} must be a struct`);
					if (!isNonEmptyString(sticker[1])) return bad(`${at}.packageId (sticker.1) must be a non-empty string`);
					if (!isNonEmptyString(sticker[2])) return bad(`${at}.stickerId (sticker.2) must be a non-empty string`);
					if (!isI64(sticker[3])) return bad(`${at}.version (sticker.3) must be i64`);
				}

				const id = `combination-${stickers.map((st) => st[2]).join("-")}-${Date.now() % 100000}`;
				return { fields: [[12, 0, [[11, 1, id]]]] };
			}
			default:
				return { exception: [1, `mock: shop method not implemented: ${name}`] };
		}
	}

	// ---------- Square RPC (/SQ1) ----------
	// Request structs arrive as arg1 (args[1] = the `request` field).
	// Sync tokens are mock-shaped: "mock-sq-sync-<eventSeq>" for
	// fetchMyEvents / FORWARD chat events, "mock-sq-before-<messageId>"
	// as the per-event syncToken of synthesized history events, which
	// is the anchor fetchSquareChatEvents BACKWARD walks with.
	// fetchSquareChatEvents follows the real server (measured
	// 2026-12-21): no direction + no syncToken = latest page ascending
	// (+ syncToken/continuationToken); BACKWARD + no syncToken = 0
	// events, syncToken only; BACKWARD + oldest event's syncToken =
	// older page descending.

	/** @template T @param {T[]} items @param {string} [continuationToken] @param {number} [limit] @returns {{ slice: T[], continuationToken: string | undefined }} */
	#page(items, continuationToken, limit) {
		const offset = Math.max(0, Number(String(continuationToken ?? "").replace("mock-cont-", "")) || 0);
		const size = Math.min(1000, Math.max(1, limit ?? 100));
		const slice = items.slice(offset, offset + size);
		return {
			slice,
			continuationToken:
				offset + size < items.length ? `mock-cont-${offset + size}` : undefined,
		};
	}

	/** @param {string} [token] @returns {number | null} */
	#parseSyncSeq(token) {
		const m = /^mock-sq-(?:sync|cont)-(\d+)$/.exec(String(token ?? ""));
		return m ? Number(m[1]) : null;
	}

	/** @param {number} cursorSeq @param {number} [limit] @param {string} [chatMid] @returns {{ events: MockSquareEvent[], syncToken: string, continuationToken: string | undefined }} */
	#eventsAfter(cursorSeq, limit, chatMid) {
		const size = Math.min(1000, Math.max(1, limit ?? 100));
		const all = this.state.squareEvents.filter(
			(ev) => ev.seq > cursorSeq && (!chatMid || ev.squareChatMid === chatMid),
		);
		const events = all.slice(0, size);
		const lastSeq = events.length ? events[events.length - 1].seq : cursorSeq;
		return {
			events,
			syncToken: `mock-sq-sync-${lastSeq}`,
			continuationToken: all.length > size ? `mock-sq-cont-${lastSeq}` : undefined,
		};
	}

	/** @param {{ events: MockSquareEvent[], syncToken: string, continuationToken: string | undefined }} result @returns {NestedArray} */
	#fetchEventsFields({ events, syncToken, continuationToken }) {
		return [
			[
				12,
				0,
				[
					[12, 1, [[10, 1, 1], [10, 2, 3600000]]], // subscription
					[15, 2, [12, events.map((ev) => this.#squareEventFields(ev))]],
					[11, 3, syncToken],
					[11, 4, continuationToken],
				],
			],
		];
	}

	/**
	 * Synthesize history events from current messages (unsent ones
	 * carry state=UNSENT with the body cleared; reactions/read
	 * state are current).
	 * Each event's syncToken is "mock-sq-before-<messageId>", usable as
	 * the BACKWARD anchor for the next older page.
	 * @param {MockSquareChat} chat @param {MockMessage[]} msgs
	 * @returns {MockSquareEvent[]}
	 */
	#squareHistoryEvents(chat, msgs) {
		return msgs.map((m) => ({
			seq: 0,
			createdTime: m.createdTime,
			type: this.#isSelfSquareMember(m.from) ? 1 : 0,
			squareChatMid: chat.squareChatMid,
			squareMid: chat.squareMid,
			messageId: m.id,
			message: m,
			senderDisplayName: this.#senderDisplayName(m.from),
			syncToken: `mock-sq-before-${m.id}`,
		}));
	}

	/**
	 * Apply updateSquareMember(s) attrs to a stored member. Only
	 * fields named in updatedAttrs change (the official client sends
	 * a full copy / minimal object and relies on this). A
	 * membershipState leaving JOINED also drops the member from the
	 * Square's chats.
	 * @param {MockSquareMember} member @param {number[]} attrs
	 * @param {ThriftStruct} wire SquareMember struct by fid
	 * @returns {void}
	 */
	#applySquareMemberAttrs(member, attrs, wire) {
		const prevRole = member.role ?? 10;
		for (const attr of attrs) {
			switch (Number(attr)) {
				case 1: member.displayName = wire[3] ?? member.displayName; break;
				case 2: member.profileImageObsHash = wire[4] ?? ""; break;
				case 3: member.ableToReceiveMessage = wire[5] ?? true; break;
				case 5: member.membershipState = wire[7] ?? member.membershipState; break;
				case 6: member.role = wire[8] ?? member.role; break;
				case 8: member.selfIntroduction = wire[13]; break;
				case 9: member.socialMediaAccountUrls = wire[14] ?? []; break;
				default: break; // PREFERENCE etc: accepted, not modelled
			}
		}
		member.revision = Number(member.revision ?? 1) + 1;
		if ((member.membershipState ?? 2) !== 2) {
			for (const chat of this.state.squareChats) {
				if (chat.squareMid === member.squareMid) {
					chat.memberMids = chat.memberMids.filter(
						(m) => m !== member.squareMemberMid,
					);
				}
			}
		}
		this.#pushSquareMemberUpdate(member);
		if (member.userMid === SELF_MID && (member.role ?? 10) !== prevRole) {
			// Notification payloads go to the promoted/demoted member.
			this.#pushSquareEvent({
				type: member.role === 2 ? 23 : member.role === 1 ? 24 : 25,
				squareMid: member.squareMid,
				squareMemberMid: member.squareMemberMid,
			});
		}
	}

	/** Default (SQUARE_DEFAULT) chat of a Square, else its first chat.
	 * @param {string} squareMid @returns {MockSquareChat | undefined} */
	#defaultSquareChat(squareMid) {
		const chats = this.state.squareChats.filter((c) => c.squareMid === squareMid);
		return chats.find((c) => c.type === 4) ?? chats[0];
	}

	/** @param {string} path @param {string} name @param {ThriftStruct} args @param {any} arg1 @returns {RpcResult} */
	#squareRpc(path, name, args, arg1) {
		const S = this.state;
		const req = arg1 ?? {};
		switch (name) {
			case "getJoinedSquares": {
				const { slice, continuationToken } = this.#page(this.#joinedSquares(), req[2], req[3]);
				const members = {};
				const authorities = {};
				const statuses = {};
				const noteStatuses = {};
				for (const sq of slice) {
					const self = this.#selfSquareMember(sq.mid);
					if (self) members[sq.mid] = this.#squareMemberFields(self);
					authorities[sq.mid] = this.#squareAuthorityFields(sq.mid);
					statuses[sq.mid] = this.#squareStatusFields(sq);
					noteStatuses[sq.mid] = this.#noteStatusFields(sq.mid);
				}
				return {
					fields: [
						[
							12,
							0,
							[
								[15, 1, [12, slice.map((sq) => this.#squareFields(sq))]],
								[13, 2, [11, 12, members]],
								[13, 3, [11, 12, authorities]],
								[13, 4, [11, 12, statuses]],
								[11, 5, continuationToken],
								[13, 6, [11, 12, noteStatuses]],
							],
						],
					],
				};
			}
			case "getJoinedSquareChats": {
				const { slice, continuationToken } = this.#page(this.#joinedSquareChats(), req[2], req[3]);
				const chatMembers = {};
				const statuses = {};
				for (const chat of slice) {
					chatMembers[chat.squareChatMid] = this.#squareChatMemberFields(chat);
					statuses[chat.squareChatMid] = this.#squareChatStatusFields(chat);
				}
				return {
					fields: [
						[
							12,
							0,
							[
								[15, 1, [12, slice.map((c) => this.#squareChatFields(c))]],
								[13, 2, [11, 12, chatMembers]],
								[13, 3, [11, 12, statuses]],
								[11, 4, continuationToken],
							],
						],
					],
				};
			}
			case "getSquareChatMembers": {
				const chat = this.#squareChatOf(req[1]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const members = chat.memberMids
					.map((mid) => this.#squareMemberOf(mid))
					.filter(Boolean);
				const { slice, continuationToken } = this.#page(members, req[2], req[3]);
				const contentsAttributes = {};
				for (const m of slice) contentsAttributes[m.squareMemberMid] = 1; // NONE
				return {
					fields: [
						[
							12,
							0,
							[
								[15, 1, [12, slice.map((m) => this.#squareMemberFields(m))]],
								[11, 2, continuationToken],
								[13, 3, [11, 8, contentsAttributes]],
							],
						],
					],
				};
			}
			case "getSquare": {
				// GetSquareRequest.mid is field 2 (not 1).
				const sq = this.#squareOf(req[2] ?? req[1]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				const self = this.#selfSquareMember(sq.mid);
				return {
					fields: [
						[
							12,
							0,
							[
								[12, 1, this.#squareFields(sq)],
								[12, 2, self ? this.#squareMemberFields(self) : undefined],
								[12, 3, this.#squareAuthorityFields(sq.mid)],
								[12, 4, this.#squareStatusFields(sq)],
								[12, 5, this.#squareFeatureSetFields(sq)],
								[12, 6, this.#noteStatusFields(sq.mid)],
							],
						],
					],
				};
			}
			case "getSquareChat": {
				const chat = this.#squareChatOf(req[1]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				return {
					fields: [
						[
							12,
							0,
							[
								[12, 1, this.#squareChatFields(chat)],
								[12, 2, this.#squareChatMemberFields(chat)],
								[12, 3, this.#squareChatStatusFields(chat)],
							],
						],
					],
				};
			}
			case "getSquareMember": {
				// GetSquareMemberRequest.squareMemberMid is field 2.
				const member = this.#squareMemberOf(req[2] ?? req[1]);
				if (!member) return this.#squareException(404, "mock: square member not found");
				return {
					fields: [
						[
							12,
							0,
							[
								[12, 1, this.#squareMemberFields(member)],
								[12, 2, [[8, 1, 1], [10, 2, 1]]], // relation NONE
								[8, 4, 1], // contentsAttribute NONE
							],
						],
					],
				};
			}
			case "getSquareMembers": {
				// GetSquareMembersRequest.mids is field 2 (list<string>);
				// response field 1 is map<string, SquareMember>. Unknown
				// mids are simply absent from the map.
				const members = {};
				for (const mid of req[2] ?? []) {
					const member = this.#squareMemberOf(mid);
					if (member) members[mid] = this.#squareMemberFields(member);
				}
				return {
					fields: [
						[
							12,
							0,
							[
								[13, 1, [11, 12, members]],
							],
						],
					],
				};
			}
			case "fetchSquareChatEvents": {
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const limit = Math.min(1000, Math.max(1, req[4] ?? 100));
				const direction = req[5]; // 1 FORWARD, 2 BACKWARD, omitted = initial/poll
				const headSyncToken = `mock-sq-sync-${this.state.squareEventSeq}`;
				// A history continuationToken handed back also walks older.
				const contAnchor = /^mock-sq-before-\d+$/.test(String(req[7] ?? ""))
					? req[7]
					: undefined;
				if (direction === 2 || contAnchor) {
					const anchor = req[3] ?? contAnchor;
					// BACKWARD without a syncToken anchor: 0 events,
					// syncToken only (real server, measured 2026-12-21).
					if (!anchor) {
						return {
							fields: this.#fetchEventsFields({
								events: [],
								syncToken: headSyncToken,
								continuationToken: undefined,
							}),
						};
					}
					const before = /^mock-sq-before-(\d+)$/.exec(String(anchor));
					if (!before) {
						return this.#squareException(400, "mock: unknown syncToken");
					}
					// inclusive (fid 6, BooleanState ON=2) includes the
					// anchor message itself; default excludes it.
					const inclusive = req[6] === 2;
					const msgs = this.#squareMessagesIn(chat.squareChatMid).filter((m) =>
						inclusive
							? BigInt(m.id) <= BigInt(before[1])
							: BigInt(m.id) < BigInt(before[1]),
					);
					const page = msgs.slice(-limit);
					return {
						fields: this.#fetchEventsFields({
							// Older page in descending order (real form).
							events: this.#squareHistoryEvents(chat, [...page].reverse()),
							syncToken: page.length ? `mock-sq-before-${page[0].id}` : anchor,
							continuationToken:
								msgs.length > page.length && page.length
									? `mock-sq-before-${page[0].id}`
									: undefined,
						}),
					};
				}
				if (!req[3] && !req[7]) {
					// Initial fetch (direction omitted, no syncToken):
					// latest page ascending + syncToken/continuationToken.
					// Explicit FORWARD without a token is unmeasured;
					// treated the same.
					const msgs = this.#squareMessagesIn(chat.squareChatMid);
					const page = msgs.slice(-limit);
					return {
						fields: this.#fetchEventsFields({
							events: this.#squareHistoryEvents(chat, page),
							syncToken: headSyncToken,
							continuationToken:
								msgs.length > page.length && page.length
									? `mock-sq-before-${page[0].id}`
									: undefined,
						}),
					};
				}
				// Poll for newer events after the syncToken.
				const cursorToken = req[7] ?? req[3];
				const cursor = this.#parseSyncSeq(cursorToken);
				if (cursor === null) {
					return this.#squareException(400, "mock: unknown syncToken");
				}
				return {
					fields: this.#fetchEventsFields(
						this.#eventsAfter(cursor, limit, chat.squareChatMid),
					),
				};
			}
			case "fetchMyEvents": {
				const cursorToken = req[4] ?? req[2];
				if (!cursorToken) {
					// Bootstrap: replay from the first event so the client
					// can reconstruct joined Squares/SquareChats from the
					// NOTIFIED_CREATE_* events (continuationToken pages).
					return { fields: this.#fetchEventsFields(this.#eventsAfter(0, req[3])) };
				}
				const cursor = this.#parseSyncSeq(cursorToken);
				if (cursor === null) {
					return this.#squareException(400, "mock: unknown syncToken");
				}
				return { fields: this.#fetchEventsFields(this.#eventsAfter(cursor, req[3])) };
			}
			case "sendMessage": {
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const inner = req[3]?.[1] ?? {};
				const self = this.#selfSquareMember(chat.squareMid);
				const message = {
					id: this.#nextMessageId(),
					from: self?.squareMemberMid ?? SELF_MID,
					to: chat.squareChatMid,
					toType: 4, // SQUARE_CHAT
					createdTime: Date.now(),
					text: inner[10],
					contentType: inner[15] ?? 0,
					contentMetadata: inner[18] ?? {},
					relatedMessageId: inner[21],
					messageRelationType: inner[22],
					relatedMessageServiceCode: inner[24],
					hasContent: inner[14] ?? false,
					readCount: 0,
					reactions: [],
					readBySelf: true,
				};
				this.#addSquareMessage(message, 1); // SEND_MESSAGE
				return {
					fields: [[12, 0, [[12, 1, this.#squareMessageFields(message)]]]],
				};
			}
			case "getSquareChatAnnouncements": {
				// req { 2: squareChatMid } ->
				// GetSquareChatAnnouncementsResponse { 1: announcements }
				const list = S.announcements.get(req[2]) ?? [];
				return {
					fields: [[12, 0, [[15, 1, [12, list.map((a) => this.#squareAnnouncementFields(a))]]]]],
				};
			}
			case "createSquareChatAnnouncement": {
				// req { 1: reqSeq, 2: squareChatMid,
				// 3: squareChatAnnouncement { 1: announcementSeq,
				// 2: type, 3: contents { 1: textMessage... {
				// 1: messageId, 2: text, 3: senderSquareMemberMid,
				// 4: createdAt } }, 4: createdAt, 5: creator } }
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const inner = req[3] ?? {};
				const contents = inner[3]?.[1] ?? {};
				const self = this.#selfSquareMember(chat.squareMid);
				const announcement = {
					seq: ++S.announcementSeq,
					type: inner[2] ?? 0,
					text: contents[2] ?? "",
					creatorMid: inner[5] ?? self?.squareMemberMid ?? SELF_MID,
					createdTime: Number(inner[4] ?? contents[4] ?? Date.now()),
					messageId: contents[1],
					senderMid: contents[3],
				};
				S.announcements.set(chat.squareChatMid, [
					...(S.announcements.get(chat.squareChatMid) ?? []),
					announcement,
				]);
				this.#pushSquareEvent({
					type: 37, // NOTIFIED_UPDATE_SQUARE_CHAT_ANNOUNCEMENT
					squareChatMid: chat.squareChatMid,
					announcementSeq: announcement.seq,
				});
				return {
					fields: [[12, 0, [[12, 1, this.#squareAnnouncementFields(announcement)]]]],
				};
			}
			case "deleteSquareChatAnnouncement": {
				// req { 2: squareChatMid, 3: announcementSeq }
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const seq = Number(req[3]);
				const list = S.announcements.get(chat.squareChatMid) ?? [];
				if (!list.some((a) => a.seq === seq)) {
					return this.#squareException(404, "mock: announcement not found");
				}
				S.announcements.set(
					chat.squareChatMid,
					list.filter((a) => a.seq !== seq),
				);
				this.#pushSquareEvent({
					type: 37, // NOTIFIED_UPDATE_SQUARE_CHAT_ANNOUNCEMENT
					squareChatMid: chat.squareChatMid,
					announcementSeq: seq,
				});
				return { fields: [[12, 0, []]] }; // empty response struct
			}
			case "markAsRead": {
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const messageId = String(req[4] ?? "0");
				for (const m of this.#squareMessagesIn(chat.squareChatMid)) {
					if (BigInt(m.id) <= BigInt(messageId)) m.readBySelf = true;
				}
				chat.markedAsReadMessageId = messageId;
				this.#pushSquareEvent({
					type: 6, // NOTIFIED_MARK_AS_READ
					squareChatMid: chat.squareChatMid,
					messageId,
					sMemberMid: this.#selfSquareMember(chat.squareMid)?.squareMemberMid,
				});
				return { fields: [[12, 0, []]] }; // empty MarkAsReadResponse
			}
			case "reactToMessage": {
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const messageId = String(req[3]);
				const reactionType = req[4] ?? 2;
				const m = S.squareMessages.find(
					(x) => x.id === messageId && x.to === chat.squareChatMid,
				);
				if (!m) return this.#squareException(404, "mock: message not found");
				const self = this.#selfSquareMember(chat.squareMid);
				m.reactions = (m.reactions ?? []).filter(
					(r) => r.fromUserMid !== self?.squareMemberMid,
				);
				const now = Date.now();
				if (reactionType !== 1) {
					// 1 = UNDO
					m.reactions.push({
						fromUserMid: self?.squareMemberMid ?? SELF_MID,
						atMillis: now,
						reactionType,
					});
				}
				this.#pushSquareEvent({
					type: 41, // MUTATE_MESSAGE with the updated reactions
					squareChatMid: chat.squareChatMid,
					messageId,
					message: m,
				});
				return {
					fields: [
						[
							12,
							0,
							[
								[
									12,
									1,
									[
										[8, 1, reactionType],
										[12, 2, self ? this.#squareMemberFields(self) : undefined],
										[10, 3, now],
										[10, 4, now],
									],
								],
								[12, 2, this.#reactionStatusFields(m)],
							],
						],
					],
				};
			}
			case "unsendMessage":
			case "destroyMessage": {
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const messageId = String(name === "unsendMessage" ? req[3] : req[4]);
				const idx = S.squareMessages.findIndex(
					(x) => x.id === messageId && x.to === chat.squareChatMid,
				);
				if (idx === -1) return this.#squareException(404, "mock: message not found");
				if (name === "unsendMessage" && !this.#isSelfSquareMember(S.squareMessages[idx].from)) {
					return this.#squareException(403, "mock: can only unsend own message");
				}
				const removed = S.squareMessages[idx];
				removed.unsent = true;
				this.#pushSquareEvent({
					type: 5, // NOTIFIED_DESTROY_MESSAGE
					squareChatMid: chat.squareChatMid,
					messageId: removed.id,
				});
				if (name === "destroyMessage") return { fields: [[12, 0, []]] };
				return {
					fields: [
						[
							12,
							0,
							[[12, 1, this.#squareMessageFields(removed, 4)]],
						],
					],
				};
			}
			case "updateSquareMember": {
				// { 2: updatedAttrs, 3: updatedPreferenceAttrs,
				// 4: squareMember } -> { 1: updatedAttrs,
				// 2: squareMember, 3: updatedPreferenceAttrs }
				const attrs = req[2] ?? [];
				const wire = req[4] ?? {};
				const member = this.#squareMemberOf(wire[1]);
				if (!member) return this.#squareException(404, "mock: square member not found");
				this.#applySquareMemberAttrs(member, attrs, wire);
				return {
					fields: [[12, 0, [
						[14, 1, [8, attrs]],
						[12, 2, this.#squareMemberFields(member)],
						[14, 3, [8, req[3] ?? []]],
					]]],
				};
			}
			case "updateSquareMembers": {
				// { 2: updatedAttrs, 3: members } -> { 1: updatedAttrs,
				// 2: editor, 3: members map<mid, SquareMember> }
				// Official co-admin grant sends minimal members
				// (empty displayName etc.) with attrs=[ROLE] only.
				const attrs = req[2] ?? [];
				const updated = {};
				let editor;
				for (const wire of req[3] ?? []) {
					const member = this.#squareMemberOf(wire[1]);
					if (!member) return this.#squareException(404, "mock: square member not found");
					this.#applySquareMemberAttrs(member, attrs, wire);
					updated[member.squareMemberMid] = this.#squareMemberFields(member);
					editor = editor ?? this.#selfSquareMember(member.squareMid);
				}
				return {
					fields: [[12, 0, [
						[14, 1, [8, attrs]],
						[12, 2, editor ? this.#squareMemberFields(editor) : undefined],
						[13, 3, [11, 12, updated]],
					]]],
				};
			}
			case "searchSquareMembers": {
				// { 2: squareMid, 3: searchOption { 1: membershipState,
				// 2: memberRoles, 3: displayName, 6: chatMidToExcludeMembers,
				// 7: includingMe, 9: includingMeOnlyMatch },
				// 4: continuationToken, 5: limit }
				// -> { 1: members, 2: revision, 3: continuationToken,
				// 4: totalCount }
				const sq = this.#squareOf(req[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				const option = req[3] ?? {};
				const excludeChat = option[6] ? this.#squareChatOf(option[6]) : undefined;
				let members = S.squareMembers.filter((m) => m.squareMid === sq.mid);
				if (option[1] !== undefined) {
					members = members.filter((m) => (m.membershipState ?? 2) === option[1]);
				}
				if (Array.isArray(option[2]) && option[2].length) {
					members = members.filter((m) => option[2].includes(m.role ?? 10));
				}
				if (option[3]) {
					members = members.filter((m) => m.displayName.includes(option[3]));
				}
				if (excludeChat) {
					members = members.filter(
						(m) => !excludeChat.memberMids.includes(m.squareMemberMid),
					);
				}
				if (option[9]) {
					members = members.filter((m) => m.userMid === SELF_MID);
				} else if (option[7] === false) {
					members = members.filter((m) => m.userMid !== SELF_MID);
				}
				members = [...members].sort(
					(a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0)
						|| a.squareMemberMid.localeCompare(b.squareMemberMid),
				);
				const { slice, continuationToken } = this.#page(
					members, req[4], req[5] ?? 200,
				);
				return {
					fields: [[12, 0, [
						[15, 1, [12, slice.map((m) => this.#squareMemberFields(m))]],
						[10, 2, sq.revision ?? 1],
						[11, 3, continuationToken],
						[8, 4, members.length],
					]]],
				};
			}
			case "approveSquareMembers":
			case "rejectSquareMembers": {
				// { 2: squareMid, 3: requestedMemberMids } ->
				// { 1: approved/rejectedMembers, 2: status }
				const sq = this.#squareOf(req[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				const approve = name === "approveSquareMembers";
				const changed = [];
				for (const mid of req[3] ?? []) {
					const member = this.#squareMemberOf(mid);
					if (!member || member.squareMid !== sq.mid
						|| (member.membershipState ?? 2) !== 1) continue;
					member.membershipState = approve ? 2 : 3; // JOINED / REJECTED
					member.revision = Number(member.revision ?? 1) + 1;
					if (approve) {
						const chat = this.#defaultSquareChat(sq.mid);
						if (chat && !chat.memberMids.includes(member.squareMemberMid)) {
							chat.memberMids.push(member.squareMemberMid);
						}
					}
					this.#pushSquareMemberUpdate(member);
					changed.push(member);
				}
				this.#pushSquareEvent({ type: 9, squareMid: sq.mid }); // status
				return {
					fields: [[12, 0, [
						[15, 1, [12, changed.map((m) => this.#squareMemberFields(m))]],
						[12, 2, this.#squareStatusFields(sq)],
					]]],
				};
			}
			case "leaveSquare": {
				// { 2: squareMid } -> {} ; self becomes LEFT and drops
				// out of every chat of the Square.
				const sq = this.#squareOf(req[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				const self = this.#selfSquareMember(sq.mid);
				if (!self || (self.membershipState ?? 2) !== 2) {
					return this.#squareException(403, "mock: not a joined member");
				}
				for (const chat of S.squareChats.filter((c) => c.squareMid === sq.mid)) {
					if (!chat.memberMids.includes(self.squareMemberMid)) continue;
					chat.memberMids = chat.memberMids.filter(
						(m) => m !== self.squareMemberMid,
					);
					this.#pushSquareEvent({
						type: 4, // NOTIFIED_LEAVE_SQUARE_CHAT
						squareChatMid: chat.squareChatMid,
						squareMid: sq.mid,
						squareMemberMid: self.squareMemberMid,
						squareMember: { ...self, membershipState: 4 },
						sayGoodbye: false,
					});
				}
				self.membershipState = 4; // LEFT
				self.revision = Number(self.revision ?? 1) + 1;
				this.#pushSquareMemberUpdate(self);
				return { fields: [[12, 0, []]] };
			}
			case "leaveSquareChat": {
				// { 2: squareChatMid, 3: sayGoodbye,
				// 4: squareChatMemberRevision } -> {}
				const chat = this.#squareChatOf(req[2]);
				if (!chat) return this.#squareException(404, "mock: square chat not found");
				const self = this.#selfSquareMember(chat.squareMid);
				if (!self || !chat.memberMids.includes(self.squareMemberMid)) {
					return this.#squareException(403, "mock: not a chat member");
				}
				chat.memberMids = chat.memberMids.filter(
					(m) => m !== self.squareMemberMid,
				);
				this.#pushSquareEvent({
					type: 4, // NOTIFIED_LEAVE_SQUARE_CHAT
					squareChatMid: chat.squareChatMid,
					squareMid: chat.squareMid,
					squareMemberMid: self.squareMemberMid,
					squareMember: { ...self },
					sayGoodbye: req[3] ?? false,
				});
				return { fields: [[12, 0, []]] };
			}
			case "getInvitationTicketUrl": {
				// { 2: mid } -> { 1: invitationURL }. mid may be the
				// Square mid or a SquareChat mid (unit unconfirmed on
				// the real server); both resolve in the mock.
				const sq = this.#squareOf(req[2]);
				const chat = sq ? undefined : this.#squareChatOf(req[2]);
				const url = sq?.invitationURL ?? chat?.invitationUrl
					?? (chat ? this.#squareOf(chat.squareMid)?.invitationURL : undefined);
				if (!url) return this.#squareException(404, "mock: invitation ticket not found");
				return { fields: [[12, 0, [[11, 1, url]]]] };
			}
			case "inviteToSquare": {
				// { 2: squareMid, 3: invitees (user mids),
				// 4: squareChatMid } -> {}. Mock semantics: an invited
				// friend becomes a JOIN_REQUESTED member (joinMessage
				// marks the invitation) so the approve/reject flow can
				// complete them into the Square in single-user QA.
				const sq = this.#squareOf(req[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				for (const userMid of req[3] ?? []) {
					const existing = S.squareMembers.find(
						(m) => m.squareMid === sq.mid && m.userMid === userMid,
					);
					if (existing) {
						if ([3, 4, 5].includes(existing.membershipState ?? 2)) {
							existing.membershipState = 1;
							existing.joinMessage = "招待中（モック）";
							existing.revision = Number(existing.revision ?? 1) + 1;
							this.#pushSquareMemberUpdate(existing);
						}
						continue;
					}
					const friend = S.friends.find((f) => f.mid === userMid);
					const member = {
						squareMemberMid: `p${(S.squareMemberSeq++).toString(16).padStart(32, "0")}`,
						squareMid: sq.mid,
						displayName: friend?.displayName ?? "招待中ユーザー",
						profileImageObsHash: "",
						role: 10,
						membershipState: 1, // JOIN_REQUESTED
						ableToReceiveMessage: true,
						revision: 1,
						joinMessage: "招待中（モック）",
						createdAt: Date.now(),
						userMid,
					};
					S.squareMembers.push(member);
					this.#pushSquareMemberUpdate(member);
				}
				return { fields: [[12, 0, []]] };
			}
			case "createSquare": {
				// { 1: reqSeq, 2: square { 2: name, 3: welcomeMessage,
				// 4: profileImageObsHash, 5: desc, 6: searchable,
				// 7: type, 8: categoryId, 11: ableToUseInvitationTicket,
				// 14: joinMethod { 1: type, 2: value { 1: approvalValue
				// { 1: message }, 2: codeValue { 1: code } } },
				// 15: adultOnly, 16: svcTags },
				// 3: creator { 3: displayName, 4: profileImageObsHash,
				// 5: ableToReceiveMessage, 13: selfIntroduction,
				// 14: socialMediaAccountUrls } }
				// -> CreateSquareResponse (fids 1-10: square, creator,
				// authority, status, featureSet, noteStatus, squareChat,
				// squareChatStatus, squareChatMember,
				// squareChatFeatureSet). Materializes the Square, the
				// creator as its ADMIN member and a SQUARE_DEFAULT chat
				// (named after the Square) into the seed state, and
				// pushes NOTIFIED_CREATE_SQUARE_MEMBER (15) +
				// NOTIFIED_CREATE_SQUARE_CHAT_MEMBER (16) so list RPCs
				// and the fetchMyEvents replay see it like a joined
				// seed Square. A CODE joinMethod without a code gets a
				// generated mock code (the linejs wrapper sends only
				// the type; real-server behaviour is unverified) so
				// checkJoinCode/joinSquare stay usable; the creator
				// (ADMIN) sees it in the response like any admin.
				const wireSquare = req[2] ?? {};
				const wireCreator = req[3] ?? {};
				const name = typeof wireSquare[2] === "string" ? wireSquare[2] : "";
				if (!name.trim()) {
					return this.#squareException(400, "mock: square name required");
				}
				const joinMethodType = wireSquare[14]?.[1] ?? 0;
				if (![0, 1, 2].includes(joinMethodType)) {
					return this.#squareException(
						400,
						`mock: invalid joinMethod type ${joinMethodType}`,
					);
				}
				const now = Date.now();
				const squareSeq = S.squareSeq++;
				const invitationTicket = `mock-square-ticket-created-${squareSeq}`;
				const invitationURL = `https://line.me/ti/g2/${invitationTicket}`;
				/** @type {MockSquare} */
				const sq = {
					mid: `s${squareSeq.toString(16).padStart(32, "0")}`,
					name,
					welcomeMessage: wireSquare[3] ?? "",
					profileImageObsHash: wireSquare[4] ?? "",
					desc: wireSquare[5] ?? "",
					searchable: wireSquare[6] ?? true,
					type: wireSquare[7] ?? 1, // OPEN
					categoryId: wireSquare[8] ?? 1,
					invitationTicket,
					invitationURL,
					ableToUseInvitationTicket: wireSquare[11] ?? true,
					revision: 1,
					state: 0, // ALIVE
					joinMethodType,
					joinApprovalMessage: joinMethodType === 1
						? wireSquare[14]?.[2]?.[1]?.[1]
						: undefined,
					joinCode: joinMethodType === 2
						? (wireSquare[14]?.[2]?.[2]?.[1]
							?? `mock-join-code-created-${squareSeq}`)
						: undefined,
					adultOnly: wireSquare[15] ?? 1, // BooleanState.OFF
					svcTags: Array.isArray(wireSquare[16]) ? wireSquare[16] : [],
					createdAt: now,
				};
				/** @type {MockSquareMember} */
				const creator = {
					squareMemberMid: `p${(S.squareMemberSeq++).toString(16).padStart(32, "0")}`,
					squareMid: sq.mid,
					displayName: wireCreator[3] || S.profile.displayName,
					profileImageObsHash: wireCreator[4] ?? "",
					role: 1, // ADMIN (the creator, whatever the wire says)
					membershipState: 2, // JOINED
					ableToReceiveMessage: wireCreator[5] ?? true,
					revision: 1,
					createdAt: now,
					selfIntroduction: wireCreator[13],
					socialMediaAccountUrls: Array.isArray(wireCreator[14])
						? wireCreator[14]
						: [],
					userMid: SELF_MID,
				};
				/** @type {MockSquareChat} */
				const chat = {
					squareChatMid: `m${(S.squareChatSeq++).toString(16).padStart(32, "0")}`,
					squareMid: sq.mid,
					type: 4, // SQUARE_DEFAULT
					name,
					chatImageObsHash: sq.profileImageObsHash,
					squareChatRevision: 1,
					maxMemberCount: 5000,
					state: 0, // ALIVE
					memberMids: [creator.squareMemberMid],
					invitationUrl: invitationURL,
					createdTime: now,
				};
				S.squares.push(sq);
				S.squareMembers.push(creator);
				S.squareChats.push(chat);
				this.#pushSquareEvent({ type: 15, squareMid: sq.mid });
				this.#pushSquareEvent({
					type: 16,
					squareChatMid: chat.squareChatMid,
					squareMid: sq.mid,
				});
				return {
					fields: [[12, 0, [
						[12, 1, this.#squareFields(sq)],
						[12, 2, this.#squareMemberFields(creator)],
						[12, 3, this.#squareAuthorityFields(sq.mid)],
						[12, 4, this.#squareStatusFields(sq)],
						[12, 5, this.#squareFeatureSetFields(sq)],
						[12, 6, this.#noteStatusFields(sq.mid)],
						[12, 7, this.#squareChatFields(chat)],
						[12, 8, this.#squareChatStatusFields(chat)],
						[12, 9, this.#squareChatMemberFields(chat, creator)],
						[12, 10, this.#squareChatFeatureSetFields(chat)],
					]]],
				};
			}
			case "joinSquare": {
				// { 2: squareMid, 3: member { 2: squareMid,
				// 3: displayName }, 4: squareChatMid,
				// 5: joinValue { 1: approvalValue { 1: message },
				// 2: codeValue { 1: code } },
				// 6: claimAdult } -> JoinSquareResponse (fids 1-9).
				// NONE -> JOINED. APPROVAL -> JOIN_REQUESTED with
				// the applicant answer in joinMessage. CODE -> JOINED
				// only when codeValue.code is a checkJoinCode-issued
				// joinToken for this Square (single-use, consumed
				// here) or the Square's join code itself; anything
				// else is FORBIDDEN and creates no member. An
				// already-JOINED member re-joining skips the check.
				const sq = this.#squareOf(req[2] ?? req[3]?.[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				let self = this.#selfSquareMember(sq.mid);
				if (self && (self.membershipState ?? 2) === 6) {
					return this.#squareException(403, "mock: BANNED member cannot join");
				}
				const joinMethodType = sq.joinMethodType ?? 0;
				const approval = joinMethodType === 1;
				if (joinMethodType === 2 && (self?.membershipState ?? 0) !== 2) {
					const code = req[5]?.[2]?.[1];
					const tokenOk = typeof code === "string"
						&& S.joinTokens.get(code) === sq.mid;
					if (!tokenOk && code !== sq.joinCode) {
						return this.#squareException(403, "mock: invalid join code");
					}
					if (tokenOk) S.joinTokens.delete(code);
				}
				if (!self) {
					self = {
						squareMemberMid: `p${(S.squareMemberSeq++).toString(16).padStart(32, "0")}`,
						squareMid: sq.mid,
						displayName: req[3]?.[3] ?? S.profile.displayName,
						profileImageObsHash: req[3]?.[4] ?? "",
						role: 10,
						membershipState: approval ? 1 : 2,
						ableToReceiveMessage: true,
						revision: 1,
						joinMessage: req[5]?.[1]?.[1],
						createdAt: Date.now(),
						userMid: SELF_MID,
					};
					S.squareMembers.push(self);
				} else if ((self.membershipState ?? 2) !== 2) {
					self.membershipState = approval ? 1 : 2;
					if (req[3]?.[3]) self.displayName = req[3][3];
					self.joinMessage = req[5]?.[1]?.[1] ?? self.joinMessage;
					self.revision = Number(self.revision ?? 1) + 1;
				}
				const chat = (req[4] ? this.#squareChatOf(req[4]) : undefined)
					?? this.#defaultSquareChat(sq.mid);
				const joined = (self.membershipState ?? 2) === 2;
				if (joined && chat && !chat.memberMids.includes(self.squareMemberMid)) {
					chat.memberMids.push(self.squareMemberMid);
				}
				if (joined) {
					this.#pushSquareEvent({ type: 15, squareMid: sq.mid });
					if (chat) {
						this.#pushSquareEvent({
							type: 16,
							squareChatMid: chat.squareChatMid,
							squareMid: sq.mid,
						});
						this.#pushSquareEvent({
							type: 2, // NOTIFIED_JOIN_SQUARE_CHAT
							squareChatMid: chat.squareChatMid,
							squareMid: sq.mid,
							squareMemberMid: self.squareMemberMid,
							squareMember: { ...self },
						});
					}
				} else {
					this.#pushSquareEvent({
						type: 21, // NOTIFICATION_JOIN_REQUEST
						squareMid: sq.mid,
						squareMemberMid: self.squareMemberMid,
						squareMember: { ...self },
						requestMemberName: self.displayName,
					});
				}
				return {
					fields: [[12, 0, [
						[12, 1, this.#squareFields(sq)],
						[12, 2, this.#squareAuthorityFields(sq.mid)],
						[12, 3, this.#squareStatusFields(sq)],
						[12, 4, this.#squareMemberFields(self)],
						[12, 5, this.#squareFeatureSetFields(sq)],
						[12, 6, this.#noteStatusFields(sq.mid)],
						[12, 7, chat ? this.#squareChatFields(chat) : undefined],
						[12, 8, chat ? this.#squareChatStatusFields(chat) : undefined],
						[12, 9, chat && joined
							? this.#squareChatMemberFields(chat, self)
							: undefined],
					]]],
				};
			}
			case "checkJoinCode": {
				// { 2: squareMid, 3: joinCode } -> { 1: joinToken }.
				// Only a CODE joinMethod Square with a matching code
				// issues a token; the token goes into joinSquare's
				// joinValue.codeValue.code (inferred flow, §8.4).
				const sq = this.#squareOf(req[2] ?? req[1]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				if ((sq.joinMethodType ?? 0) !== 2 || !sq.joinCode
					|| req[3] !== sq.joinCode) {
					return this.#squareException(403, "mock: invalid join code");
				}
				const joinToken = `mock-join-token-${++S.joinTokenSeq}`;
				S.joinTokens.set(joinToken, sq.mid);
				return { fields: [[12, 0, [[11, 1, joinToken]]]] };
			}
			case "findSquareByInvitationTicketV2":
			case "findSquareByInvitationTicket": {
				// V2 { 1: invitationTicket }, V1 { 2: invitationTicket }.
				// Response fids 1-8 (+10 freeTrialEligible on V2);
				// V2 chatStatus is WithoutMessage, V1 is full status.
				const ticket = name.endsWith("V2") ? req[1] : (req[2] ?? req[1]);
				if (ticket === "mock-square-ticket-age") {
					return this.#squareException(403, "年齢確認が完了していないため、このオープンチャットに参加できません。年齢確認を行ってください。");
				}
				const sq = S.squares.find(
					(x) => x.invitationTicket && x.invitationTicket === ticket,
				);
				if (!sq) return this.#squareException(404, "mock: invitation ticket not found");
				const chat = this.#defaultSquareChat(sq.mid);
				const self = this.#selfSquareMember(sq.mid);
				return {
					fields: [[12, 0, [
						[12, 1, this.#squareFields(sq)],
						[12, 2, self ? this.#squareMemberFields(self) : undefined],
						[12, 3, this.#squareAuthorityFields(sq.mid)],
						[12, 4, this.#squareStatusFields(sq)],
						[12, 5, this.#squareFeatureSetFields(sq)],
						[12, 6, this.#noteStatusFields(sq.mid)],
						[12, 7, chat ? this.#squareChatFields(chat) : undefined],
						[12, 8, chat
							? (name.endsWith("V2")
								? this.#squareChatStatusWithoutMessageFields(chat)
								: this.#squareChatStatusFields(chat))
							: undefined],
						[2, 10, false], // freeTrialEligible (V2)
					]]],
				};
			}
			case "getSquareAuthority": {
				// { 1: squareMid } -> { 1: authority }
				const sq = this.#squareOf(req[1] ?? req[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				return {
					fields: [[12, 0, [[12, 1, this.#squareAuthorityFields(sq.mid)]]]],
				};
			}
			case "getSquareEmid": {
				// { 1: squareMid } -> { 1: squareEmid } (LIFF query value)
				const sq = this.#squareOf(req[1] ?? req[2]);
				if (!sq) return this.#squareException(404, "mock: square not found");
				return {
					fields: [[12, 0, [[11, 1, `mock-square-emid-${sq.mid.slice(-8)}`]]]],
				};
			}
			default:
				return this.#squareException(501, `mock: NOT_IMPLEMENTED ${name} (${path})`);
		}
	}

	// ---------- SquareBot RPC (/BP1) ----------
	// getSquareBot only. Request struct arrives as arg1
	// (args[1] = the `req` field); GetSquareBotRequest.botMid is
	// field 1. Unknown botMid answers BotException BOT_NOT_FOUND
	// (real-server form unverified; the enum name is from
	// linejs-types).

	/** @param {string} path @param {string} name @param {any} arg1 @returns {RpcResult} */
	#squareBotRpc(path, name, arg1) {
		if (name !== "getSquareBot") {
			return this.#botException(2, `mock: NOT_AVAILABLE_API ${name} (${path})`);
		}
		const botMid = arg1?.[1];
		if (!botMid) return this.#botException(400, "mock: botMid required");
		const bot = this.#squareBotOf(botMid);
		if (!bot) return this.#botException(1, "mock: BOT_NOT_FOUND (unknown botMid)");
		return {
			fields: [[12, 0, [[12, 1, this.#squareBotFields(bot)]]]],
		};
	}

	// ---------- Channel RPC (/CH4): note channel tokens ----------

	/** @param {string} path @param {string} name @param {ThriftStruct} args @param {any} arg1 @returns {RpcResult} */
	#channelRpc(path, name, args, arg1) {
		if (name === "issueChannelToken" || name === "approveChannelAndIssueChannelToken") {
			// issueChannelToken_args { 1: channelId } at the top level.
			const channelId = String(typeof arg1 === "string" ? arg1 : (arg1?.[1] ?? ""));
			if (!channelId) return this.#channelException(0, "mock: channelId required");
			// Field 1 (token) and field 5 (channelAccessToken) are
			// distinct values on the real server; note REST and OBS
			// authenticate with the channelAccessToken. Both
			// issueChannelToken and approveChannelAndIssueChannelToken
			// share this path.
			const token = `mock-channel-token-${channelId}`;
			const channelAccessToken = `mock-channel-access-token-${channelId}`;
			this.state.channelTokens.add(token);
			this.state.channelTokens.add(channelAccessToken);
			return {
				fields: [
					[
						12,
						0,
						[
							[11, 1, token],
							[11, 2, `mock-channel-obs-token-${channelId}`],
							[10, 3, Date.now() + 3600000],
							[11, 4, `mock-channel-refresh-token-${channelId}`],
							[11, 5, channelAccessToken],
						],
					],
				],
			};
		}
		return this.#channelException(7, `mock: NOT_AVAILABLE_API ${name} (${path})`);
	}

	// ---------- HTTP layer ----------

	/** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res @returns {Promise<void>} */
	async #handle(req, res) {
		const url = new URL(req.url, "http://mock.invalid");
		// linejs OBS builds https://obs.line-apps.com//r/... (double slash).
		const path = url.pathname.replace(/\/{2,}/g, "/");
		const body = await readBody(req);
		this.#log({ method: req.method, path });
		// Client disconnect (e.g. QR-wait cancel) aborts held
		// checkQrCodeVerified/checkPinCodeVerified waiters. res
		// "close" fires on premature termination and after a normal
		// response; aborting then is harmless (waiter already gone).
		const abort = new AbortController();
		res.on("close", () => abort.abort());
		// requestPath keeps the query string for ctx.legy() forwarding
		// (path alone is the routing/service key).
		const ctx = { signal: abort.signal, requestPath: path + url.search };
		const send = (status, data, headers = {}) => {
			if (res.destroyed || res.writableEnded) return;
			res.writeHead(status, { server: "legy", ...headers });
			res.end(data);
		};
		const sendJson = (status, obj) =>
			send(status, JSON.stringify(obj), { "content-type": "application/json" });

		// Admin API (mock-only, JSON). Still no CORS headers.
		if (path.startsWith("/__mock__/")) {
			return this.#admin(req, path, body, sendJson);
		}

		// Note REST JSON mock (subpaths only; the bare /sn and
		// /ext/note/nt error pages below are unchanged).
		if (path.startsWith("/sn/api/") || path.startsWith("/ext/note/nt/api/")) {
			return this.#noteApi(req, url, path, body, sendJson);
		}

		// Album REST JSON mock (all operations are HTTP POST + x-lhm).
		if (path.startsWith("/ext/album/")) {
			return this.#albumApi(req, url, path, body, sendJson);
		}

		// Measured error pages.
		if (req.method === "GET") {
			if (path === "/sn" || path === "/eg" || path === "/ext/note/nt") {
				return send(400, NGINX_400, { "content-type": "text/html" });
			}
			if (path === "/hm") {
				return send(400, NGINX_400.slice(0, 90), { "content-type": "text/html" });
			}
			if (path === "/sn/" || path === "/eg/" || path === "/ext/note/nt/") {
				return send(404, WHITELABEL_404, { "content-type": "text/html" });
			}
			if (path === "/hm/") return send(200, "");
			if (path === "/api/v3p/rs" || path === "/api/v4p/rs" || path === "/api/v3/TalkService.do") {
				return send(404, NOT_ALLOWED, { "content-type": "text/html" });
			}
			if (path === "/LF1") return this.#lf1(req, sendJson);
			if (path.startsWith("/liff-app/")) return this.#liffAppPage(req, url, path, send);
			if (path === "/liff-consent") {
				return send(200, "<!doctype html><title>mock consent</title><p>モック同意画面</p>", { "content-type": "text/html" });
			}
			if (path === "/mock-api/v2/profile") return this.#liffApi(req, path, body, sendJson);
			if (path === "/Q") return sendJson(200, { result: { verifier: "mock-q-verifier" } });
			if (path.startsWith("/stickers/") || path.startsWith("/stickershop/") || path.startsWith("/mock/")) {
				return send(200, PNG_1PX, { "content-type": "image/png" });
			}
			if (path.startsWith("/obs/") || path.startsWith("/r/") || path.startsWith("/oa/")) {
				return this.#obsDownload(req, path, send, sendJson);
			}
			if (["/S4", "/S3", "/SQ1", "/BP1", "/AS4", "/SYNC4", "/P4"].includes(path)) {
				return send(403, "");
			}
			return send(404, "");
		}

		if (
			req.method === "HEAD" &&
			(path.startsWith("/obs/") || path.startsWith("/r/") || path.startsWith("/oa/"))
		) {
			return this.#obsDownload(req, path, send, sendJson, true);
		}

		if (req.method === "POST") {
			if (path.startsWith("/mock-api/")) return this.#liffApi(req, path, body, sendJson);
			if (path === "/enc") return this.#enc(req, body, send, ctx);
			if (path === "/CA5" || path === "/ECA5") return this.#compactMessage(req, path, body, send);
			if (path.startsWith("/oa/")) {
				// Album media download (linejs downloadPhoto): POST with
				// an empty body, channel token + X-Line-Album headers.
				return this.#obsDownload(req, path, send, sendJson);
			}
			if (path.startsWith("/obs/") || path.startsWith("/r/")) {
				return this.#obsUpload(req, path, body, send);
			}
			// Thrift RPC on any other path (legy service paths).
			return this.#thriftRpc(req, path, body, send, undefined, ctx);
		}

		if (req.method === "OPTIONS") {
			// Like the real legy: 200, but no Access-Control-Allow-Origin.
			return send(200, "");
		}
		return send(405, "");
	}

	/** Minimal LIFF test app page (simulates SDK calls; no real SDK). */
	#liffAppPage(req, url, path, send) {
		const headers = { "content-type": "text/html; charset=utf-8" };
		if (url.searchParams.get("xfo") === "1") {
			headers["x-frame-options"] = "DENY";
			headers["content-security-policy"] = "frame-ancestors 'none'";
		}
		return send(200, LIFF_APP_HTML, headers);
	}

	/** api.line.me stand-in for the LIFF test page (same-origin fetch). */
	#liffApi(req, path, body, sendJson) {
		const auth = headerValue(req.headers.authorization) ?? "";
		if (!auth.startsWith("Bearer mock-liff-access-")) {
			return sendJson(401, { message: "mock: invalid LIFF access token" });
		}
		if (path === "/mock-api/v2/profile") {
			return sendJson(200, {
				userId: "u-mock-self",
				displayName: "モック 自分",
				statusMessage: "LIFF mock profile",
			});
		}
		if (path === "/mock-api/message/v3/share") {
			let parsed = {};
			try { parsed = JSON.parse(body.toString("utf8") || "{}"); } catch { /* keep {} */ }
			this.state.liffShares.push(parsed);
			return sendJson(200, {});
		}
		return sendJson(404, { message: "mock: unknown LIFF api" });
	}

	/** Standard processing for an RPC: defaults["service.method"] >
	 * defaults["service"] > default > "mock".
	 * @param {string} service @param {string} method
	 * @returns {"mock" | "legy"} */
	#defaultTarget(service, method) {
		return this.options.defaults[`${service}.${method}`]
			?? this.options.defaults[service]
			?? this.options.default;
	}

	/** Service-shaped exception result for ctx.exception(): Square,
	 * Channel and Bot exceptions have their own wire structs, so the
	 * exceptionFields follow the service instead of always using the
	 * Talk shape.
	 * @param {string} service @param {number} code @param {string} reason
	 * @returns {RpcResult} */
	#serviceException(service, code, reason) {
		if (service === "square") return this.#squareException(code, reason);
		if (service === "channel") return this.#channelException(code, reason);
		if (service === "bot") return this.#botException(code, reason);
		return { exception: [code, reason] };
	}

	/** Forward one RPC to the upstream legy and decode its response
	 * into an RpcResult. Without replacement args the original thrift
	 * body is forwarded byte-for-byte; with them the body is
	 * re-encoded (wire types recovered from the original body).
	 * Failure (connect/timeout/non-200/non-thrift) throws; no
	 * automatic fallback to the builtin mock.
	 * @param {{ path: string, name: string, protocol: number,
	 *   headers: Record<string, string | string[] | undefined>,
	 *   body: Buffer, requestPath: string, enc: boolean,
	 *   signal?: AbortSignal }} info
	 * @param {RpcDelegateOptions} [options]
	 * @returns {Promise<RpcResult>} */
	async #forwardLegy(info, options) {
		if (info.enc) {
			// /enc decrypted with the mock key cannot be re-encrypted
			// for the real legy (its key is LINE's, and the inner
			// request was addressed to the mock), so legy delegation
			// is impossible here; ctx.mock() still works. This also
			// covers default "legy" reaching an /enc RPC: it throws
			// and the client gets HTTP 500 instead of a silent mock
			// answer the configuration did not ask for.
			throw new Error(
				"ctx.legy(): not available for /enc requests "
				+ "(mock-key decrypted traffic cannot be re-encrypted for the real legy)",
			);
		}
		const target = resolveUpstreamTarget(
			this.options.upstream,
			info.headers?.host,
		);
		// Forwarding to this very instance would re-dispatch the same
		// RPC into the same handlers forever.
		if (this.port && target.port === this.port && isLoopbackHost(target.host)) {
			throw new Error(
				"ctx.legy(): upstream resolves to this mock instance itself "
				+ `(${target.protocol}://${target.host}:${target.port}); refusing to forward in a loop`,
			);
		}
		const body = options?.args !== undefined
			? encodeArgsBody({
				name: info.name,
				protocol: info.protocol,
				args: options.args,
				originalBody: info.body,
			})
			: info.body;
		const { status, body: responseBody } = await forwardToUpstream({
			target,
			path: info.requestPath,
			headers: info.headers ?? {},
			body,
			signal: info.signal,
		});
		if (status !== 200) {
			throw new Error(
				`ctx.legy(): upstream answered HTTP ${status} `
				+ `(${target.protocol}://${target.host}:${target.port}${info.requestPath})`,
			);
		}
		return decodeRpcResultBody(responseBody);
	}

	/** Validate a handler/terminal result shape. Returning anything
	 * else (null, a bare fields array, {}) is a handler bug and
	 * answers 500 rather than a silently empty success.
	 * @param {any} result @param {string} service @param {string} method
	 * @returns {RpcResult & { aborted?: boolean }} */
	#assertRpcResult(result, service, method) {
		const ok = result && typeof result === "object" && (
			Array.isArray(result.fields)
			|| (Array.isArray(result.exception)
				&& typeof result.exception[0] === "number"
				&& typeof result.exception[1] === "string")
			|| Array.isArray(result.exceptionFields)
			|| (Array.isArray(result.appException)
				&& typeof result.appException[0] === "string")
			|| result.aborted === true
		);
		if (!ok) {
			throw new TypeError(
				`handler for ${service}.${method} returned an invalid RpcResult; `
				+ "return a name-keyed result object (typed form), "
				+ "ctx.result(fields), ctx.exception(code, reason), "
				+ "a ctx.mock()/ctx.legy()/ctx.next() result, or undefined",
			);
		}
		return result;
	}

	/** RPC dispatch: handler chain (mock.on) in front of the standard
	 * processing, plus the request log. Held QR/PIN checks log at
	 * start (so /__mock__/requests shows the poll and its pending
	 * state while waiting) and record outcome/aborted in the same
	 * entry; a handler answering the check itself clears pending
	 * with outcome "handler". Other RPCs log on completion as
	 * before. A handler throw (or a failed legy forward at the
	 * chain end) logs and rethrows, which #handle turns into HTTP
	 * 500; if the client already disconnected it becomes the usual
	 * aborted result instead.
	 * @param {string} path @param {string} name @param {ThriftStruct} data
	 * @param {string} [authToken]
	 * @param {{ signal?: AbortSignal, headers?: Record<string, any>,
	 *   body?: Buffer, protocol?: number, requestPath?: string,
	 *   enc?: boolean }} [info]
	 * @returns {Promise<RpcResult & { aborted?: boolean }>} */
	async #dispatchRpc(path, name, data, authToken, info = {}) {
		const service = serviceForPath(path);
		const isQrCheck = name === "checkQrCodeVerified" || name === "checkPinCodeVerified";
		const logEntry = isQrCheck
			? this.#logEntry({
				...(info.enc ? { enc: path } : {}),
				rpc: name,
				path,
				pending: true,
			})
			: undefined;
		const forwardInfo = {
			path,
			name,
			protocol: info.protocol ?? 4,
			headers: info.headers ?? {},
			body: info.body ?? Buffer.alloc(0),
			requestPath: info.requestPath ?? path,
			enc: info.enc ?? false,
			signal: info.signal,
		};
		// Builtin mock with the original args (or the handler's
		// replacement). logEntry rides along so a held QR/PIN check
		// records its outcome exactly as without handlers.
		const runMock = (options) => this.#rpc(
			path,
			name,
			options?.args !== undefined ? options.args : data,
			authToken,
			{ signal: info.signal, logEntry },
		);
		const runStandard = () => this.#defaultTarget(service, name) === "legy"
			? this.#forwardLegy(forwardInfo)
			: runMock();
		const matched = this.#rpcHandlers.filter(
			(entry) => handlerKeyMatches(entry.key, service, name),
		);
		// Typed (name-keyed) handler form, the default: convert args
		// once per dispatch when the RPC has a schema. No schema (or
		// typed: false) keeps the fid form; an args conversion failure
		// (wire data disagreeing with the schema) also falls back to
		// fid form with a warning instead of failing the RPC
		// (fail-open). Handler return conversion is fail-closed: a
		// name-keyed result that does not convert throws -> HTTP 500.
		const schema = this.options.typed ? rpcSchemaFor(service, name) : undefined;
		let typed = schema !== undefined;
		let namedArgs;
		if (schema) {
			try {
				namedArgs = fidToNamed(schema.args, data ?? {});
			} catch (err) {
				typed = false;
				console.warn(
					`[legy-mock-proxy] typed args conversion failed for `
					+ `${service}.${name} (${path}), falling back to fid form: `
					+ `${err?.message ?? err}`,
				);
			}
		}
		// ctx.arg1 in typed form is the fid-1 field's value (the
		// request struct for most RPCs), undefined when absent; the
		// fid form keeps args[1] ?? {}.
		const arg1Field = typed
			? schemaFields(schema.args)?.find((field) => field.fid === 1)
			: undefined;
		const typedArg1 = typed
			? (arg1Field ? namedArgs[arg1Field.name] : namedArgs[1])
			: undefined;
		// Delegate options -> fid-plain { args } for runMock /
		// #forwardLegy. Typed form: { args } is name-keyed and
		// { rawArgs } is the fid escape hatch; the *Raw delegates take
		// fid { args } (or { rawArgs }). Fid form passes options
		// through untouched, exactly as before typed existed.
		const delegateOptions = (options, raw, label) => {
			if (!typed) return options;
			if (options?.args !== undefined && options?.rawArgs !== undefined) {
				throw new TypeError(`${label}: pass either { args } or { rawArgs }, not both`);
			}
			const fidArgs = options?.rawArgs ?? (raw ? options?.args : undefined);
			if (fidArgs !== undefined) {
				if (!fidArgs || typeof fidArgs !== "object" || Array.isArray(fidArgs)) {
					throw new TypeError(
						`${label}: ${options?.rawArgs !== undefined ? "rawArgs" : "args"} `
						+ "must be a field-id-keyed struct object",
					);
				}
				return { args: fidArgs };
			}
			if (options?.args !== undefined) {
				return { args: namedToFid(schema.args, options.args) };
			}
			return undefined;
		};
		const nameResult = (result) => typed
			? rpcResultToNamed(schema.result, result)
			: result;
		const runChain = async (index) => {
			if (index >= matched.length) return runStandard();
			let nextPromise;
			let nextNamedPromise;
			const rawNext = () => {
				// One execution, shared promise: calling next()
				// twice (or returning undefined after calling it)
				// must not run the rest of the chain twice. The
				// catch branch keeps a fire-and-forget next()
				// from becoming an unhandled rejection; awaiters
				// still see the rejection on the shared promise.
				if (!nextPromise) {
					nextPromise = runChain(index + 1);
					nextPromise.catch(() => {});
				}
				return nextPromise;
			};
			const ctx = {
				service,
				method: name,
				path,
				enc: forwardInfo.enc,
				args: typed ? namedArgs : data,
				arg1: typed ? typedArg1 : data?.[1] ?? {},
				rawArgs: data,
				typed,
				authToken,
				state: this.state,
				// The design draft used ctx.mock for both the instance
				// and the builtin-mock delegate; the delegate keeps
				// ctx.mock (a function) and the instance is ctx.instance.
				instance: this,
				signal: info.signal,
				headers: forwardInfo.headers,
				next: () => {
					if (!nextNamedPromise) {
						nextNamedPromise = rawNext().then(nameResult);
						nextNamedPromise.catch(() => {});
					}
					return nextNamedPromise;
				},
				nextRaw: () => rawNext(),
				mock: async (options) =>
					nameResult(await runMock(delegateOptions(options, false, "ctx.mock"))),
				mockRaw: async (options) =>
					runMock(delegateOptions(options, true, "ctx.mockRaw")),
				legy: async (options) => nameResult(await this.#forwardLegy(
					forwardInfo, delegateOptions(options, false, "ctx.legy"),
				)),
				legyRaw: async (options) => this.#forwardLegy(
					forwardInfo, delegateOptions(options, true, "ctx.legyRaw"),
				),
				result: (namedOrFields) => {
					// Typed form: a name-keyed result object (or an
					// RpcResult) passes through for the dispatch to
					// convert; a bare NestedArray keeps the legacy
					// { fields } meaning. Fid form is { fields } only.
					if (typed && !Array.isArray(namedOrFields)) {
						return namedOrFields ?? {};
					}
					return { fields: namedOrFields };
				},
				exception: (code, reason) => this.#serviceException(service, code, reason),
			};
			const result = await matched[index].handler(ctx);
			if (result === undefined) return rawNext();
			// Normalize to RpcResult for the caller (the next handler
			// up the chain names it again via ctx.next(), the dispatch
			// encodes it). RpcResult returns pass through; name-keyed
			// results convert, throwing on unknown names / type
			// mismatches.
			return typed ? namedResultToRpcResult(schema.result, result) : result;
		};
		try {
			const result = this.#assertRpcResult(await runChain(0), service, name);
			if (logEntry?.pending) {
				// Answered without the builtin QR check running
				// (handler result or legy forward): close the entry
				// it opened at dispatch start.
				logEntry.pending = false;
				logEntry.outcome = matched.length ? "handler" : "legy";
				if (result.exception) logEntry.exception = result.exception[1];
			}
			if (!isQrCheck) {
				this.#log({
					...(info.enc ? { enc: path } : {}),
					rpc: name,
					path,
					exception: result.exception?.[1],
					...this.#rpcLogSummary(name, data),
				});
			}
			return result;
		} catch (err) {
			if (info.signal?.aborted) {
				// Client already gone (disconnect during a held
				// check / forward / handler): no response to send,
				// same aborted shape as the builtin QR check.
				if (logEntry) {
					logEntry.pending = false;
					logEntry.aborted = true;
					logEntry.outcome = "aborted";
				}
				return { aborted: true };
			}
			console.error(
				`[legy-mock-proxy] RPC handler error ${service}.${name} (${path}):`,
				err,
			);
			if (logEntry) {
				logEntry.pending = false;
				logEntry.outcome = "error";
				logEntry.error = String(err?.message ?? err);
			} else {
				this.#log({
					...(info.enc ? { enc: path } : {}),
					rpc: name,
					path,
					error: String(err?.message ?? err),
					...this.#rpcLogSummary(name, data),
				});
			}
			throw err;
		}
	}

	/** RpcResult -> result-struct NestedArray + thrift message type,
	 * the assembly #thriftRpc/#enc share. exceptionFields alone (no
	 * exception tuple) still encodes as the service exception.
	 * @param {RpcResult} result
	 * @returns {{ fields: NestedArray, messageType: number }} */
	#resultFields(result) {
		if (result.appException) {
			return {
				fields: [[11, 1, result.appException[0]], [8, 2, result.appException[1] ?? 0]],
				messageType: 3,
			};
		}
		if (result.exception || result.exceptionFields) {
			return {
				fields: [[12, 1, result.exceptionFields
					?? this.#exceptionFields(result.exception[0], result.exception[1])]],
				messageType: 1,
			};
		}
		return { fields: result.fields ?? [], messageType: 1 };
	}

	/** @param {import("node:http").IncomingMessage} req @param {string} path @param {Buffer} body @param {SendFn} send @param {string} [authTokenOverride]
	 * @param {{ signal?: AbortSignal, requestPath?: string }} [ctx] */
	async #thriftRpc(req, path, body, send, authTokenOverride, ctx) {
		let parsed;
		try {
			parsed = readMessage(body);
		} catch {
			return send(400, "");
		}
		const authToken = authTokenOverride ?? headerValue(req.headers["x-line-access"]);
		const result = await this.#dispatchRpc(path, parsed.name, parsed.data, authToken, {
			signal: ctx?.signal,
			headers: req.headers,
			body,
			protocol: parsed.protocol,
			requestPath: ctx?.requestPath ?? path,
			enc: false,
		});
		if (result.aborted) return; // client disconnected while held
		const { fields, messageType } = this.#resultFields(result);
		return send(200, writeMessage(fields, parsed.name, parsed.protocol, messageType), {
			"content-type": "application/x-thrift",
		});
	}

	/** @param {import("node:http").IncomingMessage} req @param {Buffer} body @param {SendFn} send
	 * @param {{ signal?: AbortSignal }} [ctx] */
	async #enc(req, body, send, ctx) {
		const decrypted = decryptLegyRequest({
			privateKeyPem: this.legyKeys.privateKeyPem,
			xLcs: headerValue(req.headers["x-lcs"]),
			body,
		});
		if (!decrypted) {
			// Same shape as the real gf/legy-jp /enc for probes and for
			// clients encrypting to LINE's key: empty 404. Handlers do
			// not run: the inner RPC is unknowable without the key.
			this.#log({ enc: "undecryptable" });
			return send(404, "", { "x-lcr": "386", "x-line-http": "P,LP,HC" });
		}
		const innerPath = decrypted.path.split("?")[0];
		let parsed;
		try {
			parsed = readMessage(decrypted.body);
		} catch {
			return send(400, "");
		}
		// Mock-key traffic joins the same dispatch (handlers apply,
		// ctx.enc is true); ctx.legy() throws there, see #forwardLegy.
		const result = await this.#dispatchRpc(
			innerPath, parsed.name, parsed.data, decrypted.accessToken, {
				signal: ctx?.signal,
				headers: req.headers,
				body: decrypted.body,
				protocol: parsed.protocol,
				requestPath: decrypted.path,
				enc: true,
			},
		);
		if (result.aborted) return; // client disconnected while held
		const { fields, messageType } = this.#resultFields(result);
		const responseBody = writeMessage(fields, parsed.name, parsed.protocol, messageType);
		return send(
			200,
			encryptLegyResponse({ aesKey: decrypted.aesKey, status: 200, body: responseBody }),
			{ "content-type": "application/x-thrift", "x-le": "7" },
		);
	}

	// Compact message send (/CA5 plain, /ECA5 E2EE) is a non-thrift
	// binary format (no method name, no RpcResult-shaped response,
	// no exception encoding), so it does not join the handler
	// dispatch: mock.on("compact.*") never fires and default "legy"
	// does not forward it. serviceForPath still maps both paths to
	// "compact" so the table stays complete for a future design.
	/** @param {import("node:http").IncomingMessage} req @param {string} path @param {Buffer} body @param {SendFn} send */
	#compactMessage(req, path, body, send) {
		const authToken = headerValue(req.headers["x-line-access"]);
		if (!authToken || !this.state.tokens.has(authToken)) return send(401, "");
		try {
			let off = 0;
			const readVarint = () => {
				let result = 0n;
				let shift = 0n;
				for (;;) {
					const b = body[off++];
					result |= BigInt(b & 0x7f) << shift;
					if ((b & 0x80) === 0) return result;
					shift += 7n;
				}
			};
			const readZigzag = () => {
				const v = readVarint();
				return Number((v >> 1n) ^ -(v & 1n));
			};
			const msgType = body[off++];
			const midType = body[off++];
			const seqId = readZigzag();
			const midHex = body.subarray(off, off + 16).toString("hex");
			off += 16;
			const to = ["u", "r", "c"][midType] + midHex;
			const message = {
				id: this.#nextMessageId(),
				from: SELF_MID,
				to,
				toType: midType,
				createdTime: Date.now(),
				contentType: 0,
				contentMetadata: {},
				readCount: 0,
				reactions: [],
			};
			if (msgType === 2) {
				const len = Number(readVarint());
				const raw = body.subarray(off, off + len);
				message.text =
					raw[0] === 0xff && raw[1] === 0xfe
						? raw.subarray(2).toString("utf16le")
						: raw.toString("utf8").replace(/^﻿/, "");
			} else {
				off++; // e2ee version byte (2)
				const chunks = [];
				for (let i = 0; i < 3; i++) {
					const len = Number(readVarint());
					chunks.push(Buffer.from(body.subarray(off, off + len)));
					off += len;
				}
				const be32 = (n) => {
					const b = Buffer.alloc(4);
					b.writeInt32BE(n);
					return b;
				};
				chunks.push(be32(readZigzag()), be32(readZigzag()));
				message.chunks = chunks;
				message.contentMetadata = { e2eeVersion: "2", contentType: "0", e2eeMark: "2" };
			}
			this.#addMessage(message, 25);
			const out = [1];
			const writeZigzag = (v) => {
				let n = (BigInt(v) << 1n) ^ (BigInt(v) >> 63n);
				for (;;) {
					if ((n & ~0x7fn) === 0n) {
						out.push(Number(n));
						break;
					}
					out.push(Number((n & 0x7fn) | 0x80n));
					n >>= 7n;
				}
			};
			writeZigzag(seqId);
			writeZigzag(BigInt(message.id));
			writeZigzag(BigInt(message.createdTime) * 1000n);
			return send(200, Buffer.from(out), { "content-type": "application/octet-stream" });
		} catch {
			return send(400, "");
		}
	}

	/** @param {import("node:http").IncomingMessage} req @param {SendJsonFn} sendJson */
	#lf1(req, sendJson) {
		const verifier = headerValue(req.headers["x-line-access"]);
		const entry = this.state.verifiers.get(verifier);
		if (!entry?.e2eePublicKey) {
			return sendJson(404, { result: null });
		}
		// Encrypt the self keychain to the client's E2EE public key.
		const selfKey = this.state.selfE2EEKeys[0];
		const ephemeral = generateE2EEKeyPair();
		const keychain = writeStruct(
			[
				[
					15,
					1,
					[
						12,
						[
							[
								[8, 2, selfKey.keyId],
								[11, 4, selfKey.publicKey],
								[11, 5, selfKey.privateKey],
							],
						],
					],
				],
			],
			4,
		);
		const encrypted = encryptKeychain(ephemeral.privateKey, entry.e2eePublicKey, keychain);
		this.#seedE2EEMessage(selfKey.keyId);
		return sendJson(200, {
			result: {
				metadata: {
					keyId: selfKey.keyId,
					publicKey: ephemeral.publicKey.toString("base64"),
					encryptedKeyChain: encrypted.toString("base64"),
					e2eeVersion: 1,
				},
			},
		});
	}

	/**
	 * OBS auth, mirroring the official clients (they never put the
	 * normal auth token on OBS):
	 * - x-line-channeltoken present: channel-token route (myhome etc.);
	 *   the mock channel-token form is required and x-line-access is
	 *   ignored, as the official clients do not attach both.
	 * - otherwise x-line-access must be an issued, unrevoked,
	 *   unexpired encrypted access token for the purpose: OBS_GENERAL
	 *   for upload/download, OBS_VIDEO for playback.obs (which also
	 *   accepts the token as Cookie: la=, the Android video route).
	 * Token values are never logged.
	 * @param {import("node:http").IncomingMessage} req @param {string} path
	 * @returns {{ ok: boolean, kind?: "channel" | "encrypted", reason?: string }}
	 */
	#obsAuth(req, path) {
		const channelToken = headerValue(req.headers["x-line-channeltoken"]);
		if (channelToken !== undefined) {
			return /^mock-channel-(obs-|access-)?token-.+$/.test(channelToken)
				? { ok: true, kind: "channel" }
				: { ok: false, reason: "invalid channel token" };
		}
		const playback = path.includes("playback.obs");
		let token = headerValue(req.headers["x-line-access"]);
		if (!token && playback) {
			const cookie = headerValue(req.headers.cookie) ?? "";
			token = cookie.split(";").map((part) => part.trim())
				.find((part) => part.startsWith("la="))?.slice(3);
		}
		if (!token) return { ok: false, reason: "missing encrypted access token" };
		const entry = this.state.encryptedAccessTokens.get(token);
		if (!entry) return { ok: false, reason: "not an issued encrypted access token" };
		if (entry.revoked) return { ok: false, reason: "encrypted access token revoked" };
		if (entry.issuedAt + entry.ttlSeconds * 1000 <= Date.now()) {
			return { ok: false, reason: "encrypted access token expired" };
		}
		const required = playback ? OBS_FEATURE_VIDEO : OBS_FEATURE_GENERAL;
		if (entry.featureType !== required) {
			return { ok: false, reason: `encrypted access token featureType ${entry.featureType} not allowed here` };
		}
		return { ok: true, kind: "encrypted" };
	}

	/**
	 * OBS upload mock. Covers the shapes linejs produces:
	 * - POST /r/{talk,g2}/m/reqseq (X-Obs-Params tomid/type/name):
	 *   plain media; the server creates the message (Square / Talk).
	 * - POST /r/talk/m/<messageId>: attach to a reserved message (room).
	 * - POST /r/talk/p/<mid> / /r/g2/member/<squareMemberMid>:
	 *   profile image; hash reflected into profile / square member.
	 * - POST /r/talk/{emi,emv,ema,emf}/<tempId>: E2EE ciphertext object;
	 *   the message itself arrives later via sendMessage chunks.
	 * - .../<oid>__ud-preview and .../<oid>__ud-hash sidecars: stored
	 *   under the suffixed key, x-obs-oid echoes the base oid (linejs
	 *   verifies the preview upload returns the same objId).
	 * Object ids are numeric message-id-shaped strings.
	 * @param {import("node:http").IncomingMessage} req @param {string} path @param {Buffer} body @param {SendFn} send
	 */
	#obsUpload(req, path, body, send) {
		const auth = this.#obsAuth(req, path);
		if (!auth.ok) {
			this.#log({ obsUploadAuthFailed: path, reason: auth.reason });
			return send(401, "");
		}
		let params = {};
		try {
			params = JSON.parse(Buffer.from(headerValue(req.headers["x-obs-params"]) ?? "", "base64").toString());
		} catch {}
		const parts = path.split("/").filter(Boolean); // ["r", svc, ns, tail]
		const tail = parts[3] ?? "";
		const sidecar = tail.match(/^(.+)__(ud-preview|ud-hash)$/);
		let oid;
		if (parts[1] === "album" && tail) {
			// Album upload: the oid is client-generated and stays the
			// object key (x-obs-oid echoes it); no message is created.
			oid = decodeURIComponent(tail);
			this.state.obsObjects.set(oid, {
				data: body,
				contentType: obsContentType(params, headerValue(req.headers["content-type"])),
				params,
				path,
			});
			const hash = createHash("sha256").update(body).digest("hex");
			this.#log({
				obsUpload: path,
				oid,
				size: body.length,
				type: params.type,
				auth: auth.kind,
				albumId: headerValue(req.headers["x-line-album"]),
				chatId: headerValue(req.headers["x-line-mid"]),
			});
			return send(200, "", { "x-obs-oid": oid, "x-obs-hash": hash });
		}
		if (tail && ((parts[1] === "talk" && (parts[2] === "p" || parts[2] === "vp"))
			|| (parts[1] === "g2" && parts[2] === "member"))) {
			// Profile image upload: POST /r/talk/p/<mid> (Square:
			// /r/g2/member/<squareMemberMid>). The upload itself is
			// the commit (no follow-up RPC): reflect the hash into
			// the seed profile / square member so getProfile /
			// getSquareMember read it back. oid echoes the mid.
			oid = decodeURIComponent(tail);
			this.state.obsObjects.set(oid, {
				data: body,
				contentType: obsContentType(params, headerValue(req.headers["content-type"])),
				params,
				path,
			});
			const hash = createHash("sha256").update(body).digest("hex");
			if (parts[1] === "talk" && parts[2] === "p") {
				this.state.profile.picturePath = `/${hash}`;
			} else if (parts[1] === "g2") {
				const member = this.#squareMemberOf(oid);
				if (member) {
					member.profileImageObsHash = hash;
					member.revision = Number(member.revision ?? 1) + 1;
					this.#pushSquareMemberUpdate(member);
				}
			}
			this.#log({ obsUpload: path, oid, size: body.length, type: params.type, auth: auth.kind });
			return send(200, "", { "x-obs-oid": oid, "x-obs-hash": hash });
		}
		if (sidecar) {
			oid = sidecar[1];
			this.state.obsObjects.set(tail, {
				data: body,
				contentType: headerValue(req.headers["content-type"]) ?? "application/octet-stream",
				params,
				path,
			});
		} else {
			oid = this.#nextMessageId();
			this.state.obsObjects.set(oid, {
				data: body,
				contentType: obsContentType(params, headerValue(req.headers["content-type"])),
				params,
				path,
			});
			if (parts[2] === "m" && tail === "reqseq" && params.tomid) {
				this.#createObsMessage(oid, params, body.length);
			} else if (parts[2] === "m" && tail && tail !== "reqseq") {
				this.#attachObsMessage(tail, oid, params, body.length);
			}
		}
		const hash = createHash("sha256").update(body).digest("hex");
		this.#log({ obsUpload: path, oid, size: body.length, type: params.type, auth: auth.kind });
		return send(200, "", { "x-obs-oid": oid, "x-obs-hash": hash });
	}

	/**
	 * reqseq-mode plain media upload: create the Talk/Square message the
	 * way the real OBS service does. Message id == oid so the sender's
	 * optimistic DTO and the history/event copy dedupe in clients.
	 * @param {string} oid @param {Record<string, any>} params @param {number} size
	 */
	#createObsMessage(oid, params, size) {
		const contentType = OBS_CONTENT_TYPES[params.type] ?? 14;
		const contentMetadata = {
			OID: oid,
			FILE_NAME: params.name ?? "mock-media",
			FILE_SIZE: String(size),
			...(params.duration ? { DURATION: String(params.duration) } : {}),
			MEDIA_CONTENT_INFO: JSON.stringify({ serviceType: "OBS", category: params.cat ?? "original" }),
		};
		const tomid = String(params.tomid);
		const chat = this.#squareChatOf(tomid);
		if (chat) {
			const self = this.#selfSquareMember(chat.squareMid);
			this.#addSquareMessage(
				{
					id: oid,
					from: self?.squareMemberMid ?? SELF_MID,
					to: tomid,
					toType: 4,
					createdTime: Date.now(),
					contentType,
					contentMetadata,
					readCount: 0,
					reactions: [],
					readBySelf: true,
				},
				1, // SEND_MESSAGE
			);
			return;
		}
		const toType = tomid.startsWith("c") ? 2 : tomid.startsWith("r") ? 1 : 0;
		this.#addMessage(
			{
				id: oid,
				from: SELF_MID,
				to: tomid,
				toType,
				createdTime: Date.now(),
				contentType,
				contentMetadata,
				readCount: 0,
				reactions: [],
			},
			25, // SEND_MESSAGE
		);
	}

	/**
	 * Reserved-id upload (room flow): fill in the placeholder message
	 * created by sendMessage with the OBS object reference.
	 * @param {string} messageId @param {string} oid
	 * @param {Record<string, any>} params @param {number} size
	 */
	#attachObsMessage(messageId, oid, params, size) {
		const message =
			this.state.messages.find((m) => m.id === messageId) ??
			this.state.squareMessages.find((m) => m.id === messageId);
		if (!message) return;
		message.contentType = OBS_CONTENT_TYPES[params.type] ?? message.contentType;
		message.contentMetadata = {
			...(message.contentMetadata ?? {}),
			OID: oid,
			FILE_NAME: params.name ?? "mock-media",
			FILE_SIZE: String(size),
			...(params.duration ? { DURATION: String(params.duration) } : {}),
		};
	}

	/**
	 * OBS download mock:
	 * - GET /r/{talk,g2}/m/<messageId>[/preview|/object_info.obs]
	 * - GET /r/talk/{emi,emv,ema,emf}/<oid> (E2EE ciphertext, opaque here)
	 * - GET /obs/<...>/<oid>, /r/<...>/<oid>
	 * Range requests get 206 partial content; HEAD returns headers only.
	 * Auth per #obsAuth (seed objects exempt).
	 * @param {import("node:http").IncomingMessage} req @param {string} path
	 * @param {SendFn} send @param {SendJsonFn} sendJson @param {boolean} [headOnly]
	 */
	#obsDownload(req, path, send, sendJson, headOnly = false) {
		const parts = path.split("/").filter(Boolean);
		let oid;
		let obj;
		if ((parts[1] === "talk" || parts[1] === "g2") && parts[2] === "m" && parts[3]) {
			const message =
				this.state.messages.find((m) => m.id === parts[3]) ??
				this.state.squareMessages.find((m) => m.id === parts[3]);
			oid = message?.contentMetadata?.OID ?? parts[3];
			if (parts[4] === "preview") {
				obj = this.state.obsObjects.get(`${oid}__ud-preview`) ?? this.state.obsObjects.get(oid);
			} else {
				obj = this.state.obsObjects.get(oid);
			}
		} else {
			// Album thumbnail form /r/album/a/<oid>/m1200: the size
			// suffix is not part of the oid; the mock serves the
			// original bytes for any m<digits> suffix.
			const last = parts[parts.length - 1];
			oid = /^m\d+$/.test(last) ? parts[parts.length - 2] : last;
			obj = this.state.obsObjects.get(decodeURIComponent(oid ?? ""));
		}
		// Auth before existence (401, not 404, for unauthenticated
		// probes); seed objects are exempt for direct <img> fetch.
		if (!SEED_OBS_OIDS.has(oid)) {
			const auth = this.#obsAuth(req, path);
			if (!auth.ok) {
				this.#log({ obsDownloadAuthFailed: path, reason: auth.reason });
				return send(401, "");
			}
		}
		if (!obj) return send(404, "");
		if ((parts[1] === "talk" || parts[1] === "g2") && parts[4] === "object_info.obs") {
			return sendJson(200, {
				oid,
				svc: parts[1],
				size: obj.data.length,
				name: obj.params?.name ?? "mock",
				mime: obj.contentType,
				ctime: new Date().toISOString(),
			});
		}
		const range = headerValue(req.headers.range);
		const match = range?.match(/^bytes=(\d*)-(\d*)$/);
		if (match && (match[1] || match[2])) {
			const total = obj.data.length;
			let start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
			let end = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
			if (start > end || start >= total) {
				return send(416, "", { "content-range": `bytes */${total}` });
			}
			const slice = obj.data.subarray(start, end + 1);
			return send(206, headOnly ? "" : slice, {
				"content-type": obj.contentType,
				"content-length": String(slice.length),
				"content-range": `bytes ${start}-${end}/${total}`,
				"accept-ranges": "bytes",
			});
		}
		return send(200, headOnly ? "" : obj.data, {
			"content-type": obj.contentType,
			"content-length": String(obj.data.length),
			"accept-ranges": "bytes",
		});
	}

	// ---------- Album REST JSON mock (/ext/album/...) ----------
	// Vyline-observed Moa form (iOS 26.12.1), NOT verified against the
	// real server: channel 1375220249 channelAccessToken in
	// X-Line-ChannelToken, target chat in X-Line-Chat-Id, HTTP POST
	// with the logical method in x-lhm, { code, message, result }
	// envelope. Errors use the HTTP status as code with result null
	// (401 auth / 400 bad input / 404 unknown album / 409 duplicate
	// title). Cursor pagination is offset-based (cursor = next offset
	// as a string); the real cursor format is unknown. Like count /
	// like operations are not modelled (no API found).

	/** Album wire DTO (photoCount derived from the media list).
	 * @param {MockAlbum} album @returns {Record<string, any>} */
	#albumDto(album) {
		return {
			albumId: album.albumId,
			chatId: album.chatId,
			title: album.title,
			photoCount: album.photos.length,
			createTime: album.createTime,
			updateTime: album.updateTime,
		};
	}

	/** Album media wire DTO.
	 * @param {MockAlbumPhoto} photo @returns {Record<string, any>} */
	#albumPhotoDto(photo) {
		return {
			id: photo.photoId,
			photoId: photo.photoId,
			oid: photo.oid,
			obsResourceId: { oid: photo.oid, sid: photo.sid, svc: "album" },
			resourceType: photo.resourceType,
			width: photo.width,
			height: photo.height,
			...(photo.shotTime !== undefined ? { shotTime: photo.shotTime } : {}),
			createUserMid: photo.createUserMid,
			createTime: photo.createTime,
		};
	}

	/** @param {import("node:http").IncomingMessage} req @param {URL} url @param {string} path @param {Buffer} body @param {SendJsonFn} sendJson */
	#albumApi(req, url, path, body, sendJson) {
		const endpoint = path.slice("/ext/album".length);
		const ok = (result) => sendJson(200, { code: 0, message: "success", result });
		const fail = (status, message) => sendJson(status, { code: status, message, result: null });
		const expected = `mock-channel-access-token-${ALBUM_CHANNEL_ID}`;
		if (headerValue(req.headers["x-line-channeltoken"]) !== expected) {
			this.#log({ albumApi: endpoint, authFailed: true });
			return fail(401, "unauthorized");
		}
		if (req.method !== "POST") return fail(405, "mock: album API is POST + x-lhm");
		let input = {};
		if (body.length > 0) {
			try {
				input = JSON.parse(body.toString());
			} catch {
				return fail(400, "invalid JSON body");
			}
		}
		const query = url.searchParams;
		const chatId = headerValue(req.headers["x-line-chat-id"]);
		const log = (extra = {}) =>
			this.#log({
				albumApi: endpoint,
				lhm: headerValue(req.headers["x-lhm"]),
				chatId,
				...extra,
			});
		/** Offset cursor page over a createTimeDesc list.
		 * @template T @param {T[]} items @param {number} pageSize
		 * @returns {{ page: T[], nextCursor?: string, hasMore: boolean }} */
		const page = (items, pageSize) => {
			const offset = Number.parseInt(query.get("cursor") ?? "", 10) || 0;
			const slice = items.slice(offset, offset + pageSize);
			const hasMore = offset + pageSize < items.length;
			return {
				page: slice,
				hasMore,
				...(hasMore ? { nextCursor: String(offset + pageSize) } : {}),
			};
		};
		/** @template {{ createTime: number }} T @param {T[]} items @returns {T[]} */
		const byCreateDesc = (items) =>
			[...items].sort((a, b) =>
				query.get("orderBy") === "createTimeAsc"
					? a.createTime - b.createTime
					: b.createTime - a.createTime,
			);

		// All-chats album list (no X-Line-Chat-Id).
		if (endpoint === "/moa/v2/albums") {
			log();
			const { page: albums, nextCursor, hasMore } = page(
				byCreateDesc(this.state.albums),
				Number.MAX_SAFE_INTEGER,
			);
			return ok({ albums: albums.map((a) => this.#albumDto(a)), nextCursor, hasMore });
		}

		if (!chatId) return fail(400, "mock: X-Line-Chat-Id required");
		const chatAlbums = () => this.state.albums.filter((a) => a.chatId === chatId);

		if (endpoint === "/api/v6/albums") {
			log();
			const { page: albums, nextCursor, hasMore } = page(
				byCreateDesc(chatAlbums()),
				Number.MAX_SAFE_INTEGER,
			);
			return ok({ albums: albums.map((a) => this.#albumDto(a)), nextCursor, hasMore });
		}
		if (endpoint === "/api/v6/albums/preview") {
			log();
			const pageSize = Number.parseInt(query.get("pageSize") ?? "", 10) || 2;
			const thumbnailCount = Number.parseInt(query.get("thumbnailCount") ?? "", 10) || 1;
			const albums = byCreateDesc(chatAlbums())
				.slice(0, pageSize)
				.map((a) => ({
					...this.#albumDto(a),
					// Thumbnail field shape is unverified; oid list is
					// the minimum a chat-menu preview needs.
					thumbnails: byCreateDesc(a.photos)
						.slice(0, thumbnailCount)
						.map((photo) => ({
							oid: photo.oid,
							obsResourceId: { oid: photo.oid, sid: photo.sid, svc: "album" },
							resourceType: photo.resourceType,
						})),
				}));
			return ok({ albums });
		}
		if (endpoint === "/api/v6/albums/create") {
			const title = typeof input.title === "string" ? input.title : "";
			if (!title.trim()) return fail(400, "mock: title required");
			let finalTitle = title;
			if (chatAlbums().some((a) => a.title === finalTitle)) {
				if (query.get("modifyDuplicateTitle") === "false") {
					return fail(409, "mock: duplicate album title");
				}
				let n = 2;
				while (chatAlbums().some((a) => a.title === `${title} (${n})`)) n++;
				finalTitle = `${title} (${n})`;
			}
			const now = Date.now();
			/** @type {MockAlbum} */
			const album = {
				albumId: String(++this.state.albumSeq),
				chatId,
				title: finalTitle,
				createTime: now,
				updateTime: now,
				photos: [],
			};
			this.state.albums.push(album);
			log({ albumId: album.albumId, title: finalTitle });
			return ok({ album: this.#albumDto(album), albumId: album.albumId });
		}

		const match = endpoint.match(/^\/api\/v6\/albums\/([^/]+)\/(.+)$/);
		if (!match) return fail(404, `mock: unknown album endpoint ${endpoint}`);
		const albumId = decodeURIComponent(match[1]);
		const action = match[2];
		const album = chatAlbums().find((a) => a.albumId === albumId);
		if (!album) return fail(404, "mock: album not found in chat");
		log({ albumId, action });

		if (action === "update") {
			const title = typeof input.title === "string" ? input.title : "";
			if (!title.trim()) return fail(400, "mock: title required");
			album.title = title;
			album.updateTime = Date.now();
			return ok({ album: this.#albumDto(album) });
		}
		if (action === "delete") {
			this.state.albums = this.state.albums.filter((a) => a !== album);
			return ok({});
		}
		if (action === "share") {
			// Wire form only: what the real server posts to the talk is
			// unverified, so the mock records the share and posts nothing.
			this.#log({ albumShare: albumId, chatId });
			return ok({});
		}
		if (action === "photos") {
			const pageSize = Number.parseInt(query.get("pageSize") ?? "", 10) || 100;
			let photos = byCreateDesc(album.photos);
			const filterType = query.get("filterType");
			if (filterType === "IMAGE" || filterType === "VIDEO") {
				photos = photos.filter((photo) => photo.resourceType === filterType);
			}
			const targetUser = query.get("targetUser");
			if (targetUser) photos = photos.filter((photo) => photo.createUserMid === targetUser);
			const { page: slice, nextCursor } = page(photos, pageSize);
			const include = query.get("include") ?? "";
			return ok({
				photos: slice.map((photo) => this.#albumPhotoDto(photo)),
				...(nextCursor ? { nextCursor } : {}),
				...(include.includes("album") || include === "all"
					? { album: this.#albumDto(album) }
					: {}),
				// countLimits shape is unverified; limits are the
				// i18n-documented caps (1000 media / 100 videos).
				...(include.includes("countLimits")
					? { countLimits: { maxPhotoCount: 1000, maxVideoCount: 100 } }
					: {}),
			});
		}
		if (action === "photos/create") {
			if (!Array.isArray(input.photos) || input.photos.length === 0) {
				return fail(400, "mock: photos required");
			}
			const created = [];
			for (const item of input.photos) {
				const oid = item?.obsResourceId?.oid;
				if (typeof oid !== "string" || !oid) {
					return fail(400, "mock: photos[].obsResourceId.oid required");
				}
				const resourceType = item.resourceType === "VIDEO" ? "VIDEO" : "IMAGE";
				/** @type {MockAlbumPhoto} */
				const photo = {
					photoId: String(++this.state.albumPhotoSeq),
					oid,
					sid:
						typeof item.obsResourceId.sid === "string"
							? item.obsResourceId.sid
							: resourceType === "VIDEO"
								? "v"
								: "a",
					resourceType,
					width: typeof item.width === "number" ? item.width : 0,
					height: typeof item.height === "number" ? item.height : 0,
					...(typeof item.shotTime === "number" ? { shotTime: item.shotTime } : {}),
					createUserMid: SELF_MID,
					createTime: Date.now(),
				};
				album.photos.push(photo);
				created.push(this.#albumPhotoDto(photo));
			}
			album.updateTime = Date.now();
			return ok({ photos: created });
		}
		if (action === "photos/delete") {
			if (!Array.isArray(input.photoIds) || input.photoIds.length === 0) {
				return fail(400, "mock: photoIds required");
			}
			const ids = new Set(input.photoIds.map(String));
			const before = album.photos.length;
			album.photos = album.photos.filter((photo) => !ids.has(photo.photoId));
			album.updateTime = Date.now();
			return ok({ deletedCount: before - album.photos.length });
		}
		return fail(404, `mock: unknown album action ${action}`);
	}

	// ---------- Note REST JSON mock ----------
	// Group note (/ext/note/nt/api/v57/...): measured real JSON shape
	// (anonymized; values here are dummies): HOME channel 1341209850,
	// its channelAccessToken in X-Line-ChannelToken, homeId query, and
	// {post,comment,like}/... endpoints. The old form (NOTE channel
	// 1655599932 + field-1 token + chatMid) measured code 401 there and
	// is rejected here. post/get answers result.feed.post with
	// comments and statisticInfo embedded; list keeps
	// { homeInfo, posts: [{ post }] } with the same post shape and no
	// embedded comments. comment/getList is kept even though the app
	// no longer needs it (request-log checks use it as a tripwire).
	// Square note (/sn/api/v57/...): APK form (2026-12-21 analysis),
	// NOT live-verified. Same Note API as group, routed by homeId:
	// channelAccessToken of 1657618623, homeId = Square mid ("s..."),
	// sourceType query, postInfo/contents bodies, list as
	// result.feeds[], detail as result.feed.post with comments
	// embedded. The old flat { chatMid, title, body } DTO form is
	// abolished. Internal MockNote.chatMid holds the homeId (group
	// mid or Square mid) for both kinds.
	// GET /sn and GET /ext/note/nt themselves keep the measured error
	// pages (handled in #handle before this routing).
	// Envelope: { code, message, result }; errors use the HTTP status
	// as code with result null (401 auth / 400 missing param or wrong
	// sourceType / 404 unknown homeId or post).

	/** Flat note DTO (admin state only; not a wire shape). chatMid
	 * holds the homeId (group mid or Square mid).
	 * @param {MockNote} note @returns {NoteDto} */
	#noteDto(note) {
		return {
			postId: note.postId,
			chatMid: note.chatMid,
			title: "",
			body: note.text,
			authorMid: note.authorMid,
			authorName: note.authorName,
			createdAt: note.createdAt,
			updatedAt: note.updatedAt,
			likeCount: note.likedBy.length,
			likedByMe: note.likedBy.includes(SELF_MID),
			commentCount: note.comments.length,
			comments: [...note.comments]
				.sort((a, b) => a.createdAt - b.createdAt)
				.map((c) => this.#noteCommentDto(c)),
		};
	}

	/** Flat comment DTO (admin state only; not a wire shape).
	 * @param {MockNoteComment} comment @returns {NoteCommentDto} */
	#noteCommentDto(comment) {
		return {
			commentId: comment.commentId,
			postId: comment.postId,
			authorMid: comment.authorMid,
			authorName: comment.authorName,
			text: comment.text,
			createdAt: comment.createdAt,
		};
	}

	/** Note userInfo (post author / comment author, group + Square).
	 * @param {string} mid @param {string} nickname
	 * @returns {NoteUserInfoWireDto} */
	#noteUserInfo(mid, nickname) {
		return { mid, nickname, pictureUrl: "", userValid: true, writerMid: mid };
	}

	/** Note post in the measured real shape (group + Square).
	 * contents.text is
	 * omitted when empty (media-only note). additionalContents (URL
	 * preview) sits at post level in both list and detail. With
	 * detail, comments and statisticInfo are embedded (post/get's
	 * result.feed.post); list/create/update/like omit them.
	 * @param {MockNote} note @param {{ detail?: boolean }} [opts]
	 * @returns {NotePostWireDto} */
	#notePostWire(note, { detail = false } = {}) {
		return {
			userInfo: this.#noteUserInfo(note.authorMid, note.authorName),
			postInfo: {
				homeId: note.chatMid,
				postId: note.postId,
				likeCount: note.likedBy.length,
				commentCount: note.comments.length,
				liked: note.likedBy.includes(SELF_MID),
				readPermission: { homeID: note.chatMid, type: "ALL", gids: [] },
				editableContents: ["ALL"],
				createdTime: note.createdAt,
				updatedTime: note.updatedAt,
			},
			contents: {
				...(note.text ? { text: note.text } : {}),
				contentsStyle: {
					mediaStyle: { displayType: note.mediaDisplayType ?? "DEFAULT" },
				},
				media: (note.media ?? []).map((m) => ({
					width: m.width,
					height: m.height,
					type: m.type,
					size: m.size,
					objectId: m.objectId,
					postId: m.postId ?? note.postId,
					serviceName: m.serviceName,
					obsNamespace: m.obsNamespace,
				})),
			},
			...(note.additionalContents
				? {
						additionalContents: {
							title: note.additionalContents.title,
							main: note.additionalContents.main,
							sub: note.additionalContents.sub,
							url: { ...note.additionalContents.url },
						},
					}
				: {}),
			...(detail
				? {
						comments: [...note.comments]
							.sort((a, b) => a.createdAt - b.createdAt)
							.map((c) => this.#noteCommentWire(c)),
						statisticInfo: { contentType: 0 },
					}
				: {}),
		};
	}

	/** Note comment in the measured real shape (group + Square).
	 * Comment likes
	 * are not modelled, so liked/likeCount stay false/0.
	 * @param {MockNoteComment} comment @returns {NoteCommentWireDto} */
	#noteCommentWire(comment) {
		return {
			commentText: comment.text,
			contentsList: [],
			userInfo: this.#noteUserInfo(comment.authorMid, comment.authorName),
			postId: comment.postId,
			liked: false,
			likeCount: 0,
			createdTime: comment.createdAt,
			commentId: comment.commentId,
		};
	}

	/** contents.contentsStyle from a create/update body: the real
	 * { mediaStyle: { displayType } } object, or a bare displayType
	 * string. Returns undefined when absent/unusable.
	 * @param {any} style @returns {string | undefined} */
	#noteDisplayType(style) {
		if (typeof style === "string") return style;
		const displayType = style?.mediaStyle?.displayType;
		return typeof displayType === "string" ? displayType : undefined;
	}

	/** contents.media from a create/update body, narrowed to the
	 * wire fields (items without an objectId are dropped). Returns
	 * undefined when media is absent/not an array.
	 * @param {any} media @returns {MockNoteMedia[] | undefined} */
	#noteMediaInput(media) {
		if (!Array.isArray(media)) return undefined;
		const num = (/** @type {any} */ v) =>
			typeof v === "number" && Number.isFinite(v) ? v : 0;
		const str = (/** @type {any} */ v) => (typeof v === "string" ? v : "");
		return media
			.filter((m) => m && typeof m.objectId === "string" && m.objectId)
			.map((m) => ({
				width: num(m.width),
				height: num(m.height),
				type: str(m.type),
				size: num(m.size),
				objectId: m.objectId,
				...(typeof m.postId === "string" && m.postId
					? { postId: m.postId }
					: {}),
				serviceName: str(m.serviceName),
				obsNamespace: str(m.obsNamespace),
			}));
	}

	/** Author for a note created in this home. Square homes (homeId =
	 * Square mid) author as the self square member; group homes as
	 * SELF_MID.
	 * @param {string} homeId @returns {{ authorMid: string, authorName: string }} */
	#noteAuthorFor(homeId) {
		const squareMid = this.state.squares.some((sq) => sq.mid === homeId)
			? homeId
			: this.#squareChatOf(homeId)?.squareMid;
		if (squareMid) {
			const self = this.#selfSquareMember(squareMid);
			return {
				authorMid: self?.squareMemberMid ?? SELF_MID,
				authorName: self?.displayName ?? this.state.profile.displayName,
			};
		}
		return { authorMid: SELF_MID, authorName: this.state.profile.displayName };
	}

	/** @param {import("node:http").IncomingMessage} req @param {URL} url @param {string} path @param {Buffer} body @param {SendJsonFn} sendJson */
	#noteApi(req, url, path, body, sendJson) {
		const isSquare = path.startsWith("/sn/api/");
		const prefix = isSquare ? "/sn" : "/ext/note/nt";
		const endpoint = path.slice(prefix.length);
		// Both sides authenticate with the channelAccessToken (field 5
		// of the channel-token response), never the field-1 token.
		const expected = `mock-channel-access-token-${isSquare ? SQUARE_NOTE_CHANNEL_ID : NOTE_CHANNEL_ID}`;
		if (headerValue(req.headers["x-line-channeltoken"]) !== expected) {
			this.#log({ noteApi: endpoint, square: isSquare, authFailed: true });
			return sendJson(401, { code: 401, message: "unauthorized", result: null });
		}
		const ok = (result) => sendJson(200, { code: 0, message: "success", result });
		const fail = (status, message) => sendJson(status, { code: status, message, result: null });
		let input = {};
		if (req.method === "POST" && body.length > 0) {
			try {
				input = JSON.parse(body.toString());
			} catch {
				return fail(400, "invalid JSON body");
			}
		}
		// Request log carries the wire form (never the token): which
		// home/sourceType/lhm and which body keys, so QA can tell the
		// APK form from the abolished flat form at a glance.
		this.#log({
			noteApi: endpoint,
			square: isSquare,
			method: req.method,
			lhm: headerValue(req.headers["x-lhm"]),
			homeId: url.searchParams.get("homeId"),
			sourceType: url.searchParams.get("sourceType"),
			hasRuid: url.searchParams.has("ruid"),
			bodyKeys: Object.keys(input).sort(),
		});
		const ctx = { method: req.method, endpoint, url, input, ok, fail };
		return isSquare ? this.#squareNoteApi(ctx) : this.#groupNoteApi(ctx);
	}

	/** Group note REST (measured real shape). homeId is the group chatMid.
	 * @param {{ method: string, endpoint: string, url: URL, input: any,
	 *   ok: (result: any) => void, fail: (status: number, message: string) => void }} ctx */
	#groupNoteApi({ method, endpoint, url, input, ok, fail }) {
		const S = this.state;
		const homeId = url.searchParams.get("homeId");
		if (!homeId) return fail(400, "homeId required");
		if (!this.#chatOf(homeId)) return fail(404, "home not found");
		/** Note in this home, or undefined (unknown postId/contentId). */
		const findNote = (postId) =>
			S.notes.find((n) => n.postId === postId && n.chatMid === homeId);

		switch (`${method} ${endpoint}`) {
			case "GET /api/v57/post/list.json": {
				// likeLimit / commentLimit / showVideoPostsOnly are
				// accepted and ignored (no embedded likes/comments).
				let posts = S.notes
					.filter((n) => n.chatMid === homeId)
					.sort((a, b) => b.createdAt - a.createdAt);
				const postLimit = Number(url.searchParams.get("postLimit"));
				if (Number.isInteger(postLimit) && postLimit > 0) {
					posts = posts.slice(0, postLimit);
				}
				// Measured empty list: homeInfo only, posts omitted.
				return ok({
					homeInfo: { homeId },
					...(posts.length
						? { posts: posts.map((n) => ({ post: this.#notePostWire(n) })) }
						: {}),
				});
			}
			case "GET /api/v57/post/get.json": {
				const note = findNote(url.searchParams.get("postId"));
				if (!note) return fail(404, "post not found");
				// Measured shape: result.feed.post, comments and
				// statisticInfo embedded in the post.
				return ok({ feed: { post: this.#notePostWire(note, { detail: true }) } });
			}
			case "POST /api/v57/post/create.json": {
				const now = Date.now();
				const mediaDisplayType = this.#noteDisplayType(
					input.contents?.contentsStyle,
				);
				const media = this.#noteMediaInput(input.contents?.media);
				const note = {
					postId: `mock-note-${++S.noteSeq}`,
					chatMid: homeId,
					text: String(input.contents?.text ?? ""),
					...this.#noteAuthorFor(homeId),
					createdAt: now,
					updatedAt: now,
					likedBy: [],
					comments: [],
					...(mediaDisplayType !== undefined ? { mediaDisplayType } : {}),
					...(media !== undefined ? { media } : {}),
				};
				S.notes.push(note);
				return ok({ post: this.#notePostWire(note) });
			}
			case "POST /api/v57/post/update.json": {
				const note = findNote(input.postInfo?.postId);
				if (!note) return fail(404, "post not found");
				if (input.contents?.text !== undefined) {
					note.text = String(input.contents.text);
				}
				const mediaDisplayType = this.#noteDisplayType(
					input.contents?.contentsStyle,
				);
				if (mediaDisplayType !== undefined) {
					note.mediaDisplayType = mediaDisplayType;
				}
				const media = this.#noteMediaInput(input.contents?.media);
				if (media !== undefined) note.media = media;
				note.updatedAt = Date.now();
				return ok({ post: this.#notePostWire(note) });
			}
			case "POST /api/v57/post/delete.json": {
				const postId = url.searchParams.get("postId");
				const idx = S.notes.findIndex(
					(n) => n.postId === postId && n.chatMid === homeId,
				);
				if (idx === -1) return fail(404, "post not found");
				S.notes.splice(idx, 1);
				return ok({ deleted: true });
			}
			case "GET /api/v57/comment/getList.json": {
				const note = findNote(url.searchParams.get("contentId"));
				if (!note) return fail(404, "post not found");
				const comments = [...note.comments]
					.sort((a, b) => a.createdAt - b.createdAt)
					.map((c) => this.#noteCommentWire(c));
				return ok({ comments });
			}
			case "POST /api/v57/comment/create.json": {
				const note = findNote(input.contentId);
				if (!note) return fail(404, "post not found");
				const comment = {
					commentId: `mock-note-comment-${++S.noteCommentSeq}`,
					postId: note.postId,
					...this.#noteAuthorFor(note.chatMid),
					text: String(input.commentText ?? ""),
					createdAt: Date.now(),
				};
				note.comments.push(comment);
				return ok({ comment: this.#noteCommentWire(comment) });
			}
			case "POST /api/v57/like/create.json": {
				const note = findNote(input.contentId);
				if (!note) return fail(404, "post not found");
				if (!note.likedBy.includes(SELF_MID)) note.likedBy.push(SELF_MID);
				return ok({ post: this.#notePostWire(note) });
			}
			case "POST /api/v57/like/cancel.json": {
				const note = findNote(url.searchParams.get("contentId"));
				if (!note) return fail(404, "post not found");
				note.likedBy = note.likedBy.filter((mid) => mid !== SELF_MID);
				return ok({ post: this.#notePostWire(note) });
			}
			default:
				return fail(404, `unknown note endpoint: ${method} ${endpoint}`);
		}
	}

	/** Square note REST (APK form, not live-verified; see header note).
	 * homeId is the Square mid ("s..."), required on every operation;
	 * a squareChatMid ("m...") homeId is unknown here, and the old flat
	 * { chatMid, title, body } form is rejected. sourceType is checked
	 * against the values linejs sends: SQUARE_POST_LIST (APK-confirmed
	 * for the list; assumed for create/update) and POST_END (assumed
	 * detail context for comment/like, mirroring GROUPHOME_END).
	 * Delete / like-cancel are GET in the APK; the mock accepts the
	 * legy gateway form linejs sends (POST + x-lhm, query only), the
	 * same as the group side.
	 * @param {{ method: string, endpoint: string, url: URL, input: any,
	 *   ok: (result: any) => void, fail: (status: number, message: string) => void }} ctx */
	#squareNoteApi({ method, endpoint, url, input, ok, fail }) {
		const S = this.state;
		const homeId = url.searchParams.get("homeId");
		if (!homeId) return fail(400, "homeId required");
		if (!S.squares.some((sq) => sq.mid === homeId)) {
			return fail(404, "home not found");
		}
		const sourceType = url.searchParams.get("sourceType");
		/** @param {string} expected @returns {boolean} */
		const sourceOk = (expected) => sourceType === expected;
		const findNote = (postId) =>
			S.notes.find((n) => n.postId === postId && n.chatMid === homeId);

		switch (`${method} ${endpoint}`) {
			case "GET /api/v57/post/list.json": {
				if (!sourceOk("SQUARE_POST_LIST")) {
					return fail(400, "sourceType=SQUARE_POST_LIST required");
				}
				// likeLimit / commentLimit / showVideoPostsOnly are
				// accepted and ignored (no embedded likes/comments).
				let posts = S.notes
					.filter((n) => n.chatMid === homeId)
					.sort((a, b) => b.createdAt - a.createdAt);
				const postLimit = Number(url.searchParams.get("postLimit"));
				if (Number.isInteger(postLimit) && postLimit > 0) {
					posts = posts.slice(0, postLimit);
				}
				// APK list shape: result.feeds[] of { post }. The empty
				// shape is unverified; feeds: [] is assumed.
				return ok({ feeds: posts.map((n) => ({ post: this.#notePostWire(n) })) });
			}
			case "GET /api/v57/post/get.json": {
				const note = findNote(url.searchParams.get("postId"));
				if (!note) return fail(404, "post not found");
				// likeLimit=-1 / commentLimit=-1 accepted and ignored;
				// comments are always embedded (group post/get shape).
				return ok({ feed: { post: this.#notePostWire(note, { detail: true }) } });
			}
			case "POST /api/v57/post/create.json": {
				if (!sourceOk("SQUARE_POST_LIST")) {
					return fail(400, "sourceType=SQUARE_POST_LIST required");
				}
				if (!url.searchParams.get("ruid")) return fail(400, "ruid required");
				if (!input.postInfo || !input.contents) {
					return fail(400, "postInfo/contents required");
				}
				const now = Date.now();
				const mediaDisplayType = this.#noteDisplayType(input.contents.contentsStyle);
				const media = this.#noteMediaInput(input.contents.media);
				const note = {
					postId: `mock-note-${++S.noteSeq}`,
					chatMid: homeId,
					text: String(input.contents.text ?? ""),
					...this.#noteAuthorFor(homeId),
					createdAt: now,
					updatedAt: now,
					likedBy: [],
					comments: [],
					...(mediaDisplayType !== undefined ? { mediaDisplayType } : {}),
					...(media !== undefined ? { media } : {}),
				};
				S.notes.push(note);
				// Create/update/like result shape is unverified; the
				// group { post } shape is assumed.
				return ok({ post: this.#notePostWire(note) });
			}
			case "POST /api/v57/post/update.json": {
				if (!sourceOk("SQUARE_POST_LIST")) {
					return fail(400, "sourceType=SQUARE_POST_LIST required");
				}
				if (!input.contents) return fail(400, "postInfo/contents required");
				const note = findNote(input.postInfo?.postId);
				if (!note) return fail(404, "post not found");
				if (input.contents.text !== undefined) {
					note.text = String(input.contents.text);
				}
				const mediaDisplayType = this.#noteDisplayType(input.contents.contentsStyle);
				if (mediaDisplayType !== undefined) {
					note.mediaDisplayType = mediaDisplayType;
				}
				const media = this.#noteMediaInput(input.contents.media);
				if (media !== undefined) note.media = media;
				note.updatedAt = Date.now();
				return ok({ post: this.#notePostWire(note) });
			}
			case "POST /api/v57/post/delete.json": {
				const postId = url.searchParams.get("postId");
				const idx = S.notes.findIndex(
					(n) => n.postId === postId && n.chatMid === homeId,
				);
				if (idx === -1) return fail(404, "post not found");
				S.notes.splice(idx, 1);
				return ok({ deleted: true });
			}
			case "GET /api/v57/comment/getList.json": {
				const note = findNote(url.searchParams.get("contentId"));
				if (!note) return fail(404, "post not found");
				// actorId / scrollId / limit accepted and ignored
				// (no paging in the mock).
				const comments = [...note.comments]
					.sort((a, b) => a.createdAt - b.createdAt)
					.map((c) => this.#noteCommentWire(c));
				return ok({ comments });
			}
			case "POST /api/v57/comment/create.json": {
				if (!sourceOk("POST_END")) {
					return fail(400, "sourceType=POST_END required");
				}
				if (!url.searchParams.get("ruid")) return fail(400, "ruid required");
				const note = findNote(input.contentId);
				if (!note) return fail(404, "post not found");
				const comment = {
					commentId: `mock-note-comment-${++S.noteCommentSeq}`,
					postId: note.postId,
					...this.#noteAuthorFor(note.chatMid),
					text: String(input.commentText ?? ""),
					createdAt: Date.now(),
				};
				note.comments.push(comment);
				return ok({ comment: this.#noteCommentWire(comment) });
			}
			case "POST /api/v57/like/create.json": {
				if (!sourceOk("POST_END")) {
					return fail(400, "sourceType=POST_END required");
				}
				if (!url.searchParams.get("ruid")) return fail(400, "ruid required");
				const note = findNote(input.contentId);
				if (!note) return fail(404, "post not found");
				// likedBy holds SELF_MID internally even for Square
				// notes (author is the squareMemberMid); only the
				// derived liked boolean reaches the wire.
				if (!note.likedBy.includes(SELF_MID)) note.likedBy.push(SELF_MID);
				return ok({ post: this.#notePostWire(note) });
			}
			case "POST /api/v57/like/cancel.json": {
				if (!sourceOk("POST_END")) {
					return fail(400, "sourceType=POST_END required");
				}
				const note = findNote(url.searchParams.get("contentId"));
				if (!note) return fail(404, "post not found");
				note.likedBy = note.likedBy.filter((mid) => mid !== SELF_MID);
				return ok({ post: this.#notePostWire(note) });
			}
			default:
				return fail(404, `unknown note endpoint: ${method} ${endpoint}`);
		}
	}

	/** @param {import("node:http").IncomingMessage} req @param {string} path @param {Buffer} body @param {SendJsonFn} sendJson */
	#admin(req, path, body, sendJson) {
		const S = this.state;
		if (req.method === "GET" && path === "/__mock__/health") {
			return sendJson(200, { ok: true, baseUrl: this.baseUrl ?? null, revision: S.revision });
		}
		if (req.method === "GET" && path === "/__mock__/legy-public-key") {
			return sendJson(200, { publicKeyPem: this.legyKeys.publicKeyPem });
		}
		if (req.method === "GET" && path === "/__mock__/state") {
			return sendJson(200, {
				profile: S.profile,
				friends: S.friends,
				contacts: S.contacts ?? [],
				userTickets: S.userTickets,
				chats: S.chats,
				squares: S.squares,
				squareChats: S.squareChats,
				squareMembers: S.squareMembers,
				squareBots: S.squareBots,
				squareMessages: S.squareMessages,
				squareEventSeq: S.squareEventSeq,
				albums: S.albums,
				notes: S.notes.map((n) => ({
					...this.#noteDto(n),
					likedBy: n.likedBy,
					...(n.media ? { media: n.media } : {}),
				})),
				messages: S.messages.map((m) => ({
					...m,
					chunks: m.chunks ? m.chunks.map((c) => Buffer.from(c).toString("base64")) : undefined,
				})),
				revision: S.revision,
				operations: S.operations.length,
				operationLog: S.operations.map((op) => ({
					revision: op.revision,
					type: op.type,
					param1: op.param1,
					param2: op.param2,
					param3: op.param3,
				})),
				notificationSettings: Object.fromEntries(S.notificationSettings),
				liffShares: S.liffShares,
				qrLogin: this.#qrLoginSummary(),
				// Summary only: token values are never exposed.
				encryptedAccessTokens: {
					ttlSeconds: S.encryptedAccessTokenTtlSeconds,
					issueCount: S.encryptedAccessTokenIssueCount,
					activeCount: [...S.encryptedAccessTokens.values()]
						.filter((e) => !e.revoked && e.issuedAt + e.ttlSeconds * 1000 > Date.now()).length,
				},
				obsObjects: [...S.obsObjects.entries()].map(([oid, o]) => ({ oid, size: o.data.length, params: o.params, path: o.path })),
			});
		}
		if (req.method === "GET" && path === "/__mock__/requests") {
			return sendJson(200, { requests: S.requestLog });
		}
		if (req.method === "POST" && path === "/__mock__/reset") {
			this.reset();
			return sendJson(200, { ok: true });
		}
		if (req.method === "POST" && path === "/__mock__/inject-message") {
			try {
				const input = JSON.parse(body.toString() || "{}");
				const message = this.injectMessage(input);
				return sendJson(200, { ok: true, messageId: message.id, revision: S.revision });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		if (req.method === "POST" && path === "/__mock__/inject-square-message") {
			try {
				const input = JSON.parse(body.toString() || "{}");
				const message = this.injectSquareMessage(input);
				return sendJson(200, {
					ok: true,
					messageId: message.id,
					squareChatMid: message.to,
					squareEventSeq: S.squareEventSeq,
				});
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		if (req.method === "POST" && path === "/__mock__/inject-square-read") {
			try {
				const input = JSON.parse(body.toString() || "{}");
				const read = this.injectSquareRead(input);
				return sendJson(200, { ok: true, ...read, squareEventSeq: S.squareEventSeq });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		if (req.method === "POST" && path === "/__mock__/inject-unsend") {
			try {
				const input = JSON.parse(body.toString() || "{}");
				const result = this.injectUnsend(input);
				return sendJson(200, { ok: true, ...result, revision: S.revision });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		// Reaction injection (see injectReaction /
		// injectSquareReaction): mutate stored reactions + push
		// 140 (Talk) / 46+47 (Square).
		if (
			req.method === "POST" &&
			(path === "/__mock__/inject-reaction" ||
				path === "/__mock__/inject-square-reaction")
		) {
			try {
				const input = JSON.parse(body.toString() || "{}");
				const result = path === "/__mock__/inject-reaction"
					? this.injectReaction(input)
					: this.injectSquareReaction(input);
				return sendJson(200, { ok: true, ...result });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		// Chat-detail event injection (see inject* methods): mutate
		// detail state + push the Talk operation / SquareEvent.
		if (
			req.method === "POST" &&
			(path === "/__mock__/inject-operation" ||
				path === "/__mock__/inject-chat-detail" ||
				path === "/__mock__/inject-contact-detail" ||
				path === "/__mock__/inject-square-chat-detail")
		) {
			try {
				const input = JSON.parse(body.toString() || "{}");
				const result =
					path === "/__mock__/inject-operation"
						? { revision: this.injectOperation(input).revision }
						: path === "/__mock__/inject-chat-detail"
							? this.injectChatDetail(input)
							: path === "/__mock__/inject-contact-detail"
								? this.injectContactDetail(input)
								: this.injectSquareChatDetail(input);
				return sendJson(200, { ok: true, ...result });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		// QR login control: mode/pinMode immediate (default) /
		// manual (hold check RPC until approve) / expired (Timeout
		// exception per poll), plus createQrCodeForSecure polling
		// budget. reset restores defaults and releases held checks.
		if (req.method === "GET" && path === "/__mock__/qr-login") {
			return sendJson(200, { ok: true, ...this.#qrLoginSummary() });
		}
		if (req.method === "POST" && path === "/__mock__/qr-login") {
			let input = {};
			try {
				input = JSON.parse(body.toString() || "{}");
			} catch {
				return sendJson(400, { ok: false, error: "invalid JSON body" });
			}
			try {
				return sendJson(200, { ok: true, ...this.setQrLoginControl(input) });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err?.message ?? err) });
			}
		}
		if (req.method === "POST" && path === "/__mock__/qr-login/approve") {
			// { target?: "qr" | "pin" | "both" } (default both):
			// release held checks; with none held, arm the next one.
			let input = {};
			try {
				input = JSON.parse(body.toString() || "{}");
			} catch {
				return sendJson(400, { ok: false, error: "invalid JSON body" });
			}
			const target = input.target ?? "both";
			if (!["qr", "pin", "both"].includes(target)) {
				return sendJson(400, { ok: false, error: 'target must be "qr", "pin" or "both"' });
			}
			const { released } = this.approveQrLogin(target);
			return sendJson(200, { ok: true, released, ...this.#qrLoginSummary() });
		}
		if (req.method === "POST" && path === "/__mock__/force-refresh") {
			S.forceRefreshArmed = true;
			return sendJson(200, { ok: true });
		}
		// Encrypted access token verification hooks. Token values are
		// never returned; entries are described by purpose and timing.
		if (req.method === "GET" && path === "/__mock__/encrypted-access-tokens") {
			const now = Date.now();
			return sendJson(200, {
				ttlSeconds: S.encryptedAccessTokenTtlSeconds,
				issueCount: S.encryptedAccessTokenIssueCount,
				issued: [...S.encryptedAccessTokens.values()].map((e) => ({
					featureType: e.featureType,
					issuedAt: e.issuedAt,
					ttlSeconds: e.ttlSeconds,
					revoked: e.revoked,
					expired: e.issuedAt + e.ttlSeconds * 1000 <= now,
				})),
			});
		}
		if (req.method === "POST" && path === "/__mock__/encrypted-access-token-ttl") {
			// { ttlSeconds } for subsequent issues; 0 issues already-expired
			// tokens, null restores the default.
			let input = {};
			try {
				input = JSON.parse(body.toString() || "{}");
			} catch {
				return sendJson(400, { ok: false, error: "invalid JSON body" });
			}
			if (input.ttlSeconds === null) {
				S.encryptedAccessTokenTtlSeconds = DEFAULT_ENCRYPTED_ACCESS_TOKEN_TTL_SECONDS;
			} else if (Number.isInteger(input.ttlSeconds) && input.ttlSeconds >= 0) {
				S.encryptedAccessTokenTtlSeconds = input.ttlSeconds;
			} else {
				return sendJson(400, { ok: false, error: "ttlSeconds must be a non-negative integer or null" });
			}
			return sendJson(200, { ok: true, ttlSeconds: S.encryptedAccessTokenTtlSeconds });
		}
		if (req.method === "POST" && path === "/__mock__/revoke-encrypted-access-tokens") {
			// { featureType? }: revoke issued tokens (all, or one purpose)
			// so clients hit OBS 401 and must re-issue and retry.
			let input = {};
			try {
				input = JSON.parse(body.toString() || "{}");
			} catch {
				return sendJson(400, { ok: false, error: "invalid JSON body" });
			}
			let revoked = 0;
			for (const entry of S.encryptedAccessTokens.values()) {
				if (input.featureType !== undefined && entry.featureType !== input.featureType) continue;
				if (!entry.revoked) {
					entry.revoked = true;
					revoked++;
				}
			}
			return sendJson(200, { ok: true, revoked });
		}
		return sendJson(404, { ok: false, error: "unknown admin endpoint" });
	}
}

/** @param {import("node:http").IncomingMessage} req @returns {Promise<Buffer>} */
function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

// Keychain encryption matching linejs decryptKeyChainEntries:
// shared = X25519(ephemeralPriv, clientPub); key = SHA256(shared||"Key");
// iv = xorHalves(SHA256(shared||"IV")); AES-256-CBC, no padding (zero-pad).
/** @param {Buffer} ephemeralPrivateKey @param {Buffer} clientPublicKey
 * @param {Buffer} keychain @returns {Buffer} */
function encryptKeychain(ephemeralPrivateKey, clientPublicKey, keychain) {
	const priv = createPrivateKey({
		key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), ephemeralPrivateKey]),
		format: "der",
		type: "pkcs8",
	});
	const pub = createPublicKey({
		key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), clientPublicKey]),
		format: "der",
		type: "spki",
	});
	const shared = diffieHellman({ privateKey: priv, publicKey: pub });
	const key = createHash("sha256").update(shared).update("Key").digest();
	const ivHash = createHash("sha256").update(shared).update("IV").digest();
	const iv = Buffer.alloc(16);
	for (let i = 0; i < 16; i++) iv[i] = ivHash[i] ^ ivHash[i + 16];
	const padded = Buffer.alloc(Math.ceil(keychain.length / 16) * 16);
	keychain.copy(padded);
	const cipher = createCipheriv("aes-256-cbc", key, iv);
	cipher.setAutoPadding(false);
	return Buffer.concat([cipher.update(padded), cipher.final()]);
}

/** @param {MockOptions} [options] @returns {LegyMock} */
export function createLegyMock(options) {
	return new LegyMock(options);
}

/**
 * Identity helper for config.js: returns the config unchanged, the
 * JSDoc type is what gives editors completion/checking on the
 * default/defaults/upstream/mock/proxy/setup shape.
 * @template {import("./types.mjs").MockConfig} T
 * @param {T} config @returns {T}
 */
export function defineConfig(config) {
	return config;
}
