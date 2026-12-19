// legy-mock-proxy: a mock LINE legy server for linejs / linejs-app checks.
//
// - Reproduces the measured legy error pages (/sn, /eg, /ext/note/nt, /hm,
//   /api/v3p/rs, /api/v4p/rs, /api/v3/TalkService.do GET).
// - Answers Thrift RPC (compact protocol 4, binary protocol 3) for QR and
//   email login, profile, friends, chats, message history, send/react/
//   unsend/mark-read, sync polling, E2EE key registration/negotiation and
//   token refresh.
// - /enc speaks the LEGY encrypted transport with a mock RSA keypair.
// - /obs/* and /r/* mock OBS upload/download; /stickers/* serves sticker
//   placeholder images for <img> tags.
// - No CORS headers anywhere: same-origin access is the point. Admin APIs
//   under /__mock__/ are the only JSON endpoints.
//
// Real accounts and real LINE servers are never contacted. Mock tokens are
// clearly marked (legacy: "mock-legacy-token-...", V3: JWT with mock claims).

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
import { seedState, SELF_MID } from "./seed.mjs";
import { encryptE2EETextV2, generateE2EEKeyPair } from "./e2ee.mjs";
import {
	decryptLegyRequest,
	encryptLegyResponse,
	generateLegyKeyPair,
} from "./legy.mjs";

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

const b64url = (buf) => Buffer.from(buf).toString("base64url");

function mockJwt(claims) {
	const header = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
	const payload = b64url(JSON.stringify(claims));
	return `${header}.${payload}.${b64url("mock-signature")}`;
}

