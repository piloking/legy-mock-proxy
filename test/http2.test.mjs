// HTTP/2 downstream termination tests (stage 1): self-contained, no real
// server/account. Setup mirrors test/proxy.test.mjs (upstream-role mock +
// mock backend + proxy, ephemeral ports, upstreamMap, local CA); the h2
// client goes through CONNECT, then hands the TLS socket (ALPN h2) to
// http2.connect via createConnection. Upstream/mock stay HTTP/1.1, so
// these tests also pin the h2 -> h1 translation (full-duplex /PUSH/
// relay, header normalization, cancel propagation, streaming without
// full buffering even when onResponse is set).
import assert from "node:assert/strict";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import test from "node:test";
import tls from "node:tls";
import { createLegyMock } from "../src/server.mjs";
import { LegyProxy } from "../src/proxy.mjs";
import { writeMessage, readMessage } from "../src/thrift.mjs";

const HOST = "legy-jp.line-apps.com";

// Sessions opened by connectH2, destroyed by setup's teardown before
// proxy.close() (after-hook order must not matter: a proxy close that
// waits for h2 sessions to drain would otherwise deadlock the test).
const activeH2Clients = new Set();

function withTimeout(promise, ms, label) {
	return Promise.race([
		promise,
		new Promise((_, reject) =>
			setTimeout(() => reject(new Error(`timeout: ${label}`)), ms),
		),
	]);
}

async function waitUntil(predicate, ms, label) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** CONNECT tunnel through the proxy; resolves with the raw socket. */
function connectTunnel(connectPort, host = HOST) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(connectPort, "127.0.0.1", () => {
			socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}:443\r\n\r\n`);
		});
		let buf = Buffer.alloc(0);
		const onData = (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			const idx = buf.indexOf("\r\n\r\n");
			if (idx === -1) return;
			socket.removeListener("data", onData);
			const statusLine = buf.subarray(0, idx).toString().split("\r\n")[0];
			if (!statusLine.includes(" 200")) {
				socket.destroy();
				return reject(new Error(`CONNECT: ${statusLine}`));
			}
			const rest = buf.subarray(idx + 4);
			if (rest.length) socket.unshift(rest);
			resolve(socket);
		};
		socket.on("data", onData);
		socket.on("error", reject);
	});
}

/** TLS over an established CONNECT socket with the given ALPN list. */
function tlsOver(socket, { host = HOST, ca, alpn }) {
	return new Promise((resolve, reject) => {
		const tlsSocket = tls.connect(
			{ socket, servername: host, ca, ALPNProtocols: alpn },
			() => resolve(tlsSocket),
		);
		tlsSocket.once("error", reject);
	});
}

/**
 * HTTP/2 client session through CONNECT MITM. Fails fast with a clear
 * message when the proxy does not negotiate h2 (stage 1 not merged),
 * instead of hanging on an h1 connection.
 */
async function connectH2(t, { connectPort, ca, host = HOST }) {
	const socket = await connectTunnel(connectPort, host);
	const tlsSocket = await tlsOver(socket, { host, ca, alpn: ["h2", "http/1.1"] });
	if (tlsSocket.alpnProtocol !== "h2") {
		const got = tlsSocket.alpnProtocol;
		tlsSocket.destroy();
		throw new Error(
			`expected downstream ALPN "h2", got ${JSON.stringify(got)} ` +
				"(HTTP/2 downstream termination not implemented?)",
		);
	}
	const session = http2.connect(`https://${host}`, {
		createConnection: () => tlsSocket,
	});
	session.on("error", () => {});
	const client = { session, tlsSocket };
	activeH2Clients.add(client);
	t.after(() => {
		activeH2Clients.delete(client);
		try {
			session.destroy();
		} catch {}
		tlsSocket.destroy();
	});
	return { session, alpnProtocol: tlsSocket.alpnProtocol };
}

