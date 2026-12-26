// MITM proxy core: CONNECT ingress, TLS-direct ingress (hosts override /
// transparent), HTTP handling with streaming, rule dispatch to mock
// backend / upstream / tunnel. See DESIGN.md.
//
// Downstream (app side) terminates both HTTP/2 and HTTP/1.1 via ALPN:
// h1 goes to the http core as before, h2 decrypted bytes are piped to a
// loopback h2c core and handled through the http2 compatibility API.
// Upstream and mock backend stay HTTP/1.1 (translated at this edge).

import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { CertificateAuthority } from "./ca.mjs";
import { RuleEngine, applyRewriteOps } from "./rules.mjs";
import { Upstream } from "./upstream.mjs";
import { FlowLog, maskHeaders } from "./flowlog.mjs";
import * as thriftCodec from "./codec-thrift.mjs";
import { createPushRewritePair, hasPushHook } from "./push-rewrite.mjs";
import { ThriftCaptureWriter } from "./capture-thrift.mjs";
import { SERVICE_FOR_PATH } from "./handlers.mjs";

const REWRITE_LIMIT = 8 * 1024 * 1024;
const STREAMING_PATHS = [/^\/P4/, /^\/P5/, /^\/NP4/, /^\/NP5/, /^\/SYNC4/, /^\/SYNC3/, /^\/PUSH\//];

// Hop-by-hop headers must not cross the h1<->h2 translation edge: on the
// h2 side Node throws (or resets the stream) for connection-specific
// headers. Headers nominated by a Connection value are stripped too
// (see normalizeHeaders). Pseudo-headers (":method" etc.) are stripped
// by prefix.
const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"proxy-authenticate",
	"proxy-authorization",
]);

/** @typedef {object} ProxyOptions
 * @property {number} [mockPort] mock backend plain HTTP port
 * @property {CertificateAuthority} [ca]
 * @property {string} [caDataDir]
 * @property {string | import("./rules.mjs").RuleConfig} [rules] preset name | config
 * @property {{ onRequest?: (ctx: any) => any, onResponse?: (ctx: any) => any,
 *   onSync?: (ctx: import("./push-rewrite.mjs").PushSyncContext) => any,
 *   onPushFrame?: (ctx: import("./push-rewrite.mjs").PushFrameContext) => any }} [hook]
 *   onSync/onPushFrame rewrite upstream-bound /PUSH/ streams frame by
 *   frame (see src/push-rewrite.mjs); onRequest/onResponse do not
 *   apply to streaming paths.
 * @property {Record<string, import("./upstream.mjs").UpstreamTarget>} [upstreamMap]
 * @property {string} [dohUrl]
 * @property {boolean} [upstreamInsecure]
 * @property {string} [adminToken]
 * @property {string} [capturePath]
 * @property {boolean} [captureBodies]
 * @property {string} [captureThriftDir] directory for per-RPC decoded
 *   thrift JSON capture files (src/capture-thrift.mjs); created when
 *   missing. Independent of capturePath/captureBodies.
 * @property {boolean} [unmaskTokens]
 * @property {string[]} [clientAllowlist] remote IPs; empty = allow all
 * @property {boolean} [log]
 */

/** TLS socket carrying the SNI host/port seen at ingress (mock-internal).
 * @typedef {import("node:tls").TLSSocket & {
 *   __legyHost?: string, __legyPort?: number, __legySawRequest?: boolean,
 *   __legyMeta?: LegyConnMeta,
 * }} LegyTlsSocket */

/** Connection metadata for one terminated TLS connection. For h2 the
 * request socket is the loopback pipe connection, so this travels in a
 * side map keyed by that connection's remotePort instead of on the
 * socket. markSawRequest feeds the pinning-fallback check: any stream
 * reaching #handleHttp counts as "request arrived".
 * @typedef {object} LegyConnMeta
 * @property {string} host
 * @property {number} port
 * @property {() => void} markSawRequest */

export class LegyProxy {
	/** @type {ProxyOptions} */
	options;
	/** @type {number} */
	mockPort;
	/** @type {CertificateAuthority} */
	ca;
	/** @type {RuleEngine} */
	rules;
	/** @type {ProxyOptions["hook"] | null} */
	hook;
	/** @type {Upstream} */
	upstream;
	/** @type {FlowLog} */
	flowLog;
	/** @type {ThriftCaptureWriter | null} */
	thriftCapture;
	/** @type {Map<string, number>} host -> expiry (pinning fallback) */
	tunnelHosts;
	/** @type {(import("node:http").Server | import("node:net").Server)[]} */
	servers;
	/** @type {Set<import("node:net").Socket>} */
	sockets;
	/** @type {import("node:http").Server} */
	httpCore;
	/** @type {import("node:http2").Http2Server} */
	h2Core;
	/** remotePort of the loopback pipe connection -> metadata entry.
	 * Entries are created by the h2 core "connection" event (or by the
	 * pipe setup, whichever runs first) and deleted on connection close.
	 * @type {Map<number, { meta: LegyConnMeta | null,
	 *   serverSocket: import("node:net").Socket | null }>} */
	h2Meta;
	/** @type {Promise<void> | null} */
	h2ListenPromise;
	/** @type {number} */
	h2Port;
	/** @type {number} */
	connectPort;
	/** @type {number} */
	tlsPort;

