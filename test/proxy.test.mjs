// Proxy integration tests: self-contained, no real server/account.
// Upstream role = a second mock instance; client goes through CONNECT
// MITM with the local CA, plus TLS-direct ingress and tunnel mode.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { promisify } from "node:util";
import { createLegyMock } from "../src/server.mjs";
import { LegyProxy } from "../src/proxy.mjs";
import { writeMessage, readMessage } from "../src/thrift.mjs";

const execFileAsync = promisify(execFile);
const HOST = "legy-jp.line-apps.com";

/** HTTPS request through CONNECT MITM (or direct TLS when viaProxy=false). */
function httpsVia({ connectPort, tlsPort, ca, host = HOST, path, method = "GET", headers = {}, body, viaProxy = true, rejectUnauthorized = true }) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("httpsVia timeout")), 10000);
		const done = (fn) => (v) => {
			clearTimeout(timer);
			fn(v);
		};
		resolve = done(resolve);
		reject = done(reject);
		const startTls = (socket) => {
			const tlsSocket = tls.connect(
				{ socket, servername: host, ca, rejectUnauthorized, ALPNProtocols: ["http/1.1"] },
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
			tlsSocket.on("end", () => { const r = parseHttpResponse(Buffer.concat(chunks)); tlsSocket.destroy(); resolve(r); });
			tlsSocket.on("error", reject);
		};
		if (!viaProxy) {
			startTls(net.connect(tlsPort, "127.0.0.1"));
			return;
		}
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
			if (!statusLine.includes(" 200")) return reject(new Error(`CONNECT: ${statusLine}`));
			const rest = buf.subarray(idx + 4);
			if (rest.length) socket.unshift(rest);
			startTls(socket);
		};
		socket.on("data", onData);
		socket.on("error", reject);
	});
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

async function setup(t, rules) {
	const upstreamMock = createLegyMock();
	await upstreamMock.listen(0);
	const mockBackend = createLegyMock();
	await mockBackend.listen(0);
	const proxy = new LegyProxy({
		mockPort: mockBackend.port,
		rules,
		upstreamMap: {
			[HOST]: { protocol: "http", host: "127.0.0.1", port: upstreamMock.port },
			"obs.line-apps.com": { protocol: "http", host: "127.0.0.1", port: upstreamMock.port },
		},
	});
	await proxy.listen({ connectPort: 0, tlsPort: 0, host: "127.0.0.1" });
	t.after(async () => {
		await proxy.close();
		await mockBackend.close();
		await upstreamMock.close();
	});
	return { upstreamMock, mockBackend, proxy, ca: proxy.ca.caCertPem };
}

function thriftCall(name, args) {
	return writeMessage(args, name, 4);
}

test("passthrough: CONNECT MITM reaches upstream mock, flow logged with masked token", async (t) => {
	const { proxy, ca } = await setup(t, "observe");
	const res = await httpsVia({
		connectPort: proxy.connectPort, ca, path: "/sn",
		headers: { "x-line-access": "secret-token-value" },
	});
	assert.equal(res.status, 400);
	assert.match(res.body.toString(), /400 Bad Request/);
	const flows = proxy.flowLog.list();
	assert.equal(flows.length, 1);
	assert.equal(flows[0].action, "passthrough");
	assert.equal(flows[0].requestHeaders["x-line-access"], "[masked]");
});

test("curl --cacert --proxy works (observe)", async (t) => {
	const { proxy, ca } = await setup(t, "observe");
	const dir = mkdtempSync(join(tmpdir(), "legy-mock-proxy-test-"));
	const caPath = join(dir, "ca.pem");
	writeFileSync(caPath, ca);
	const { stdout } = await execFileAsync("curl", [
		"-s", "-o", "/dev/null", "-w", "%{http_code}",
		"--cacert", caPath,
		"--proxy", `http://127.0.0.1:${proxy.connectPort}`,
		"--resolve", `${HOST}:443:127.0.0.1`,
		`https://${HOST}/sn`,
	]);
	assert.equal(stdout, "400");
	// TLS-direct ingress with a keep-alive client (curl default).
	const direct = await execFileAsync("curl", [
		"-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10",
		"--cacert", caPath, "--noproxy", "*",
		"--resolve", `${HOST}:${proxy.tlsPort}:127.0.0.1`,
		`https://${HOST}:${proxy.tlsPort}/sn`,
	]);
	assert.equal(direct.stdout, "400");
});