/** Collect a client h2 stream's body with incremental waiting. */
function collectStream(stream) {
	const chunks = [];
	let notify = [];
	stream.on("data", (chunk) => {
		chunks.push(chunk);
		const pending = notify;
		notify = [];
		for (const fn of pending) fn();
	});
	const ended = new Promise((resolve, reject) => {
		stream.once("end", resolve);
		stream.once("error", reject);
		stream.once("aborted", () => reject(new Error("stream aborted")));
	});
	ended.catch(() => {});
	const text = () => Buffer.concat(chunks).toString();
	return {
		chunks,
		ended,
		text,
		async waitForText(substr, ms = 5000) {
			const deadline = Date.now() + ms;
			while (!text().includes(substr)) {
				if (Date.now() > deadline) {
					throw new Error(
						`timeout waiting for ${JSON.stringify(substr)}; got ${JSON.stringify(text())}`,
					);
				}
				await new Promise((r) => {
					notify.push(r);
					setTimeout(r, 25);
				});
			}
		},
	};
}

/** Open an h2 stream (request not ended yet; caller writes/ends). */
function openH2Stream(session, { path, method = "POST", headers = {} }) {
	const stream = session.request({ ":method": method, ":path": path, ...headers });
	stream.on("error", () => {});
	const responseHeaders = new Promise((resolve, reject) => {
		stream.once("response", resolve);
		stream.once("error", reject);
	});
	responseHeaders.catch(() => {});
	return { stream, responseHeaders, collected: collectStream(stream) };
}

/** One complete h2 request/response round trip. */
async function h2Request(session, { path, method = "GET", headers = {}, body }) {
	const { stream, responseHeaders, collected } = openH2Stream(session, {
		path,
		method,
		headers,
	});
	stream.end(body);
	const resHeaders = await withTimeout(responseHeaders, 10000, `h2 response headers ${path}`);
	await withTimeout(collected.ended, 10000, `h2 response body ${path}`);
	return {
		status: resHeaders[":status"],
		headers: resHeaders,
		body: Buffer.concat(collected.chunks),
	};
}

/** HTTP/1.1 request through CONNECT MITM (regression path). */
async function httpsViaH1({ connectPort, ca, host = HOST, path, method = "GET", headers = {}, body }) {
	const socket = await connectTunnel(connectPort, host);
	const tlsSocket = await tlsOver(socket, { host, ca, alpn: ["http/1.1"] });
	const alpnProtocol = tlsSocket.alpnProtocol;
	const raw = await new Promise((resolve, reject) => {
		const chunks = [];
		const timer = setTimeout(() => reject(new Error("httpsViaH1 timeout")), 10000);
		tlsSocket.on("data", (c) => chunks.push(c));
		tlsSocket.on("end", () => {
			clearTimeout(timer);
			resolve(Buffer.concat(chunks));
		});
		tlsSocket.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		const lines = [`${method} ${path} HTTP/1.1`, `host: ${host}`, "connection: close"];
		for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
		if (body) lines.push(`content-length: ${body.length}`);
		tlsSocket.write(lines.join("\r\n") + "\r\n\r\n");
		if (body) tlsSocket.write(body);
	});
	tlsSocket.destroy();
	return { ...parseHttpResponse(raw), alpnProtocol };
}

function parseHttpResponse(raw) {
	const idx = raw.indexOf("\r\n\r\n");
	const head = raw.subarray(0, idx).toString();
	const [statusLine, ...headerLines] = head.split("\r\n");
	const headers = {};
	for (const line of headerLines) {
		const i = line.indexOf(":");
		headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
	}
	let body = raw.subarray(idx + 4);
	if ((headers["transfer-encoding"] ?? "").includes("chunked")) body = dechunk(body);
	return { status: Number(statusLine.split(" ")[1]), headers, body };
}

function dechunk(buf) {
	const out = [];
	let off = 0;
	while (off < buf.length) {
		const lineEnd = buf.indexOf("\r\n", off);
		const size = parseInt(buf.subarray(off, lineEnd).toString(), 16);
		if (!size) break;
		out.push(buf.subarray(lineEnd + 2, lineEnd + 2 + size));
		off = lineEnd + 2 + size + 2;
	}
	return Buffer.concat(out);
}

/**
 * proxy.test.mjs setup, extended: `upstreamHandler` swaps the upstream
 * mock for a custom HTTP/1.1 server (full-duplex echo, header/cancel/
 * streaming control); `hook`/`log` pass through to LegyProxy.
 */