	/** @param {ProxyOptions} [options] */
	constructor(options = {}) {
		this.options = options;
		this.mockPort = options.mockPort ?? 8917;
		this.ca = options.ca ?? new CertificateAuthority({ dataDir: options.caDataDir });
		this.rules = new RuleEngine(options.rules ?? "observe");
		this.hook = options.hook ?? null;
		this.upstream = new Upstream({
			upstreamMap: options.upstreamMap ?? {},
			dohUrl: options.dohUrl,
			insecure: options.upstreamInsecure ?? false,
		});
		this.flowLog = new FlowLog({
			capturePath: options.capturePath,
			captureBodies: options.captureBodies ?? false,
			unmask: options.unmaskTokens ?? false,
		});
		this.thriftCapture = options.captureThriftDir
			? new ThriftCaptureWriter({
				dir: options.captureThriftDir,
				log: options.log ?? false,
			})
			: null;
		this.tunnelHosts = new Map(); // host -> expiry (pinning fallback)
		this.servers = [];
		this.httpCore = http.createServer((req, res) => {
			this.#handleHttp(req, res).catch((err) => this.#fail(req, res, err));
		});
		this.httpCore.on("upgrade", (req, socket, head) => this.#upgrade(req, socket, head));
		// Long-poll / push can idle for minutes.
		this.httpCore.timeout = 0;
		this.httpCore.headersTimeout = 0;
		this.httpCore.requestTimeout = 0;

		// Loopback h2c core for downstream HTTP/2. Decrypted bytes from
		// ALPN-h2 TLS connections are piped here (see #terminateTls);
		// requests arrive through the compatibility API like h1.
		// maxHeaderListPairs: Node default 128 is low for header-heavy
		// clients; 512 pairs is still bounded. peerMaxConcurrentStreams
		// (100) and maxSessionMemory (10MB) defaults are kept.
		this.h2Core = http2.createServer({ maxHeaderListPairs: 512 });
		this.h2Meta = new Map();
		this.h2ListenPromise = null;
		this.h2Port = 0;
		this.h2Core.on("request", (req, res) => {
			this.#handleHttp(req, res).catch((err) => this.#fail(req, res, err));
		});
		this.h2Core.on("connection", (socket) => {
			this.#track(socket);
			socket.on("error", () => {});
			const key = socket.remotePort;
			let entry = this.h2Meta.get(key);
			if (!entry || entry.serverSocket) {
				// Fresh entry, or a stale one whose server socket is a
				// previous connection reusing this ephemeral port.
				entry = { meta: null, serverSocket: null };
				this.h2Meta.set(key, entry);
			}
			entry.serverSocket = socket;
			socket.on("close", () => {
				if (this.h2Meta.get(key) === entry) this.h2Meta.delete(key);
			});
		});
		// Session/stream errors must never take the process down; the
		// per-request error handling reports what it can. The "stream"
		// event fires alongside "request" (core + compat API) — only an
		// error listener is attached here, no double processing.
		this.h2Core.on("session", (session) => {
			session.on("error", (err) => {
				if (this.options.log) console.error("[legy-proxy] h2 session error:", err.message);
			});
			// Long-lived PUSH streams idle for minutes: no session timeout.
			session.setTimeout(0);
		});
		this.h2Core.on("stream", (stream) => stream.on("error", () => {}));
		this.h2Core.on("sessionError", (err) => {
			if (this.options.log) console.error("[legy-proxy] h2 sessionError:", err.message);
		});
		this.h2Core.on("unknownProtocol", (socket) => socket.destroy());
		this.h2Core.on("error", (err) => {
			if (this.options.log) console.error("[legy-proxy] h2 core error:", err.message);
		});
		// Long-poll / push can idle for minutes (same as httpCore).
		// headersTimeout/requestTimeout are not in the http2 types; set
		// them anyway in case the compatibility layer reads them.
		/** @type {any} */ (this.h2Core).timeout = 0;
		/** @type {any} */ (this.h2Core).headersTimeout = 0;
		/** @type {any} */ (this.h2Core).requestTimeout = 0;
	}

	/** Start the loopback h2c core on an ephemeral port (once).
	 * @returns {Promise<void>} */
	#ensureH2Core() {
		if (!this.h2ListenPromise) {
			this.h2ListenPromise = listenOn(this.h2Core, 0, "127.0.0.1")
				.then(() => {
					this.h2Port = /** @type {import("node:net").AddressInfo} */ (this.h2Core.address()).port;
				})
				.catch((err) => {
					this.h2ListenPromise = null;
					throw err;
				});
		}
		return this.h2ListenPromise;
	}

	/** @param {{ connectPort?: number, tlsPort?: number, host?: string }} [options]
	 * @returns {Promise<LegyProxy>} */
	async listen({ connectPort = 8918, tlsPort = 8943, host = "0.0.0.0" } = {}) {
		await this.#ensureH2Core();
		// Explicit CONNECT proxy (+ plain HTTP absolute-form + admin).
		const connectServer = http.createServer((req, res) => {
			if (req.url.startsWith("/__proxy__/")) return this.#admin(req, res);
			// Plain HTTP forward-proxy request (absolute-form) or direct.
			this.#handleHttp(req, res).catch((err) => this.#fail(req, res, err));
		});
		connectServer.timeout = 0;
		connectServer.headersTimeout = 0;
		connectServer.requestTimeout = 0;
		connectServer.on("connection", (socket) => this.#track(socket));
		connectServer.on("connect", (req, socket, head) => this.#connect(req, socket, head));
		connectServer.on("upgrade", (req, socket, head) => this.#upgrade(req, socket, head));
		await listenOn(connectServer, connectPort, host);
		this.connectPort = /** @type {import("node:net").AddressInfo} */ (connectServer.address()).port;
		this.servers.push(connectServer);

		// TLS-direct listener (hosts override / transparent REDIRECT).
		const tlsServer = net.createServer((socket) => this.#tlsDirect(this.#track(socket)));
		await listenOn(tlsServer, tlsPort, host);
		this.tlsPort = /** @type {import("node:net").AddressInfo} */ (tlsServer.address()).port;
		this.servers.push(tlsServer);
		return this;
	}

	/** @returns {Promise<void>} */
	async close() {
		for (const socket of this.sockets ?? []) socket.destroy();
		for (const server of this.servers) {
			if ("closeAllConnections" in server) server.closeAllConnections();
			await new Promise((resolve) => server.close(() => resolve()));
		}
		this.servers = [];
		if (this.h2ListenPromise) {
			await this.h2ListenPromise.catch(() => {});
			// Loopback sockets were destroyed above, so sessions are gone
			// and this callback fires; ignore "not running" errors.
			await new Promise((resolve) => this.h2Core.close(() => resolve()));
			this.h2ListenPromise = null;
			this.h2Port = 0;
			this.h2Meta.clear();
		}
	}

	#track(socket) {
		this.sockets ??= new Set();
		this.sockets.add(socket);
		socket.on("close", () => this.sockets.delete(socket));
		return socket;
	}

	#allowed(remoteAddress) {
		const list = this.options.clientAllowlist;
		if (!list?.length) return true;
		return list.includes(remoteAddress) || list.includes(remoteAddress?.replace("::ffff:", ""));
	}

	// ---------- ingress ----------

	async #connect(req, socket, head) {
		const [host, portStr] = (req.url ?? "").split(":");
		const port = Number(portStr ?? 443);
		if (!this.#allowed(socket.remoteAddress)) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		const hostRule = this.rules.decideHost(host);
		const pinningFallback = (this.tunnelHosts.get(host) ?? 0) > Date.now();
		if (hostRule?.action === "tunnel" || pinningFallback) {
			this.flowLog.record({
				host, port, method: "CONNECT", action: "tunnel",
				note: pinningFallback ? "pinning fallback" : "rule",
			});
			try {
				const upstream = await this.upstream.connectRaw(host, port);
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head?.length) upstream.write(head);
				socket.pipe(upstream);
				upstream.pipe(socket);
				socket.on("error", () => upstream.destroy());
				upstream.on("error", () => socket.destroy());
			} catch {
				socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
			}
			return;
		}
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		this.#terminateTls(socket, host, port, head?.length ? head : null);
	}

	#tlsDirect(socket) {
		if (!this.#allowed(socket.remoteAddress)) {
			socket.destroy();
			return;
		}
		// Peek at the ClientHello for SNI (tunnel decision needs it before
		// we commit to MITM).
		let buffer = Buffer.alloc(0);
		const onData = async (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			const sni = parseSni(buffer);
			if (sni === undefined && buffer.length < 16384) return; // need more
			socket.removeListener("data", onData);
			socket.pause();
			const host = sni ?? "unknown";
			const hostRule = this.rules.decideHost(host);
			const pinningFallback = (this.tunnelHosts.get(host) ?? 0) > Date.now();
			if (hostRule?.action === "tunnel" || pinningFallback) {
				this.flowLog.record({
					host, method: "TLS", action: "tunnel",
					note: pinningFallback ? "pinning fallback" : "rule",
				});
				try {
					const upstream = await this.upstream.connectRaw(host, 443);
					upstream.write(buffer);
					socket.pipe(upstream);
					upstream.pipe(socket);
					socket.on("error", () => upstream.destroy());
					upstream.on("error", () => socket.destroy());
				} catch {
					socket.destroy();
				}
				return;
			}
			this.#terminateTls(socket, host, 443, buffer);
		};
		socket.on("data", onData);
		socket.on("error", () => {});
	}