test("partial mock: getProfile mocked, other RPC passthrough", async (t) => {
	const { proxy, ca, upstreamMock } = await setup(t, {
		defaultAction: "passthrough",
		rules: [
			{ match: { host: HOST, path: "/S4", thriftMethod: "getProfile" }, action: "mock" },
		],
	});
	// Log in against upstream through the proxy to get a token the
	// upstream knows; the mock backend does not know it.
	const login = await httpsVia({
		connectPort: proxy.connectPort, ca, path: "/acct/lgn/sq/v1", method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT" },
		body: thriftCall("createSession", [[12, 1, []]]),
	});
	assert.equal(login.status, 200);
	const session = readMessage(login.body);
	const authSessionId = session.data[0][1];
	const qr = await httpsVia({
		connectPort: proxy.connectPort, ca, path: "/acct/lgn/sq/v1", method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT" },
		body: thriftCall("qrCodeLogin", [[11, 1, authSessionId], [11, 2, "mock-system"], [11, 3, ""]]),
	});
	const token = readMessage(qr.body).data[0][2];
	assert.match(token, /^mock-legacy-token-/);

	// getProfile is mocked: mock backend does not know the upstream token,
	// so it answers the auth exception, proving the request did not reach
	// upstream. noop passes through and succeeds upstream.
	const profile = await httpsVia({
		connectPort: proxy.connectPort, ca, path: "/S4", method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT", "x-line-access": token },
		body: thriftCall("getProfile", []),
	});
	assert.ok(readMessage(profile.body).data[1], "mock backend rejected upstream token");
	const noop = await httpsVia({
		connectPort: proxy.connectPort, ca, path: "/S4", method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT", "x-line-access": token },
		body: thriftCall("noop", []),
	});
	assert.equal(readMessage(noop.body).data[1], undefined);
	const actions = proxy.flowLog.list().map((f) => `${f.thriftMethod}:${f.action}`);
	assert.deepEqual(actions, [
		"createSession:passthrough",
		"qrCodeLogin:passthrough",
		"getProfile:mock",
		"noop:passthrough",
	]);
	assert.ok(upstreamMock);
});