async function setup(t, rules, { upstreamHandler, hook, log } = {}) {
	let upstreamMock = null;
	let upstreamServer = null;
	let upstreamPort;
	if (upstreamHandler) {
		upstreamServer = http.createServer(upstreamHandler);
		upstreamServer.on("connection", (socket) => socket.on("error", () => {}));
		await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r));
		upstreamPort = upstreamServer.address().port;
	} else {
		upstreamMock = createLegyMock();
		await upstreamMock.listen(0);
		upstreamPort = upstreamMock.port;
	}
	const mockBackend = createLegyMock();
	await mockBackend.listen(0);
	const proxy = new LegyProxy({
		mockPort: mockBackend.port,
		rules,
		hook,
		log,
		upstreamMap: {
			[HOST]: { protocol: "http", host: "127.0.0.1", port: upstreamPort },
			"obs.line-apps.com": { protocol: "http", host: "127.0.0.1", port: upstreamPort },
		},
	});
	await proxy.listen({ connectPort: 0, tlsPort: 0, host: "127.0.0.1" });
	t.after(async () => {
		for (const { session, tlsSocket } of activeH2Clients) {
			try {
				session.destroy();
			} catch {}
			tlsSocket.destroy();
		}
		activeH2Clients.clear();
		await proxy.close();
		await mockBackend.close();
		if (upstreamMock) await upstreamMock.close();
		if (upstreamServer) {
			upstreamServer.closeAllConnections?.();
			await new Promise((r) => upstreamServer.close(() => r()));
		}
	});
	return { upstreamMock, upstreamServer, mockBackend, proxy, ca: proxy.ca.caCertPem };
}

function thriftCall(name, args) {
	return writeMessage(args, name, 4);
}

test("h2 passthrough: thrift RPC reaches upstream, flow httpVersion=2.0", async (t) => {
	const { proxy, ca } = await setup(t, "observe");
	const { session, alpnProtocol } = await connectH2(t, { connectPort: proxy.connectPort, ca });
	assert.equal(alpnProtocol, "h2");

	const login = await h2Request(session, {
		path: "/acct/lgn/sq/v1",
		method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT" },
		body: thriftCall("createSession", [[12, 1, []]]),
	});
	assert.equal(login.status, 200);
	assert.equal(typeof readMessage(login.body).data[0][1], "string");

	// Same session, second stream (multiplexing / session reuse).
	const sn = await h2Request(session, { path: "/sn" });
	assert.equal(sn.status, 400);

	const flows = proxy.flowLog.list();
	assert.equal(flows.length, 2);
	assert.equal(flows[0].action, "passthrough");
	assert.equal(flows[0].thriftMethod, "createSession");
	assert.equal(flows[0].httpVersion, "2.0");
	assert.equal(flows[1].httpVersion, "2.0");
	// Pseudo-headers must not leak into the recorded request headers.
	assert.ok(
		Object.keys(flows[0].requestHeaders).every((k) => !k.startsWith(":")),
		`pseudo-header in flow headers: ${Object.keys(flows[0].requestHeaders)}`,
	);
});

test("h2 rewrite and mock routing", async (t) => {
	const { proxy, ca } = await setup(t, {
		defaultAction: "passthrough",
		rules: [
			{ match: { host: HOST, path: "/S4", thriftMethod: "getProfile" }, action: "mock" },
			{
				match: { path: "/__mock__/health" },
				action: "rewrite",
				rewrite: {
					response: [
						{ op: "jsonSet", path: "$.rewritten", value: true },
						{ op: "headerSet", name: "x-rewritten", value: "1" },
					],
				},
			},
		],
	});
	const { session } = await connectH2(t, { connectPort: proxy.connectPort, ca });

	const health = await h2Request(session, { path: "/__mock__/health" });
	assert.equal(health.status, 200);
	assert.equal(health.headers["x-rewritten"], "1");
	assert.equal(JSON.parse(health.body.toString()).rewritten, true);

	// Mock backend does not know this token, so its auth exception proves
	// the request was routed to mock, not upstream.
	const profile = await h2Request(session, {
		path: "/S4",
		method: "POST",
		headers: {
			"content-type": "application/x-thrift; protocol=TCOMPACT",
			"x-line-access": "upstream-only-token",
		},
		body: thriftCall("getProfile", []),
	});
	assert.equal(profile.status, 200);
	assert.ok(readMessage(profile.body).data[1], "mock backend rejected unknown token");

	const flows = proxy.flowLog.list();
	assert.deepEqual(
		flows.map((f) => `${f.action}:${f.httpVersion}`),
		["rewrite:2.0", "mock:2.0"],
	);
});