	#terminateTls(socket, host, port, initial = null) {
		const leaf = this.ca.leafFor(host);
		// TLSSocket does not consume data already unshifted into the raw
		// socket, so peeked bytes (ClientHello / CONNECT head) are fed
		// through a wrapping Duplex that replays them first.
		const transport = initial ? new ReplayDuplex(socket, initial) : socket;
		const tlsSocket = /** @type {LegyTlsSocket} */ (new tls.TLSSocket(transport, {
			isServer: true,
			cert: leaf.certPem,
			key: leaf.keyPem,
			ALPNProtocols: ["h2", "http/1.1"],
			SNICallback: (servername, cb) => {
				try {
					const l = this.ca.leafFor(servername || host);
					cb(null, tls.createSecureContext({ cert: l.certPem, key: l.keyPem }));
				} catch (err) {
					cb(err);
				}
			},
		}));
		tlsSocket.__legyHost = host;
		tlsSocket.__legyPort = port;
		const connectedAt = Date.now();
		let sawRequest = false;
		let fallbackMarked = false;
		// ALPN no-overlap (client offered neither h2 nor http/1.1) is a
		// protocol mismatch, not certificate pinning: never tunnel-fallback
		// for it. Server-side OpenSSL reports ERR_SSL_NO_APPLICATION_PROTOCOL.
		let alpnMismatch = false;
		const markFallback = (reason) => {
			if (fallbackMarked || sawRequest || alpnMismatch) return;
			fallbackMarked = true;
			this.tunnelHosts.set(host, Date.now() + 10 * 60_000);
			this.flowLog.record({
				host, method: "TLS", action: "tunnel-fallback", note: reason,
			});
		};
		/** @type {LegyConnMeta} */
		const meta = {
			host,
			port,
			markSawRequest: () => {
				sawRequest = true;
				tlsSocket.__legySawRequest = true;
			},
		};
		tlsSocket.__legyMeta = meta;
		tlsSocket.on("error", (err) => {
			// In TLS 1.3 the server side "establishes" before the client
			// rejects the certificate, so the signal is: error/close
			// before any HTTP request arrived on this connection.
			if (err.code === "ERR_SSL_NO_APPLICATION_PROTOCOL") alpnMismatch = true;
			markFallback(`TLS error before request: ${err.code ?? err.message}`);
			tlsSocket.destroy();
		});
		tlsSocket.on("close", () => {
			if (Date.now() - connectedAt < 5000) {
				markFallback("TLS closed before request (pinning?)");
			}
		});
		// A client rejecting the certificate (pinning) aborts the
		// handshake before "secure" fires. On CONNECT sockets
		// (allowHalfOpen) that surfaces only as readable "end" — no
		// error, no close — so treat end-before-secure as the same
		// pinning signal and clean the half-open socket up.
		let secureSeen = false;
		tlsSocket.on("end", () => {
			if (!secureSeen) {
				markFallback("TLS ended before request (pinning?)");
				tlsSocket.destroy();
			}
		});
		// Branch on the negotiated ALPN once the handshake completes.
		// The TLSSocket must be flowing for handshake failure alerts
		// (e.g. a pinning client rejecting the certificate) to surface
		// as error/close before "secure"; decrypted bytes arriving in
		// the meantime are buffered here and unshifted back, so neither
		// path loses the first request / h2 client preface.
		// No ALPN extension from the client (alpnProtocol === false)
		// keeps the historical h1 path.
		/** @type {Buffer[]} */
		const earlyChunks = [];
		const onEarlyData = (chunk) => earlyChunks.push(chunk);
		tlsSocket.on("data", onEarlyData);
		tlsSocket.once("secure", () => {
			secureSeen = true;
			tlsSocket.removeListener("data", onEarlyData);
			tlsSocket.pause();
			if (earlyChunks.length) {
				try {
					tlsSocket.unshift(Buffer.concat(earlyChunks));
				} catch {
					// Readable side already ended; nothing to replay into.
				}
			}
			if (tlsSocket.alpnProtocol === "h2") {
				this.#pipeToH2Core(tlsSocket, meta).catch((err) => {
					// Internal loopback failure, not pinning evidence:
					// drop this connection without marking tunnel fallback.
					if (this.options.log) console.error("[legy-proxy] h2 pipe failed:", err.message);
					tlsSocket.destroy();
				});
			} else {
				this.httpCore.emit("connection", tlsSocket);
			}
		});
		socket.resume();
	}

	/** Pipe decrypted h2 bytes to the loopback h2c core and back.
	 * @param {LegyTlsSocket} tlsSocket @param {LegyConnMeta} meta */
	async #pipeToH2Core(tlsSocket, meta) {
		await this.#ensureH2Core();
		if (tlsSocket.destroyed) return;
		const loopback = net.connect(this.h2Port, "127.0.0.1");
		this.#track(loopback);
		loopback.on("error", () => tlsSocket.destroy());
		tlsSocket.on("close", () => loopback.destroy());
		await new Promise((resolve, reject) => {
			const onError = (err) => reject(err);
			loopback.once("error", onError);
			loopback.once("connect", () => {
				loopback.removeListener("error", onError);
				resolve();
			});
		});
		// Register metadata before piping any decrypted byte, keyed by
		// the loopback client's localPort == the h2 core socket's
		// remotePort, so #handleHttp can find it for the first stream.
		const key = loopback.localPort;
		let entry = this.h2Meta.get(key);
		if (!entry || entry.meta) {
			entry = { meta: null, serverSocket: null };
			this.h2Meta.set(key, entry);
		}
		entry.meta = meta;
		loopback.on("close", () => {
			if (this.h2Meta.get(key) === entry) this.h2Meta.delete(key);
		});
		if (tlsSocket.destroyed) {
			loopback.destroy();
			return;
		}
		tlsSocket.pipe(loopback);
		loopback.pipe(tlsSocket);
	}

	async #upgrade(req, socket, head) {
		// WebSocket etc.: blind tunnel to upstream.
		const host = (req.headers.host ?? "").split(":")[0];
		try {
			const upstream = await this.upstream.connectRaw(host, 443);
			const lines = [`${req.method} ${req.url} HTTP/1.1`];
			for (const [k, v] of Object.entries(req.headers)) lines.push(`${k}: ${v}`);
			upstream.write(lines.join("\r\n") + "\r\n\r\n");
			if (head?.length) upstream.write(head);
			socket.pipe(upstream);
			upstream.pipe(socket);
		} catch {
			socket.destroy();
		}
	}

	// ---------- HTTP core ----------

	async #handleHttp(req, res) {
		const started = Date.now();
		const socket = /** @type {LegyTlsSocket} */ (req.socket);
		const isH2 = req.httpVersion === "2.0";
		// Connection metadata: on the TLS socket for h1, in the side
		// map for h2 (req.socket is the loopback pipe connection there).
		// Any request/stream reaching here counts as "request arrived"
		// for the pinning-fallback check.
		const meta = isH2
			? this.h2Meta.get(socket.remotePort)?.meta
			: socket.__legyMeta ?? null;
		if (meta) meta.markSawRequest();
		else if (!isH2) socket.__legySawRequest = true;
		let host = meta?.host ?? (isH2 ? undefined : socket.__legyHost);
		let port = meta?.port ?? (isH2 ? 443 : socket.__legyPort ?? 443);
		let path = req.url;
		if (/^https?:\/\//.test(req.url)) {
			const u = new URL(req.url);
			host = u.hostname;
			port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
			path = u.pathname + u.search;
		} else if (!host) {
			// Host header, or :authority on h2 (which has no Host header).
			const authority = req.headers.host ?? req.headers[":authority"] ?? "";
			({ host, port } = parseHostPort(authority, 80));
			if (!host) host = "localhost";
		}
		// Strip pseudo-headers and hop-by-hop headers at the edge so
		// ctx / flow / upstream never see them.
		const reqHeaders = normalizeHeaders(req.headers);
		const ctx = {
			host, port, path, method: req.method,
			headers: reqHeaders, thriftMethod: undefined,
		};

		// Downstream cancel propagation: client disconnect / h2 stream
		// cancel destroys the upstream/mock request instead of leaking
		// it (mock waiters, long-poll upstream). Guards keep normal
		// completion from being mistaken for a cancel: req "close"
		// alone is not used (it fires after a fully-read request body
		// while the response is still pending).
		/** @type {import("node:http").ClientRequest | null} */
		let upstreamReq = null;
		/** /PUSH/ rewrite pair for this flow, when active (below).
		 * @type {ReturnType<typeof createPushRewritePair> | null} */
		let pushRewrite = null;
		let downstreamGone = false;
		let finished = false;
		const cancelUpstream = () => {
			if (finished || downstreamGone) return;
			downstreamGone = true;
			pushRewrite?.requestTransform.destroy();
			pushRewrite?.responseTransform.destroy();
			upstreamReq?.destroy(new Error("downstream cancelled"));
		};
		res.on("close", () => {
			if (!res.writableEnded) cancelUpstream();
		});
		res.on("error", cancelUpstream);
		req.on("aborted", cancelUpstream);
		req.on("error", cancelUpstream);
		if (req.stream) {
			// h2 stream cancel (RST_STREAM) surfaces here even when the
			// compat req/res have not emitted yet.
			req.stream.on("aborted", cancelUpstream);
			req.stream.on("close", () => {
				if (!res.writableEnded && req.stream.rstCode) cancelUpstream();
			});
		}

		// Decide whether we must buffer the request body: thriftMethod
		// matching, rewrite ops, hooks, or mock dispatch of small bodies.
		// Streaming paths (push/long-poll) are never fully buffered, on
		// either the request side (here) or the response side
		// (#forwardResponse), even when rewrite/hook rules match them.
		const streaming = STREAMING_PATHS.some((re) => re.test(path));
		let rule = this.rules.decide(ctx);
		const declaredLength = Number(req.headers["content-length"] ?? NaN);
		const tooLargeToBuffer = !Number.isNaN(declaredLength) && declaredLength > REWRITE_LIMIT;
		// Thrift capture needs both bodies decoded. /enc inner bodies
		// are undecryptable and streaming paths are excluded (PUSH sync
		// responses are captured frame-wise instead, below). Only
		// thrift-looking requests are buffered for capture, so OBS
		// uploads and other large non-RPC bodies keep streaming; a
		// capture-eligible body is buffered regardless of the rewrite
		// size limit (no capture size cap, by design).
		const pathname = path.split("?")[0];
		const captureEligible = Boolean(this.thriftCapture) && !streaming
			&& pathname !== "/enc"
			&& ((req.headers["content-type"] ?? "").includes("thrift")
				|| pathname in SERVICE_FOR_PATH || pathname === "/RE4");
		const needsBody =
			captureEligible ||
			(!tooLargeToBuffer &&
				(this.rules.needsThriftMethod() ||
					rule.action === "rewrite" ||
					Boolean(this.hook?.onRequest)));
		/** @type {Buffer | null} */
		let requestBody = null;
		if (needsBody && !streaming) {
			requestBody = await readBodyLimited(req, REWRITE_LIMIT);
			if (requestBody === null) {
				// Too large to buffer: fall back to passthrough streaming
				// is impossible (body partially read), so this only happens
				// when readBodyLimited buffered everything anyway.
				requestBody = Buffer.alloc(0);
			}
			const tree = tryDecodeThrift(requestBody);
			if (tree) {
				ctx.thriftMethod = tree.name;
				ctx.thriftTree = tree;
				rule = this.rules.decide(ctx);
			}
		} else if (!streaming && !tooLargeToBuffer && (req.headers["content-type"] ?? "").includes("thrift")) {
			// Peek at thrift method for logging / mock dispatch without
			// forcing a full buffer for large bodies.
			requestBody = await readBodyLimited(req, REWRITE_LIMIT);
			const tree = requestBody ? tryDecodeThrift(requestBody) : null;
			if (tree) {
				ctx.thriftMethod = tree.name;
				ctx.thriftTree = tree;
				rule = this.rules.decide(ctx);
			}
		}

		const action = rule.action;
		const flow = {
			host, port, path, method: req.method, action,
			httpVersion: req.httpVersion,
			thriftMethod: ctx.thriftMethod,
			requestHeaders: reqHeaders,
			requestBody: requestBody?.toString("base64"),
		};

		if (action === "block") {
			const status = rule.blockStatus ?? 403;
			finished = true;
			res.writeHead(status, { "content-type": "text/plain" });
			res.end("blocked by legy-mock-proxy rule\n");
			this.flowLog.record({ ...flow, status, durationMs: Date.now() - started });
			return;
		}
		if (action === "delay" && rule.delayMs) {
			await sleep(rule.delayMs);
		}

		const target =
			action === "mock" || (action !== "passthrough" && rule.target === "mock")
				? "mock"
				: "upstream";
		flow.target = target;
		if (streaming && this.options.log) {
			// Streaming flows can run for minutes; log at start as well
			// as the usual completion line.
			console.log(`[legy-proxy] ${req.method} ${host}${path} -> ${action}/${target} (streaming)`);
		}

		// Request rewrite / hook.
		let outHeaders = { ...reqHeaders };
		let outBody = requestBody;
		const changed = [];
		if (action === "rewrite" && outBody) {
			const r = applyRewriteOps(rule.rewrite?.request, {
				headers: outHeaders, body: outBody,
				thriftTree: ctx.thriftTree, codec: thriftCodec,
			});
			outHeaders = r.headers;
			outBody = r.body;
			changed.push(...r.changed);
		}
		if (this.hook?.onRequest && outBody) {
			const hookCtx = { ...ctx, headers: outHeaders, body: outBody, rule };
			await this.hook.onRequest(hookCtx);
			outHeaders = hookCtx.headers;
			outBody = hookCtx.body;
			changed.push("hook:onRequest");
		}
		// Re-normalize after rewrite/hook: they may have (re)introduced
		// hop-by-hop or pseudo-headers, in any casing.
		outHeaders = normalizeHeaders(outHeaders);
		if (outBody) {
			outHeaders["content-length"] = String(outBody.length);
		}

		// /PUSH/ frame rewriting: only for upstream-bound flows
		// (passthrough/rewrite; mock-bound PUSH is not rewritten) and
		// only when the hook opts in or thrift capture is on (capture
		// alone observes sync responses without rewriting). The pair
		// is transport independent: downstream h1 and h2 both arrive
		// here as req/res streams, upstream is h1 either way.
		if (/^\/PUSH\//.test(path) && target === "upstream"
			&& (hasPushHook(this.hook) || this.thriftCapture)) {
			pushRewrite = createPushRewritePair({
				hook: this.hook ?? {},
				host,
				path,
				log: this.options.log ?? false,
				flowLog: this.flowLog,
				changed,
				captureSync: this.thriftCapture
					? (capture) => this.thriftCapture.writeSync(capture)
					: undefined,
			});
		}

		/** @type {{ status?: number, error?: string, [k: string]: any }} */
		let responseInfo;
		try {
			// Validate before dispatch: an invalid header written by a
			// rewrite/hook must become a 502, not a thrown writeHead /
			// http.request that takes the process down. (On h2 an
			// invalid value does not even throw — it resets the stream
			// after headersSent, so pre-validation is the only guard.)
			const mockHeaders = { ...outHeaders, host: `${host}:${port}` };
			validateHeaders(target === "mock" ? mockHeaders : outHeaders);
			if (target !== "mock") {
				// Upstream.request injects this Host header itself.
				validateHeaders({ host: port === 443 ? host : `${host}:${port}` });
			}
			upstreamReq =
				target === "mock"
					? http.request({
							host: "127.0.0.1", port: this.mockPort,
							method: req.method, path,
							headers: mockHeaders,
						})
					: await this.upstream.request({
							host, port, method: req.method, path, headers: outHeaders,
						});
			responseInfo = await new Promise((resolve, reject) => {
				upstreamReq.on("response", (upstreamRes) => {
					this.#forwardResponse(req, res, upstreamRes, rule, ctx, flow, changed, streaming, pushRewrite, captureEligible && Boolean(ctx.thriftTree))
						.then(resolve, reject);
				});
				upstreamReq.on("error", (err) => {
					req.unpipe(upstreamReq);
					if (pushRewrite) {
						req.unpipe(pushRewrite.requestTransform);
						pushRewrite.requestTransform.unpipe(upstreamReq);
					}
					reject(err);
				});
				if (downstreamGone) {
					// Cancelled while resolving / creating the request.
					upstreamReq.destroy(new Error("downstream cancelled"));
				} else if (outBody) {
					upstreamReq.end(outBody);
				} else if (pushRewrite) {
					// Full-duplex stream: send request headers now,
					// not with the first frame, so the upstream can
					// answer (and the client can wait for its headers
					// before sending frames) without deadlock.
					upstreamReq.flushHeaders?.();
					req.pipe(pushRewrite.requestTransform).pipe(upstreamReq);
				} else {
					if (streaming) upstreamReq.flushHeaders?.();
					req.pipe(upstreamReq);
				}
			});
		} catch (err) {
			upstreamReq?.destroy();
			if (!res.headersSent && !res.destroyed && !res.writableEnded) {
				try {
					res.writeHead(502, { "content-type": "text/plain" });
					res.end(`legy-mock-proxy upstream error: ${err.message}\n`);
				} catch {
					res.destroy();
				}
			} else if (!res.destroyed && !res.writableEnded) {
				// Headers already sent (streaming): abort the response so
				// the client sees a truncation instead of hanging.
				res.destroy();
			}
			responseInfo = {
				status: 502,
				error: err.message,
				...(pushRewrite ? { pushStats: { ...pushRewrite.stats } } : {}),
			};
		}
		finished = true;

		// Per-RPC thrift JSON capture (final post-rewrite bodies).
		// captureBody is an internal hand-off from #forwardResponse;
		// it must not leak into the flow log / NDJSON capture.
		const captureBody = responseInfo.captureBody;
		delete responseInfo.captureBody;
		if (captureEligible && ctx.thriftTree && outBody) {
			this.thriftCapture.writeRpc({
				host,
				path,
				requestBody: outBody,
				responseBody: captureBody,
				status: responseInfo.status,
				durationMs: Date.now() - started,
				error: responseInfo.error,
			});
		}

		this.flowLog.record({
			...flow,
			...responseInfo,
			changed: changed.length ? changed : undefined,
			durationMs: Date.now() - started,
		});
		if (this.options.log) {
			console.log(
				`[legy-proxy] ${req.method} ${host}${path} -> ${action}/${target} ${responseInfo.status ?? ""}` +
					(ctx.thriftMethod ? ` thrift=${ctx.thriftMethod}` : ""),
			);
		}
	}

	async #forwardResponse(req, res, upstreamRes, rule, ctx, flow, changed, streaming = false, pushRewrite = null, captureResponse = false) {
		const needsRewrite =
			(rule.action === "rewrite" && rule.rewrite?.response?.length) ||
			Boolean(this.hook?.onResponse);
		const contentLength = Number(upstreamRes.headers["content-length"] ?? NaN);
		// Streaming paths are never fully buffered, even when a response
		// rewrite / onResponse hook matches: they stream through as-is
		// (rewrite/hook silently do not apply, as on the request side).
		const bufferable =
			needsRewrite && !streaming &&
			(Number.isNaN(contentLength) || contentLength <= REWRITE_LIMIT);

		if (!bufferable) {
			// Streaming passthrough (push, long-poll, OBS large bodies).
			// Strip hop-by-hop headers; Node re-frames the body itself.
			// Passing upstream transfer-encoding through writeHead makes
			// keep-alive clients hang waiting for the final chunk, and
			// connection-specific headers throw on the h2 side.
			const streamHeaders = normalizeHeaders(upstreamRes.headers);
			writeHeadChecked(res, upstreamRes.statusCode, streamHeaders, upstreamRes);
			// Streaming clients (PUSH) may wait for response headers
			// before sending their first frame; do not hold the
			// headers until the first upstream body chunk.
			res.flushHeaders?.();
			let bytes = 0;
			if (pushRewrite) {
				// Count bytes as emitted to the client (post-rewrite).
				pushRewrite.responseTransform.on("data", (c) => (bytes += c.length));
				await pipeThrough(upstreamRes, pushRewrite.responseTransform, res);
				return {
					status: upstreamRes.statusCode,
					responseHeaders: streamHeaders,
					responseBytes: bytes,
					pushStats: { ...pushRewrite.stats },
				};
			}
			// Thrift capture tees the body while it streams through
			// (delivery timing unchanged; the whole body is held in
			// memory for the JSON file, with no size cap by design).
			/** @type {Buffer[] | null} */
			const captureChunks = captureResponse ? [] : null;
			upstreamRes.on("data", (c) => {
				bytes += c.length;
				captureChunks?.push(c);
			});
			await pipe(upstreamRes, res);
			return {
				status: upstreamRes.statusCode,
				responseHeaders: streamHeaders,
				responseBytes: bytes,
				...(captureChunks ? { captureBody: Buffer.concat(captureChunks) } : {}),
			};
		}

		const chunks = [];
		let total = 0;
		for await (const chunk of upstreamRes) {
			total += chunk.length;
			if (total > REWRITE_LIMIT) {
				// Oversize: we already consumed part; finish streaming the
				// buffered prefix + rest without rewrite.
				const overHeaders = normalizeHeaders(upstreamRes.headers);
				writeHeadChecked(res, upstreamRes.statusCode, overHeaders, upstreamRes);
				for (const c of chunks) res.write(c);
				res.write(chunk);
				/** @type {Buffer[] | null} */
				const captureChunks = captureResponse ? [...chunks, chunk] : null;
				if (captureChunks) {
					upstreamRes.on("data", (c) => captureChunks.push(c));
				}
				await pipe(upstreamRes, res);
				return {
					status: upstreamRes.statusCode,
					responseHeaders: overHeaders,
					responseBytes: total,
					note: "response rewrite skipped: over size limit",
					...(captureChunks ? { captureBody: Buffer.concat(captureChunks) } : {}),
				};
			}
			chunks.push(chunk);
		}
		/** @type {Buffer} */
		let body = Buffer.concat(chunks);
		let headers = normalizeHeaders(upstreamRes.headers);
		let status = upstreamRes.statusCode;
		const tree = tryDecodeThrift(body);
		if (rule.action === "rewrite" && rule.rewrite?.response) {
			const r = applyRewriteOps(rule.rewrite.response, {
				headers, status, body, thriftTree: tree, codec: thriftCodec,
			});
			headers = r.headers;
			status = r.status;
			body = r.body;
			changed.push(...r.changed);
		}
		if (this.hook?.onResponse) {
			const hookCtx = { ...ctx, headers, status, body, rule, thriftTree: tree };
			await this.hook.onResponse(hookCtx);
			headers = hookCtx.headers;
			status = hookCtx.status;
			body = hookCtx.body;
			changed.push("hook:onResponse");
		}
		// Re-normalize after rewrite/hook (any casing, hop-by-hop and
		// pseudo-headers stripped, set-cookie array preserved), then
		// validate: an invalid header/status becomes a 502 via the
		// caller's catch instead of throwing out of writeHead.
		headers = normalizeHeaders(headers);
		headers["content-length"] = String(body.length);
		writeHeadChecked(res, status, headers, upstreamRes);
		res.end(body);
		return {
			status,
			responseHeaders: headers,
			responseBytes: body.length,
			responseBody: body.toString("base64"),
			...(captureResponse ? { captureBody: body } : {}),
		};
	}

	#fail(req, res, err) {
		if (this.options.log) console.error("[legy-proxy]", err);
		try {
			if (!res.headersSent && !res.destroyed && !res.writableEnded) {
				res.writeHead(502, { "content-type": "text/plain" });
				res.end("legy-mock-proxy proxy error\n");
			} else if (!res.destroyed && !res.writableEnded) {
				res.destroy();
			}
		} catch {
			try { res.destroy(); } catch { /* already gone */ }
		}
	}

	// ---------- admin (loopback only) ----------

	async #admin(req, res) {
		const remote = req.socket.remoteAddress ?? "";
		const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
		const sendJson = (status, obj) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(obj));
		};
		if (!loopback) return sendJson(403, { ok: false, error: "admin is loopback only" });
		if (this.options.adminToken && req.headers["x-admin-token"] !== this.options.adminToken) {
			return sendJson(401, { ok: false, error: "admin token required" });
		}
		const url = new URL(req.url, "http://mock.invalid");
		const path = url.pathname;
		if (req.method === "GET" && path === "/__proxy__/health") {
			return sendJson(200, {
				ok: true,
				connectPort: this.connectPort,
				tlsPort: this.tlsPort,
				mockPort: this.mockPort,
				rules: this.rules.getConfig(),
				tunnelHosts: [...this.tunnelHosts.keys()],
			});
		}
		if (req.method === "GET" && path === "/__proxy__/rules") {
			return sendJson(200, this.rules.getConfig());
		}
		if (req.method === "GET" && path === "/__proxy__/flows") {
			return sendJson(200, { flows: this.flowLog.list(Number(url.searchParams.get("limit") ?? 100)) });
		}
		if (req.method === "POST" && (path === "/__proxy__/rules" || path === "/__proxy__/preset")) {
			const body = await readBodyLimited(req, 1024 * 1024);
			try {
				const input = JSON.parse(body.toString() || "{}");
				this.rules.setConfig(path.endsWith("preset") ? input.preset : input);
				return sendJson(200, { ok: true, rules: this.rules.getConfig() });
			} catch (err) {
				return sendJson(400, { ok: false, error: String(err.message ?? err) });
			}
		}
		if (req.method === "POST" && path === "/__proxy__/replay") {
			const body = await readBodyLimited(req, 1024 * 1024);
			const input = JSON.parse(body.toString() || "{}");
			const results = await this.#replay(input.target ?? "mock", input.limit ?? 20);
			return sendJson(200, { ok: true, results });
		}
		return sendJson(404, { ok: false, error: "unknown admin endpoint" });
	}

	async #replay(target, limit) {
		const results = [];
		for (const flow of this.flowLog.list(limit)) {
			if (!flow.method || flow.method === "CONNECT" || flow.method === "TLS") continue;
			try {
				// Normalize so replaying an h2-captured flow (or an older
				// capture with hop-by-hop headers) stays valid h1.
				const headers = normalizeHeaders(flow.requestHeaders ?? {});
				delete headers["content-length"];
				headers.host ??= `${flow.host}:${flow.port ?? 443}`;
				const body = flow.requestBody ? Buffer.from(flow.requestBody, "base64") : undefined;
				let status;
				if (target === "mock") {
					status = await new Promise((resolve, reject) => {
						const r = http.request(
							{ host: "127.0.0.1", port: this.mockPort, method: flow.method, path: flow.path, headers },
							(resp) => {
								resp.resume();
								resp.on("end", () => resolve(resp.statusCode));
							},
						);
						r.on("error", reject);
						r.end(body);
					});
				} else {
					const r = await this.upstream.request({
						host: flow.host, port: flow.port ?? 443,
						method: flow.method, path: flow.path, headers,
					});
					status = await new Promise((resolve, reject) => {
						r.on("response", (resp) => {
							resp.resume();
							resp.on("end", () => resolve(resp.statusCode));
						});
						r.on("error", reject);
						r.end(body);
					});
				}
				results.push({ id: flow.id, host: flow.host, path: flow.path, status });
			} catch (err) {
				results.push({ id: flow.id, host: flow.host, path: flow.path, error: err.message });
			}
		}
		return results;
	}
}