test("rewrite: thrift field change on request, JSON/header on response", async (t) => {
	const { proxy, ca, upstreamMock } = await setup(t, {
		defaultAction: "passthrough",
		rules: [
			{
				match: { thriftMethod: "sendMessage" },
				action: "rewrite",
				rewrite: { request: [{ op: "thriftSet", field: "message.text", value: "[rewritten]" }] },
			},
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
	// Login directly against upstream mock for a valid token.
	const direct = async (path, name, args, token) => {
		const res = await fetch(`http://127.0.0.1:${upstreamMock.port}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/x-thrift; protocol=TCOMPACT",
				...(token ? { "x-line-access": token } : {}),
			},
			body: thriftCall(name, args),
		});
		return readMessage(Buffer.from(await res.arrayBuffer()));
	};
	const session = await direct("/acct/lgn/sq/v1", "createSession", [[12, 1, []]]);
	const login = await direct("/acct/lgn/sq/v1", "qrCodeLogin", [
		[11, 1, session.data[0][1]], [11, 2, "mock-system"], [11, 3, ""],
	]);
	const token = login.data[0][2];

	const sent = await httpsVia({
		connectPort: proxy.connectPort, ca, path: "/S4", method: "POST",
		headers: { "content-type": "application/x-thrift; protocol=TCOMPACT", "x-line-access": token },
		body: thriftCall("sendMessage", [
			[8, 1, 1],
			[12, 2, [[11, 2, "u00000000000000000000000000000002"], [11, 10, "original"], [8, 15, 0]]],
		]),
	});
	assert.equal(sent.status, 200);
	const state = await (await fetch(`http://127.0.0.1:${upstreamMock.port}/__mock__/state`)).json();
	const texts = state.messages.map((m) => m.text);
	assert.ok(texts.includes("[rewritten]"), `upstream saw rewritten text: ${texts}`);
	assert.ok(!texts.includes("original"));

	const health = await httpsVia({ connectPort: proxy.connectPort, ca, path: "/__mock__/health" });
	assert.equal(health.headers["x-rewritten"], "1");
	assert.equal(JSON.parse(health.body.toString()).rewritten, true);
});

test("tunnel: host rule bypasses MITM (client sees upstream cert chain via raw pipe)", async (t) => {
	// Upstream for tunnel must be a real TLS server; use the CA leaf as its
	// cert so the client can validate. If MITM happened, flow action would
	// not be tunnel.
	const { proxy, ca } = await setup(t, {
		defaultAction: "passthrough",
		rules: [{ match: { host: "obs.line-apps.com" }, action: "tunnel" }],
	});
	// Point obs upstream at a TLS echo server.
	const leaf = proxy.ca.leafFor("obs.line-apps.com");
	const tlsServer = (await import("node:tls")).createServer(
		{ cert: leaf.certPem, key: leaf.keyPem },
		(socket) => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"),
	);
	await new Promise((r) => tlsServer.listen(0, "127.0.0.1", r));
	t.after(() => { tlsServer.closeAllConnections?.(); tlsServer.close(); });
	proxy.upstream.upstreamMap["obs.line-apps.com"] = {
		protocol: "https", host: "127.0.0.1", port: tlsServer.address().port,
	};
	const res = await httpsVia({
		connectPort: proxy.connectPort, ca, host: "obs.line-apps.com", path: "/r/talk/m/1",
	});
	assert.equal(res.status, 200);
	assert.equal(res.body.toString(), "ok");
	assert.equal(proxy.flowLog.list().at(-1).action, "tunnel");
});

test("TLS-direct ingress (hosts override style) with all-mock preset", async (t) => {
	const { proxy, ca } = await setup(t, "all-mock");
	const res = await httpsVia({
		tlsPort: proxy.tlsPort, ca, path: "/sn", viaProxy: false,
	});
	assert.equal(res.status, 400);
	assert.equal(proxy.flowLog.list().at(-1).action, "mock");
});

test("pinning fallback: client rejecting cert marks host for tunnel", async (t) => {
	const { proxy, ca } = await setup(t, "observe");
	await assert.rejects(
		httpsVia({
			connectPort: proxy.connectPort, ca: undefined, path: "/sn",
			rejectUnauthorized: true,
		}),
	);
	// Give the proxy a moment to observe the handshake failure.
	await new Promise((r) => setTimeout(r, 200));
	assert.ok(proxy.tunnelHosts.has(HOST), "host marked for tunnel fallback");
	const flows = proxy.flowLog.list();
	assert.ok(flows.some((f) => f.action === "tunnel-fallback"));
});

test("admin API: preset switch at runtime, loopback only", async (t) => {
	const { proxy } = await setup(t, "observe");
	const base = `http://127.0.0.1:${proxy.connectPort}`;
	const health = await (await fetch(`${base}/__proxy__/health`)).json();
	assert.equal(health.ok, true);
	assert.equal(health.rules.preset, "observe");
	const switched = await (
		await fetch(`${base}/__proxy__/preset`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ preset: "all-mock" }),
		})
	).json();
	assert.equal(switched.rules.defaultAction, "mock");
	const flows = await (await fetch(`${base}/__proxy__/flows`)).json();
	assert.ok(Array.isArray(flows.flows));
});

test("block and delay actions", async (t) => {
	const { proxy, ca } = await setup(t, {
		defaultAction: "passthrough",
		rules: [
			{ match: { path: "/blocked" }, action: "block", blockStatus: 451 },
			{ match: { path: "/sn" }, action: "delay", delayMs: 300 },
		],
	});
	const blocked = await httpsVia({ connectPort: proxy.connectPort, ca, path: "/blocked" });
	assert.equal(blocked.status, 451);
	const started = Date.now();
	const delayed = await httpsVia({ connectPort: proxy.connectPort, ca, path: "/sn" });
	assert.equal(delayed.status, 400);
	assert.ok(Date.now() - started >= 300);
});