let tokenCounter = 0;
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
	constructor(options = {}) {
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
				if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
				res.end("mock internal error\n");
			});
		});
	}

	reset() {
		const seed = seedState();
		this.state = {
			...seed,
			tokens: new Map(),
			refreshTokens: new Map(),
			sessions: new Map(), // authSessionId -> { pinCode, nonce, verified }
			certificates: new Set(),
			operations: [],
			revision: 1,
			messageSeq: 2000000000000000000n,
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
		};
		// Seed OBS objects referenced by seed messages.
		this.state.obsObjects.set("mock-image-1", {
			data: PNG_1PX,
			contentType: "image/png",
			params: { type: "image", name: "mock-image.png" },
		});
		this.state.obsObjects.set("mock-file-1", {
			data: Buffer.from("legy-mock-proxy file content\n"),
			contentType: "text/plain",
			params: { type: "file", name: "mock-note.txt" },
		});
	}

	listen(port = 0, host = "127.0.0.1") {
		return new Promise((resolve) => {
			this.http.listen(port, host, () => {
				const addr = this.http.address();
				this.port = addr.port;
				this.host = host;
				this.baseUrl = `http://${host}:${addr.port}`;
				resolve(this);
			});
		});
	}

	close() {
		return new Promise((resolve) => {
			this.http.closeAllConnections?.();
			this.http.close(() => resolve());
		});
	}

	// ---------- helpers ----------

	#log(entry) {
		this.state.requestLog.push({ at: Date.now(), ...entry });
		if (this.state.requestLog.length > 500) this.state.requestLog.shift();
		if (this.options.log) console.log("[legy-mock-proxy]", JSON.stringify(entry));
	}

	#nextMessageId() {
		return String(this.state.messageSeq++);
	}

	#chatOf(mid) {
		return this.state.chats.find((c) => c.chatMid === mid);
	}

	#messagesIn(chatMid) {
		return this.state.messages
			.filter((m) =>
				m.toType === 0
					? (m.from === chatMid && m.to === SELF_MID) || (m.from === SELF_MID && m.to === chatMid)
					: m.to === chatMid,
			)
			.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
	}

	#pushOperation(op) {
		const revision = ++this.state.revision;
		const operation = { revision, createdTime: Date.now(), ...op };
		this.state.operations.push(operation);
		return operation;
	}

	#addMessage(message, opType) {
		this.state.messages.push(message);
		this.#pushOperation({
			type: opType,
			param1: message.toType === 0 ? (message.from === SELF_MID ? message.to : message.from) : message.to,
			param2: message.id,
			message,
		});
		return message;
	}

	/** Inject an incoming message (admin API / tests). */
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

	#profileFields() {
		const p = this.state.profile;
		return [
			[11, 1, p.mid],
			[11, 3, p.userid],
			[11, 10, p.phone],
			[11, 11, p.email],
			[11, 12, p.regionCode],
			[11, 20, p.displayName],
			[11, 24, p.statusMessage],
			[2, 31, true],
			[2, 32, false],
			[11, 33, "/mock/profile/self.jpg"],
		];
	}

	#contactFields(f) {
		return [
			[11, 1, f.mid],
			[10, 2, 1766000000000],
			[8, 10, 0], // ContactType.MID
			[8, 11, 1], // ContactStatus.FRIEND
			[11, 22, f.displayName],
			[11, 26, f.statusMessage],
			[2, 31, true],
			[2, 32, true],
			[11, 37, `/mock/profile/${f.userid}.jpg`],
		];
	}

	#messageFields(m) {
		return [
			[11, 1, m.from],
			[11, 2, m.to],
			[8, 3, m.toType],
			[11, 4, m.id],
			[10, 5, m.createdTime],
			[10, 6, m.createdTime],
			[11, 10, m.text],
			[2, 14, m.hasContent ?? false],
			[8, 15, m.contentType],
			[13, 18, [11, 11, m.contentMetadata ?? {}]],
			[3, 19, 0],
			[15, 20, [11, m.chunks]],
			[11, 21, m.relatedMessageId],
			[8, 23, m.readCount ?? 0],
			[
				15,
				27,
				[
					12,
					(m.reactions ?? []).map((r) => [
						[11, 1, r.fromUserMid],
						[10, 2, r.atMillis],
						[12, 3, [[8, 1, r.reactionType]]],
					]),
				],
			],
		];
	}

	#chatFields(c) {
		const extra =
			c.type === 0
				? [
						[
							12,
							1,
							[
								[11, 1, SELF_MID],
								[13, 4, [11, 10, Object.fromEntries(c.memberMids.map((m) => [m, 1766000000000]))]],
								[13, 5, [11, 10, {}]],
							],
						],
					]
				: [[12, 2, [[11, 1, c.chatMid]]]];
		return [
			[8, 1, c.type],
			[11, 2, c.chatMid],
			[10, 3, c.createdTime],
			[2, 4, false],
			[11, 6, c.chatName],
			[11, 7, `/mock/chat/${c.chatMid.slice(0, 8)}.jpg`],
			[12, 8, extra],
		];
	}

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

	#e2eePublicKeyFields(k) {
		return [
			[8, 1, 1],
			[8, 2, k.keyId],
			[11, 4, k.publicKey],
			[10, 5, k.createdTime ?? 1766000000000],
		];
	}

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

	#rpc(path, name, args, authToken) {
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
				const session = S.sessions.get(sessionId) ?? {};
				return {
					fields: [
						[
							12,
							0,
							[
								[11, 1, `https://line.me/R/au/l/mock-qr-secure?session=${sessionId}`],
								[8, 2, 12],
								[8, 3, 1],
								[11, 4, session.nonce ?? "mock-nonce"],
							],
						],
					],
				};
			}
			case "checkQrCodeVerified":
			case "checkPinCodeVerified":
				// Mock approves immediately; the PIN is still shown by the
				// client because verifyCertificate fails first (default).
				return { fields: [[12, 0, [[2, 1, true]]]] };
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
			return { exception: [1, "mock: AUTHENTICATION_FAILED (unknown token)"] };
		}
		if (S.forceRefreshArmed && S.tokens.get(authToken).kind === "v3" && path === "/S4") {
			S.forceRefreshArmed = false;
			return { exception: [119, "MUST_REFRESH_V3_TOKEN"] };
		}
		return this.#talkRpc(path, name, args, arg1);
	}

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
				return { fields: [[12, 0, [[10, 1, 1], [13, 2, [11, 11, {}]]]]] };
			case "getAllContactIds":
				return { fields: [[15, 0, [11, S.friends.map((f) => f.mid)]]] };
			case "getBlockedContactIds":
			case "getBlockedRecommendationIds":
				return { fields: [[15, 0, [11, []]]] };
			case "getContact": {
				const mid = args?.[2];
				const f = S.friends.find((x) => x.mid === mid);
				if (!f) return { exception: [5, "mock: contact not found"] };
				return { fields: [[12, 0, this.#contactFields(f)]] };
			}
			case "getContacts": {
				const mids = args?.[2] ?? [];
				const list = mids
					.map((mid) => S.friends.find((x) => x.mid === mid))
					.filter(Boolean)
					.map((f) => this.#contactFields(f));
				return { fields: [[15, 0, [12, list]]] };
			}
			case "getContactsV2": {
				const mids = arg1[1] ?? [];
				const contacts = {};
				for (const mid of mids) {
					const f = S.friends.find((x) => x.mid === mid);
					if (f) contacts[mid] = [[12, 3, this.#contactFields(f)]];
				}
				return { fields: [[12, 0, [[13, 1, [11, 12, contacts]]]]] };
			}
			case "getAllChatMids":
				return {
					fields: [
						[
							12,
							0,
							[
								[14, 1, [11, S.chats.map((c) => c.chatMid)]],
								[14, 2, [11, []]],
							],
						],
					],
				};
			case "getChats": {
				const chatMids = arg1[1] ?? S.chats.map((c) => c.chatMid);
				const chats = chatMids
					.map((mid) => this.#chatOf(mid))
					.filter(Boolean)
					.map((c) => this.#chatFields(c));
				return { fields: [[12, 0, [[15, 1, [12, chats]]]]] };
			}
			case "getMessageBoxes": {
				const req = args?.[2] ?? {};
				const limit = req[4] ?? 100;
				const lastPerBox = req[6] ?? 1;
				const boxes = S.chats.slice(0, limit).map((c) => {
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
				const idx = S.messages.findIndex((m) => m.id === String(messageId));
				if (idx === -1) return { exception: [64, "mock: MESSAGE_NOT_FOUND"] };
				const [removed] = S.messages.splice(idx, 1);
				this.#pushOperation({
					type: 65, // NOTIFIED_DESTROY_MESSAGE
					param1: removed.toType === 0 ? removed.to : removed.to,
					param2: removed.id,
				});
				return { fields: [] };
			}
			case "react": {
				const req = arg1;
				const messageId = String(req[2]);
				const reactionType = req[3]?.[1] ?? 2;
				const m = S.messages.find((x) => x.id === messageId);
				if (!m) return { exception: [64, "mock: MESSAGE_NOT_FOUND"] };
				m.reactions = (m.reactions ?? []).filter((r) => r.fromUserMid !== SELF_MID);
				if (reactionType !== 1) {
					m.reactions.push({ fromUserMid: SELF_MID, atMillis: Date.now(), reactionType });
				}
				this.#pushOperation({ type: 139, param1: m.to, param2: m.id });
				return { fields: [] };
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
			case "acquireEncryptedAccessToken":
				return { fields: [[11, 0, `mock-encrypted-access-${randomBytes(6).toString("hex")}`]] };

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
					fields: [[12, 0, [[14, 1, [11, S.friends.map((f) => f.mid)]]]]],
				};
			case "getContactsV3": {
				const targets = arg1[1] ?? [];
				const responses = targets
					.map((t) => S.friends.find((f) => f.mid === t[1]))
					.filter(Boolean)
					.map((f) => [
						[11, 1, f.mid],
						[
							12,
							3,
							[
								[10, 1, Date.now()],
								[11, 2, f.displayName],
								[11, 3, `/mock/profile/${f.userid}.jpg`],
							],
						],
					]);
				return { fields: [[12, 0, [[15, 1, [12, responses]]]]] };
			}
			default:
				return { exception: [117, `mock: NOT_AVAILABLE_API ${name} (${path})`] };
		}
	}

	// ---------- HTTP layer ----------

	async #handle(req, res) {
		const url = new URL(req.url, "http://mock.invalid");
		// linejs OBS builds https://obs.line-apps.com//r/... (double slash).
		const path = url.pathname.replace(/\/{2,}/g, "/");
		const body = await readBody(req);
		this.#log({ method: req.method, path });
		const send = (status, data, headers = {}) => {
			res.writeHead(status, { server: "legy", ...headers });
			res.end(data);
		};
		const sendJson = (status, obj) =>
			send(status, JSON.stringify(obj), { "content-type": "application/json" });

		// Admin API (mock-only, JSON). Still no CORS headers.
		if (path.startsWith("/__mock__/")) {
			return this.#admin(req, path, body, sendJson);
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
			if (path === "/Q") return sendJson(200, { result: { verifier: "mock-q-verifier" } });
			if (path.startsWith("/stickers/") || path.startsWith("/mock/")) {
				return send(200, PNG_1PX, { "content-type": "image/png" });
			}
			if (path.startsWith("/obs/") || path.startsWith("/r/")) {
				return this.#obsDownload(path, send, sendJson);
			}
			if (["/S4", "/S3", "/SQ1", "/AS4", "/SYNC4", "/P4"].includes(path)) {
				return send(403, "");
			}
			return send(404, "");
		}

		if (req.method === "POST") {
			if (path === "/enc") return this.#enc(req, body, send);
			if (path === "/CA5" || path === "/ECA5") return this.#compactMessage(req, path, body, send);
			if (path.startsWith("/obs/") || path.startsWith("/r/")) {
				return this.#obsUpload(req, path, body, send);
			}
			// Thrift RPC on any other path (legy service paths).
			return this.#thriftRpc(req, path, body, send);
		}

		if (req.method === "OPTIONS") {
			// Like the real legy: 200, but no Access-Control-Allow-Origin.
			return send(200, "");
		}
		return send(405, "");
	}

	#thriftRpc(req, path, body, send, authTokenOverride) {
		let parsed;
		try {
			parsed = readMessage(body);
		} catch {
			return send(400, "");
		}
		const authToken = authTokenOverride ?? req.headers["x-line-access"];
		const result = this.#rpc(path, parsed.name, parsed.data, authToken);
		this.#log({ rpc: parsed.name, path, exception: result.exception?.[1] });
		const fields = result.exception
			? [[12, 1, this.#exceptionFields(result.exception[0], result.exception[1])]]
			: result.fields;
		return send(200, writeMessage(fields, parsed.name, parsed.protocol), {
			"content-type": "application/x-thrift",
		});
	}

	#enc(req, body, send) {
		const decrypted = decryptLegyRequest({
			privateKeyPem: this.legyKeys.privateKeyPem,
			xLcs: req.headers["x-lcs"],
			body,
		});
		if (!decrypted) {
			// Same shape as the real gf/legy-jp /enc for probes and for
			// clients encrypting to LINE's key: empty 404.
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
		const result = this.#rpc(innerPath, parsed.name, parsed.data, decrypted.accessToken);
		this.#log({ enc: innerPath, rpc: parsed.name, exception: result.exception?.[1] });
		const fields = result.exception
			? [[12, 1, this.#exceptionFields(result.exception[0], result.exception[1])]]
			: result.fields;
		const responseBody = writeMessage(fields, parsed.name, parsed.protocol);
		return send(
			200,
			encryptLegyResponse({ aesKey: decrypted.aesKey, status: 200, body: responseBody }),
			{ "content-type": "application/x-thrift", "x-le": "7" },
		);
	}

	#compactMessage(req, path, body, send) {
		const authToken = req.headers["x-line-access"];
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

	#lf1(req, sendJson) {
		const verifier = req.headers["x-line-access"];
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

	#obsUpload(req, path, body, send) {
		let params = {};
		try {
			params = JSON.parse(Buffer.from(req.headers["x-obs-params"] ?? "", "base64").toString());
		} catch {}
		const oid = `mock-obs-${++this.state.obsSeq}`;
		this.state.obsObjects.set(oid, {
			data: body,
			contentType: req.headers["content-type"] ?? "application/octet-stream",
			params,
		});
		const hash = createHash("sha256").update(body).digest("hex");
		this.#log({ obsUpload: path, oid, size: body.length });
		return send(200, "", { "x-obs-oid": oid, "x-obs-hash": hash });
	}

	#obsDownload(path, send, sendJson) {
		// /r/talk/m/<messageId>[/preview|/object_info.obs]
		// /obs/<...>/<oid> and /r/<...>/<oid>
		const parts = path.split("/").filter(Boolean);
		if (parts[1] === "talk" && parts[2] === "m" && parts[3]) {
			const message = this.state.messages.find((m) => m.id === parts[3]);
			const oid = message?.contentMetadata?.OID ?? parts[3];
			const obj = oid ? this.state.obsObjects.get(oid) : undefined;
			if (!obj) return send(404, "");
			if (parts[4] === "object_info.obs") {
				return sendJson(200, {
					oid,
					svc: "talk",
					size: obj.data.length,
					name: obj.params?.name ?? "mock",
					ctime: new Date().toISOString(),
				});
			}
			return send(200, obj.data, { "content-type": obj.contentType });
		}
		const oid = parts[parts.length - 1];
		const obj = this.state.obsObjects.get(oid);
		if (!obj) return send(404, "");
		return send(200, obj.data, { "content-type": obj.contentType });
	}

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
				chats: S.chats,
				messages: S.messages.map((m) => ({
					...m,
					chunks: m.chunks ? m.chunks.map((c) => Buffer.from(c).toString("base64")) : undefined,
				})),
				revision: S.revision,
				operations: S.operations.length,
				obsObjects: [...S.obsObjects.keys()],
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
		if (req.method === "POST" && path === "/__mock__/force-refresh") {
			S.forceRefreshArmed = true;
			return sendJson(200, { ok: true });
		}
		return sendJson(404, { ok: false, error: "unknown admin endpoint" });
	}
}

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

export function createLegyMock(options) {
	return new LegyMock(options);
}