function listenOn(server, port, host) {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, resolve);
	});
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function pipe(from, to) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			from.removeListener("end", onEnd);
			from.removeListener("close", onFromClose);
			from.removeListener("error", onError);
			to.removeListener("close", onToClose);
			to.removeListener("error", onError);
		};
		const done = (fn, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (fn === reject) from.unpipe(to);
			fn(value);
		};
		const onEnd = () => done(resolve);
		const onFromClose = () => {
			// Destroyed upstream (e.g. downstream cancel) may close
			// without "end" or "error"; don't hang the flow forever.
			if (from.complete === false) done(reject, new Error("upstream response closed prematurely"));
			else done(resolve);
		};
		const onToClose = () => {
			if (!to.writableEnded) {
				from.destroy?.();
				done(reject, new Error("downstream closed"));
			}
		};
		const onError = (err) => done(reject, err);
		// Register after pipe() so pipe's own "end" handler (which ends
		// `to`) runs before onEnd cleans up.
		from.pipe(to);
		from.on("end", onEnd);
		from.on("close", onFromClose);
		from.on("error", onError);
		to.on("close", onToClose);
		to.on("error", onError);
	});
}

/** pipe() through a Transform (the /PUSH/ response rewriter), with
 * the same end/close/error semantics. */
function pipeThrough(from, transform, to) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			transform.removeListener("end", onEnd);
			from.removeListener("close", onFromClose);
			from.removeListener("error", onError);
			transform.removeListener("error", onError);
			to.removeListener("close", onToClose);
			to.removeListener("error", onError);
		};
		const done = (fn, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (fn === reject) {
				from.unpipe(transform);
				transform.unpipe(to);
			}
			fn(value);
		};
		const onEnd = () => done(resolve);
		const onFromClose = () => {
			// A complete upstream close is normal EOF; the transform
			// end (above) settles. Only a premature close rejects.
			if (from.complete === false) done(reject, new Error("upstream response closed prematurely"));
		};
		const onToClose = () => {
			if (!to.writableEnded) {
				from.destroy?.();
				transform.destroy();
				done(reject, new Error("downstream closed"));
			}
		};
		const onError = (err) => done(reject, err);
		from.pipe(transform).pipe(to);
		// Resolve on the transform's readable end, not the upstream
		// end: an async hook may still be processing the last frame
		// (and updating pushStats) after upstream EOF.
		transform.on("end", onEnd);
		from.on("close", onFromClose);
		from.on("error", onError);
		transform.on("error", onError);
		to.on("close", onToClose);
		to.on("error", onError);
	});
}