test("h2 /PUSH/ full-duplex stream relayed to HTTP/1.1 upstream", async (t) => {
	let seen = null;
	const { proxy, ca } = await setup(t, "observe", {
		upstreamHandler: (req, res) => {
			seen = {
				httpVersion: req.httpVersion,
				url: req.url,
				transferEncoding: req.headers["transfer-encoding"],
			};
			res.writeHead(200, { "content-type": "application/octet-stream" });
			req.on("data", (chunk) => res.write(Buffer.concat([Buffer.from("echo:"), chunk])));
			req.on("end", () => res.end("done"));
		},
	});
	const { session } = await connectH2(t, { connectPort: proxy.connectPort, ca });

	const { stream, responseHeaders, collected } = openH2Stream(session, {
		path: "/PUSH/1/subs",
		headers: { "content-type": "application/octet-stream" },
	});
	let ended = false;
	collected.ended.then(() => {
		ended = true;
	});

	// Frame 1 must be echoed back while the request stream is still
	// open (full duplex, not request-then-response buffering).
	stream.write("frame-1");
	const headers = await withTimeout(responseHeaders, 5000, "PUSH response headers");
	assert.equal(headers[":status"], 200);
	await collected.waitForText("echo:frame-1");
	assert.equal(ended, false, "response ended before request stream closed");

	stream.write("frame-2");
	await collected.waitForText("echo:frame-2");
	stream.end();
	await withTimeout(collected.ended, 5000, "PUSH stream end");
	assert.match(collected.text(), /done$/);

	// Upstream side is translated to HTTP/1.1 chunked.
	assert.equal(seen.httpVersion, "1.1");
	assert.equal(seen.url, "/PUSH/1/subs");
	assert.match(seen.transferEncoding ?? "", /chunked/);

	const flow = proxy.flowLog.list().at(-1);
	assert.equal(flow.path, "/PUSH/1/subs");
	assert.equal(flow.action, "passthrough");
	assert.equal(flow.httpVersion, "2.0");
});

test("h1 client unchanged, flow httpVersion=1.1", async (t) => {
	const { proxy, ca } = await setup(t, "observe");
	const res = await httpsViaH1({ connectPort: proxy.connectPort, ca, path: "/sn" });
	assert.equal(res.alpnProtocol, "http/1.1");
	assert.equal(res.status, 400);
	assert.match(res.body.toString(), /400 Bad Request/);
	const flow = proxy.flowLog.list().at(-1);
	assert.equal(flow.action, "passthrough");
	assert.equal(flow.httpVersion, "1.1");
});

test("header normalization: connection headers stripped, :authority host derived", async (t) => {
	let seenHost = null;
	const { proxy, ca } = await setup(t, "observe", {
		upstreamHandler: (req, res) => {
			seenHost = req.headers.host;
			// Connection-specific headers an h1 upstream may legally send;
			// forwarding any of them over h2 must not break the response
			// (Node http2 throws ERR_HTTP2_INVALID_CONNECTION_HEADERS).
			// No content-length: trailer is only legal with chunked.
			res.writeHead(200, {
				"content-type": "text/plain",
				connection: "keep-alive",
				"keep-alive": "timeout=5",
				"proxy-connection": "keep-alive",
				te: "trailers",
				trailer: "x-checksum",
				upgrade: "websocket",
				"x-normal": "yes",
				"set-cookie": ["a=1", "b=2"],
			});
			res.end("ok");
		},
	});
	const { session } = await connectH2(t, { connectPort: proxy.connectPort, ca });

	// Client sends no host header; only :authority (from the authority).
	const res = await h2Request(session, { path: "/sn" });
	assert.equal(res.status, 200);
	assert.equal(res.body.toString(), "ok");
	assert.equal(res.headers["x-normal"], "yes");
	assert.deepEqual(res.headers["set-cookie"], ["a=1", "b=2"]);
	for (const name of [
		"connection",
		"keep-alive",
		"transfer-encoding",
		"proxy-connection",
		"te",
		"trailer",
		"upgrade",
	]) {
		assert.equal(res.headers[name], undefined, `${name} leaked into h2 response`);
	}

	assert.equal(seenHost, HOST, "upstream Host derived from :authority");
	const flow = proxy.flowLog.list().at(-1);
	assert.equal(flow.host, HOST);
	assert.equal(flow.httpVersion, "2.0");
});

