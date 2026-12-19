// MITM proxy core: CONNECT ingress, TLS-direct ingress (hosts override /
// transparent), HTTP/1.1 handling with streaming, rule dispatch to mock
// backend / upstream / tunnel. See DESIGN.md.

import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { CertificateAuthority } from "./ca.mjs";
import { RuleEngine, applyRewriteOps } from "./rules.mjs";
import { Upstream } from "./upstream.mjs";
import { FlowLog, maskHeaders } from "./flowlog.mjs";
import * as thriftCodec from "./codec-thrift.mjs";

const REWRITE_LIMIT = 8 * 1024 * 1024;
const STREAMING_PATHS = [/^\/P4/, /^\/P5/, /^\/NP4/, /^\/NP5/, /^\/SYNC4/, /^\/SYNC3/, /^\/PUSH\//];

/** @typedef {object} ProxyOptions
 * @property {number} [mockPort] mock backend plain HTTP port
 * @property {CertificateAuthority} [ca]
 * @property {string} [caDataDir]
 * @property {string | import("./rules.mjs").RuleConfig} [rules] preset name | config
 * @property {{ onRequest?: (ctx: any) => any, onResponse?: (ctx: any) => any }} [hook]
 * @property {Record<string, import("./upstream.mjs").UpstreamTarget>} [upstreamMap]
 * @property {string} [dohUrl]
 * @property {boolean} [upstreamInsecure]
 * @property {string} [adminToken]
 * @property {string} [capturePath]
 * @property {boolean} [captureBodies]
 * @property {boolean} [unmaskTokens]
 * @property {string[]} [clientAllowlist] remote IPs; empty = allow all
 * @property {boolean} [log]
 */

/** TLS socket carrying the SNI host/port seen at ingress (mock-internal).
 * @typedef {import("node:tls").TLSSocket & {
 *   __legyHost?: string, __legyPort?: number, __legySawRequest?: boolean,
 * }} LegyTlsSocket */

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
	/** @type {Map<string, number>} host -> expiry (pinning fallback) */
	tunnelHosts;
	/** @type {(import("node:http").Server | import("node:net").Server)[]} */
	servers;
	/** @type {Set<import("node:net").Socket>} */
	sockets;
	/** @type {import("node:http").Server} */
	httpCore;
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
	}

	/** @param {{ connectPort?: number, tlsPort?: number, host?: string }} [options]
	 * @returns {Promise<LegyProxy>} */
	async listen({ connectPort = 8918, tlsPort = 8943, host = "0.0.0.0" } = {}) {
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
			ALPNProtocols: ["http/1.1"],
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
		let fallbackMarked = false;
		const markFallback = (reason) => {
			if (fallbackMarked || tlsSocket.__legySawRequest) return;
			fallbackMarked = true;
			this.tunnelHosts.set(host, Date.now() + 10 * 60_000);
			this.flowLog.record({
				host, method: "TLS", action: "tunnel-fallback", note: reason,
			});
		};
		tlsSocket.on("error", (err) => {
			// In TLS 1.3 the server side "establishes" before the client
			// rejects the certificate, so the signal is: error/close
			// before any HTTP request arrived on this connection.
			markFallback(`TLS error before request: ${err.code ?? err.message}`);
			tlsSocket.destroy();
		});
		tlsSocket.on("close", () => {
			if (Date.now() - connectedAt < 5000) {
				markFallback("TLS closed before request (pinning?)");
			}
		});
		socket.resume();
		this.httpCore.emit("connection", tlsSocket);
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
		socket.__legySawRequest = true;
		let host = socket.__legyHost;
		let port = socket.__legyPort ?? 443;
		let path = req.url;
		if (/^https?:\/\//.test(req.url)) {
			const u = new URL(req.url);
			host = u.hostname;
			port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
			path = u.pathname + u.search;
		} else if (!host) {
			const hostHeader = req.headers.host ?? "";
			host = hostHeader.split(":")[0] || "localhost";
			port = Number(hostHeader.split(":")[1] ?? 80);
		}
		const ctx = {
			host, port, path, method: req.method,
			headers: req.headers, thriftMethod: undefined,
		};

		// Decide whether we must buffer the request body: thriftMethod
		// matching, rewrite ops, hooks, or mock dispatch of small bodies.
		// Streaming paths (push/long-poll) are never fully buffered unless
		// a rewrite rule explicitly targets them.
		const streaming = STREAMING_PATHS.some((re) => re.test(path));
		let rule = this.rules.decide(ctx);
		const declaredLength = Number(req.headers["content-length"] ?? NaN);
		const tooLargeToBuffer = !Number.isNaN(declaredLength) && declaredLength > REWRITE_LIMIT;
		const needsBody =
			!tooLargeToBuffer &&
			(this.rules.needsThriftMethod() ||
				rule.action === "rewrite" ||
				Boolean(this.hook?.onRequest));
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
			thriftMethod: ctx.thriftMethod,
			requestHeaders: req.headers,
			requestBody: requestBody?.toString("base64"),
		};

		if (action === "block") {
			const status = rule.blockStatus ?? 403;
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

		// Request rewrite / hook.
		let outHeaders = { ...req.headers };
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
		if (outBody) {
			outHeaders["content-length"] = String(outBody.length);
			delete outHeaders["transfer-encoding"];
		}
		delete outHeaders["proxy-connection"];
		delete outHeaders["connection"];
		delete outHeaders["keep-alive"];

		const upstreamReq =
			target === "mock"
				? http.request({
						host: "127.0.0.1", port: this.mockPort,
						method: req.method, path,
						headers: { ...outHeaders, host: `${host}:${port}` },
					})
				: await this.upstream.request({
						host, port, method: req.method, path, headers: outHeaders,
					});

		const responseInfo = await new Promise((resolve, reject) => {
			upstreamReq.on("response", (upstreamRes) => {
				this.#forwardResponse(req, res, upstreamRes, rule, ctx, flow, changed)
					.then(resolve, reject);
			});
			upstreamReq.on("error", reject);
			if (outBody) {
				upstreamReq.end(outBody);
			} else {
				req.pipe(upstreamReq);
			}
		}).catch((err) => {
			if (!res.headersSent) {
				res.writeHead(502, { "content-type": "text/plain" });
			}
			res.end(`legy-mock-proxy upstream error: ${err.message}\n`);
			return { status: 502, error: err.message };
		});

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

	async #forwardResponse(req, res, upstreamRes, rule, ctx, flow, changed) {
		const needsRewrite =
			(rule.action === "rewrite" && rule.rewrite?.response?.length) ||
			Boolean(this.hook?.onResponse);
		const contentLength = Number(upstreamRes.headers["content-length"] ?? NaN);
		const bufferable =
			needsRewrite && (Number.isNaN(contentLength) || contentLength <= REWRITE_LIMIT);

		if (!bufferable) {
			// Streaming passthrough (push, long-poll, OBS large bodies).
			// Strip hop-by-hop headers; Node re-frames the body itself.
			// Passing upstream transfer-encoding through writeHead makes
			// keep-alive clients hang waiting for the final chunk.
			const streamHeaders = { ...upstreamRes.headers };
			delete streamHeaders["transfer-encoding"];
			delete streamHeaders["connection"];
			delete streamHeaders["keep-alive"];
			res.writeHead(upstreamRes.statusCode, streamHeaders);
			let bytes = 0;
			upstreamRes.on("data", (c) => (bytes += c.length));
			await pipe(upstreamRes, res);
			return {
				status: upstreamRes.statusCode,
				responseHeaders: upstreamRes.headers,
				responseBytes: bytes,
			};
		}

		const chunks = [];
		let total = 0;
		for await (const chunk of upstreamRes) {
			total += chunk.length;
			if (total > REWRITE_LIMIT) {
				// Oversize: we already consumed part; finish streaming the
				// buffered prefix + rest without rewrite.
				res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
				for (const c of chunks) res.write(c);
				res.write(chunk);
				await pipe(upstreamRes, res);
				return {
					status: upstreamRes.statusCode,
					responseHeaders: upstreamRes.headers,
					responseBytes: total,
					note: "response rewrite skipped: over size limit",
				};
			}
			chunks.push(chunk);
		}
		/** @type {Buffer} */
		let body = Buffer.concat(chunks);
		let headers = { ...upstreamRes.headers };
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
		headers["content-length"] = String(body.length);
		delete headers["transfer-encoding"];
		res.writeHead(status, headers);
		res.end(body);
		return {
			status,
			responseHeaders: headers,
			responseBytes: body.length,
			responseBody: body.toString("base64"),
		};
	}

	#fail(req, res, err) {
		if (this.options.log) console.error("[legy-proxy]", err);
		if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
		res.end("legy-mock-proxy proxy error\n");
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
				const headers = { ...(flow.requestHeaders ?? {}) };
				delete headers["content-length"];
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
		from.pipe(to);
		from.on("end", resolve);
		from.on("error", reject);
		to.on("error", reject);
	});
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