/** Copy headers for crossing the h1<->h2 edge: lowercased names,
 * pseudo-headers and hop-by-hop headers (including Connection-nominated
 * ones) removed, undefined/null values dropped, arrays (set-cookie)
 * preserved.
 * @param {Record<string, any>} headers @returns {Record<string, any>} */
function normalizeHeaders(headers) {
	const nominated = new Set();
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (name.toLowerCase() !== "connection") continue;
		for (const v of Array.isArray(value) ? value : [value]) {
			for (const token of String(v ?? "").split(",")) {
				nominated.add(token.trim().toLowerCase());
			}
		}
	}
	/** @type {Record<string, any>} */
	const out = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		const key = name.toLowerCase();
		if (key.startsWith(":") || HOP_BY_HOP_HEADERS.has(key) || nominated.has(key)) continue;
		if (value === undefined || value === null) continue;
		if (Array.isArray(value)) {
			const arr = value.filter((v) => v !== undefined && v !== null);
			if (arr.length) out[key] = arr;
		} else {
			out[key] = value;
		}
	}
	return out;
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Throw on headers Node would reject (or, on h2, silently reset the
 * stream for) so callers can answer 502 instead of crashing / hanging.
 * @param {Record<string, any>} headers */
function validateHeaders(headers) {
	for (const [name, value] of Object.entries(headers)) {
		if (!HEADER_NAME_RE.test(name)) {
			throw new Error(`invalid header name: ${JSON.stringify(name)}`);
		}
		for (const v of Array.isArray(value) ? value : [value]) {
			if (typeof v !== "string" && typeof v !== "number") {
				throw new Error(`invalid header value for ${name}`);
			}
			if (/[\r\n\0]/.test(String(v))) {
				throw new Error(`invalid header value for ${name}`);
			}
		}
		if (name === "content-length") {
			const v = Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
			if (v === null || !/^\d+$/.test(String(v).trim())) {
				throw new Error("invalid content-length header");
			}
		}
	}
}