test("cancel propagation: h2 stream cancel ends upstream request", async (t) => {
	let markUpstreamClosed;
	const upstreamClosed = new Promise((r) => {
		markUpstreamClosed = r;
	});
	const { proxy, ca } = await setup(t, "observe", {
		upstreamHandler: (req, res) => {
			req.resume();
			req.on("close", () => markUpstreamClosed("request close"));
			res.on("close", () => markUpstreamClosed("response close"));
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.write("first\n");
			// Never ends on its own; only the client cancel can close it.
		},
	});
	const { session } = await connectH2(t, { connectPort: proxy.connectPort, ca });

	const { stream, collected } = openH2Stream(session, { path: "/PUSH/1/subs" });
	// Initial subscription frame (request stream stays open).
	stream.write("subscribe\n");
	await collected.waitForText("first\n");
	stream.close(http2.constants.NGHTTP2_CANCEL);

	const how = await withTimeout(upstreamClosed, 5000, "upstream close after cancel");
	assert.match(how, /close/);
});

test("onResponse set: streaming response still delivered incrementally", async (t) => {
	let upstreamRes = null;
	const { proxy, ca } = await setup(t, "observe", {
		hook: {
			// Presence of onResponse must not force full buffering of a
			// streaming response.
			onResponse: async (ctx) => {
				ctx.headers["x-hook"] = "1";
			},
		},
		upstreamHandler: (req, res) => {
			upstreamRes = res;
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.write("chunk-1\n");
			// chunk-2 is released by the test after chunk-1 arrived.
		},
	});
	const { session } = await connectH2(t, { connectPort: proxy.connectPort, ca });

	const { stream, collected } = openH2Stream(session, { path: "/PUSH/1/subs" });
	stream.end();
	// If the proxy fully buffered the streaming response to run
	// onResponse, chunk-1 could not arrive before upstream ends.
	await collected.waitForText("chunk-1\n");
	assert.ok(upstreamRes, "upstream handler ran");
	upstreamRes.end("chunk-2\n");
	await withTimeout(collected.ended, 5000, "streaming response end");
	assert.equal(collected.text(), "chunk-1\nchunk-2\n");

	const flow = proxy.flowLog.list().at(-1);
	assert.equal(flow.httpVersion, "2.0");
});

test("--log: streaming start line with (streaming), then completion line", async (t) => {
	let upstreamRes = null;
	const { proxy, ca } = await setup(t, "observe", {
		log: true,
		upstreamHandler: (req, res) => {
			upstreamRes = res;
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.write("chunk-1\n");
		},
	});
	const { session } = await connectH2(t, { connectPort: proxy.connectPort, ca });

	const lines = [];
	const originalLog = console.log;
	console.log = (...args) => lines.push(args.join(" "));
	try {
		const { stream, collected } = openH2Stream(session, { path: "/PUSH/1/subs" });
		stream.end();
		await collected.waitForText("chunk-1\n");
		// Start line must already be out while the stream is still open.
		const startIdx = lines.findIndex(
			(l) => l.includes("/PUSH/1/subs") && l.includes("(streaming)"),
		);
		assert.notEqual(startIdx, -1, `no streaming start log line in: ${lines.join(" | ")}`);

		upstreamRes.end("chunk-2\n");
		await withTimeout(collected.ended, 5000, "streaming response end");
		await waitUntil(
			() =>
				lines.some((l) =>
					new RegExp(
						`\\[legy-proxy\\] POST ${HOST.replaceAll(".", "\\.")}/PUSH/1/subs -> passthrough/upstream 200$`,
					).test(l),
				),
			5000,
			"completion log line",
		);
		const completionIdx = lines.findIndex((l) => l.includes("-> passthrough/upstream 200"));
		assert.ok(startIdx < completionIdx, "streaming start line precedes completion line");
	} finally {
		console.log = originalLog;
	}
});