/** writeHead with pre-validation; on failure destroys the upstream
 * response (if given) and rethrows for the caller's 502 handling. */
function writeHeadChecked(res, status, headers, upstreamRes = null) {
	try {
		if (!Number.isInteger(status) || status < 100 || status > 999) {
			throw new Error(`invalid status code: ${JSON.stringify(status)}`);
		}
		validateHeaders(headers);
		res.writeHead(status, headers);
	} catch (err) {
		upstreamRes?.destroy();
		throw err;
	}
}

/** Parse a Host / :authority value into host + port (IPv6 brackets ok).
 * @param {string} authority @param {number} defaultPort
 * @returns {{ host: string, port: number }} */
function parseHostPort(authority, defaultPort) {
	const s = String(authority ?? "").trim();
	const validPort = (n) => (Number.isInteger(n) && n >= 1 && n <= 65535 ? n : defaultPort);
	if (s.startsWith("[")) {
		const end = s.indexOf("]");
		if (end !== -1) {
			const rest = s.slice(end + 1);
			return {
				host: s.slice(1, end),
				port: validPort(rest.startsWith(":") ? Number(rest.slice(1)) : defaultPort),
			};
		}
	}
	const idx = s.lastIndexOf(":");
	if (idx > 0 && /^\d+$/.test(s.slice(idx + 1))) {
		return { host: s.slice(0, idx), port: validPort(Number(s.slice(idx + 1))) };
	}
	if (idx > 0 && idx === s.length - 1) return { host: s.slice(0, idx), port: defaultPort };
	return { host: s, port: defaultPort };
}

async function readBodyLimited(req, limit) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		chunks.push(chunk);
		if (total > limit) {
			// Keep reading to completion; caller treats as buffered anyway.
			// (Rewrite limit enforcement happens on response side; request
			// bodies in LINE RPC are small. OBS uploads take the streaming
			// path because they match no rewrite/thrift rule by default.)
		}
	}
	return Buffer.concat(chunks);
}

function tryDecodeThrift(body) {
	if (!body?.length) return null;
	try {
		return thriftCodec.decodeThriftTree(body);
	} catch {
		return null;
	}
}

/** Parse SNI from a TLS ClientHello. Returns host, null (no SNI), or undefined (need more data).
 * @param {Buffer} buffer @returns {string | null | undefined} */
export function parseSni(buffer) {
	try {
		if (buffer.length < 5) return undefined;
		if (buffer[0] !== 0x16) return null;
		const recordLen = buffer.readUInt16BE(3);
		if (buffer.length < 5 + recordLen) return undefined;
		let off = 5;
		if (buffer[off] !== 0x01) return null; // ClientHello
		off += 4; // handshake type + length
		off += 2 + 32; // version + random
		const sessionIdLen = buffer[off];
		off += 1 + sessionIdLen;
		const cipherLen = buffer.readUInt16BE(off);
		off += 2 + cipherLen;
		const compressionLen = buffer[off];
		off += 1 + compressionLen;
		if (off + 2 > buffer.length) return null;
		const extensionsLen = buffer.readUInt16BE(off);
		off += 2;
		const end = Math.min(off + extensionsLen, buffer.length);
		while (off + 4 <= end) {
			const type = buffer.readUInt16BE(off);
			const len = buffer.readUInt16BE(off + 2);
			off += 4;
			if (type === 0) {
				// server_name list
				let p = off + 2;
				while (p + 3 <= off + len) {
					const nameType = buffer[p];
					const nameLen = buffer.readUInt16BE(p + 1);
					p += 3;
					if (nameType === 0) return buffer.subarray(p, p + nameLen).toString("ascii");
					p += nameLen;
				}
				return null;
			}
			off += len;
		}
		return null;
	} catch {
		return null;
	}
}

export { maskHeaders };


/** Duplex wrapping a socket, replaying peeked bytes before live data. */
class ReplayDuplex extends Duplex {
	constructor(socket, initial) {
		super();
		this.socket = socket;
		this.initial = initial;
		socket.on("data", (chunk) => this.push(chunk));
		socket.on("end", () => this.push(null));
		socket.on("error", (err) => this.destroy(err));
	}
	_read() {
		if (this.initial) {
			const buf = this.initial;
			this.initial = null;
			this.push(buf);
		}
		this.socket.resume();
	}
	_write(chunk, _enc, cb) {
		this.socket.write(chunk, cb);
	}
	_final(cb) {
		this.socket.end(cb);
	}
	_destroy(err, cb) {
		this.socket.destroy();
		cb(err);
	}
}
