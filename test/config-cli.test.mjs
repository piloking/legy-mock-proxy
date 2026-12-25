// CLI config tests: spawn bin/legy-mock-proxy.mjs as a child process
// with config.js / rules.json in a temp dir. Self-contained; ports are
// 0 (OS-assigned, read back from the startup log) wherever possible.
//
// NOTE: the mock.on handler test requires the library-side mock.on API
// (parallel work); before that is integrated it fails because setup()
// throws "mock.on is not a function" and the child exits. Every other
// test here passes without it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readMessage, writeMessage } from "../src/thrift.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "legy-mock-proxy.mjs");

function tempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), "legy-mock-proxy-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

function canConnect(port) {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1");
		const done = (ok) => {
			socket.destroy();
			resolve(ok);
		};
		socket.setTimeout(2000, () => done(false));
		socket.on("connect", () => done(true));
		socket.on("error", () => done(false));
	});
}

async function stop(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	const exited = await Promise.race([
		child.exitPromise.then(() => true),
		new Promise((resolve) => setTimeout(() => resolve(false), 3000).unref()),
	]);
	if (!exited) {
		child.kill("SIGKILL");
		await child.exitPromise;
	}
}

/** Spawn the CLI; returns output accessors. Child is killed in t.after. */
function startCli(t, args, cwd) {
	const env = { ...process.env };
	delete env.PORT;
	delete env.LEGY_MOCK_ADMIN_TOKEN;
	const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	child.exitPromise = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
	t.after(() => stop(child));
	const cli = {
		child,
		output: () => stdout + stderr,
		stdout: () => stdout,
		stderr: () => stderr,
		async waitFor(pattern, timeoutMs = 15000) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const match = stdout.match(pattern);
				if (match) return match;
				if (child.exitCode !== null) {
					throw new Error(`CLI exited (${child.exitCode}) waiting for ${pattern}:\n${stdout}${stderr}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			throw new Error(`timed out waiting for ${pattern}:\n${stdout}${stderr}`);
		},
		async waitExit(timeoutMs = 15000) {
			return Promise.race([
				child.exitPromise,
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error(`CLI did not exit:\n${stdout}${stderr}`)), timeoutMs).unref(),
				),
			]);
		},
		async backend() {
			const match = await cli.waitFor(/backend listening at (http:\/\/[^\s]+)/);
			return match[1];
		},
		async proxyPorts() {
			const match = await cli.waitFor(/proxy: CONNECT http:\/\/[^\s:]+:(\d+)\s+TLS-direct [^\s:]+:(\d+)/);
			return { connectPort: Number(match[1]), tlsPort: Number(match[2]) };
		},
		stop: () => stop(child),
	};
	return cli;
}

async function fetchJson(url, options) {
	const res = await fetch(url, options);
	return { status: res.status, body: await res.json() };
}

/** Plain-HTTP forward-proxy request through the CONNECT listener. */
function viaProxy(connectPort, absoluteUrl, body = "x") {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port: connectPort,
				method: "GET",
				path: absoluteUrl,
				headers: { host: new URL(absoluteUrl).host, "content-length": Buffer.byteLength(body) },
			},
			(res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

async function waitForFile(path, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) return readFileSync(path, "utf8");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`file did not appear: ${path}`);
}

test("config.js (mock only): setup awaited, health, config login info, default shown", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	// ESM config.js needs a module package scope (or .mjs).
	writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(
		join(dir, "config.js"),
		`export default {
			default: "legy",
			defaults: { square: "mock" },
			mock: {
				port: 0,
				host: "127.0.0.1",
				qrPinCode: "654321",
				email: "cfg@example.invalid",
				password: "cfg-password",
				emailPinCode: "222222",
			},
			async setup(mock) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				mock.state.profile.displayName = "setup-done";
			},
		};
		`,
	);
	const cli = startCli(t, ["--config", "config.js"], dir);
	const baseUrl = await cli.backend();
	const health = await fetchJson(`${baseUrl}/__mock__/health`);
	assert.equal(health.status, 200);
	assert.equal(health.body.ok, true);
	const state = await fetchJson(`${baseUrl}/__mock__/state`);
	assert.equal(state.body.profile.displayName, "setup-done", "async setup ran before listen");
	assert.match(cli.stdout(), /mock login: QR \(PIN 654321\) \/ cfg@example\.invalid \+ cfg-password/);
	assert.match(cli.stdout(), /config: .*config\.js \(default: legy, defaults: \{"square":"mock"\}\)/);
	assert.doesNotMatch(cli.stdout(), /proxy: CONNECT/, "no proxy section -> mock only");
});

test("config.js setup mock.on handler answers a raw thrift RPC", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	writeFileSync(
		join(dir, "config.mjs"),
		`export default {
			mock: { port: 0, host: "127.0.0.1" },
			setup(mock) {
				mock.on("talk.getProfile", async () => ({
					fields: [[12, 0, [[11, 20, "handler-profile"]]]],
				}));
			},
		};
		`,
	);
	const cli = startCli(t, ["--config", "config.mjs"], dir);
	const baseUrl = await cli.backend();

	const rpc = async (path, name, args, token) => {
		const res = await fetch(baseUrl + path, {
			method: "POST",
			headers: {
				"content-type": "application/x-thrift; protocol=TCOMPACT",
				...(token ? { "x-line-access": token } : {}),
			},
			body: writeMessage(args, name, 4),
		});
		assert.equal(res.status, 200, name);
		return readMessage(Buffer.from(await res.arrayBuffer()));
	};
	// Log in first so the handler path works whether the handler chain
	// runs before or after the mock's auth check.
	const session = await rpc("/acct/lgn/sq/v1", "createSession", [[12, 1, []]]);
	const login = await rpc("/acct/lgn/sq/v1", "qrCodeLogin", [
		[11, 1, session.data[0][1]],
		[11, 2, "mock-system"],
		[11, 3, ""],
	]);
	const token = login.data[0][2];
	assert.match(token, /^mock-legacy-token-/);
	const profile = await rpc("/S4", "getProfile", [], token);
	assert.equal(profile.data[0][20], "handler-profile", "setup-registered handler answered getProfile");
});

test("config.js typed: default name-keyed handler, typed:false fid handler", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const rpcProfile = async (baseUrl) => {
		const res = await fetch(baseUrl + "/S4", {
			method: "POST",
			headers: { "content-type": "application/x-thrift" },
			body: writeMessage([[8, 1, 7]], "getProfile", 4),
		});
		assert.equal(res.status, 200);
		return readMessage(Buffer.from(await res.arrayBuffer()));
	};

	// Default (no typed key): name-keyed args and result.
	writeFileSync(
		join(dir, "typed.mjs"),
		`export default {
			mock: { port: 0, host: "127.0.0.1" },
			setup(mock) {
				mock.on("talk.getProfile", (ctx) => ({
					success: { displayName: "typed=" + ctx.typed + " reason=" + ctx.args.syncReason },
				}));
			},
		};
		`,
	);
	const typedCli = startCli(t, ["--config", "typed.mjs"], dir);
	const typedProfile = await rpcProfile(await typedCli.backend());
	assert.equal(typedProfile.data[0][20], "typed=true reason=INTERNAL");
	await typedCli.stop();

	// typed: false in config.js: fid-keyed args, RpcResult return.
	writeFileSync(
		join(dir, "fid.mjs"),
		`export default {
			typed: false,
			mock: { port: 0, host: "127.0.0.1" },
			setup(mock) {
				mock.on("talk.getProfile", (ctx) => ctx.result(
					[[12, 0, [[11, 20, "typed=" + ctx.typed + " fid1=" + ctx.args[1]]]]],
				));
			},
		};
		`,
	);
	const fidCli = startCli(t, ["--config", "fid.mjs"], dir);
	const fidProfile = await rpcProfile(await fidCli.backend());
	assert.equal(fidProfile.data[0][20], "typed=false fid1=7");
	await fidCli.stop();
});

test("config.js proxy section starts proxy without subcommand", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	writeFileSync(
		join(dir, "config.mjs"),
		`export default {
			mock: { port: 0, host: "127.0.0.1" },
			proxy: {
				preset: "all-mock",
				host: "127.0.0.1",
				connectPort: 0,
				tlsPort: 0,
				dataDir: ${JSON.stringify(join(dir, "data"))},
			},
		};
		`,
	);
	const cli = startCli(t, ["--config", "config.mjs"], dir);
	const baseUrl = await cli.backend();
	const { connectPort, tlsPort } = await cli.proxyPorts();
	assert.ok(await canConnect(connectPort), "CONNECT port open");
	assert.ok(await canConnect(tlsPort), "TLS-direct port open");
	assert.match(cli.stdout(), /preset: all-mock/);
	const health = await fetchJson(`http://127.0.0.1:${connectPort}/__proxy__/health`);
	assert.equal(health.body.ok, true);
	assert.equal(health.body.mockPort, Number(new URL(baseUrl).port));
	assert.equal(health.body.rules.preset, "all-mock");
	assert.equal(health.body.rules.defaultAction, "mock");
});

test("config.js proxy rules/defaultAction/hook/upstreamMap/adminToken/capture", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const mockPort = await freePort();
	const marker = join(dir, "hook-marker.txt");
	const capture = join(dir, "flows.ndjson");
	writeFileSync(
		join(dir, "config.mjs"),
		`import { writeFileSync } from "node:fs";
		export default {
			mock: { port: ${mockPort}, host: "127.0.0.1" },
			proxy: {
				host: "127.0.0.1",
				connectPort: 0,
				tlsPort: 0,
				dataDir: ${JSON.stringify(join(dir, "data"))},
				defaultAction: "block",
				rules: [
					{ match: { host: "example.invalid", path: "/__mock__/health" }, action: "passthrough" },
				],
				upstreamMap: {
					"example.invalid": { protocol: "http", host: "127.0.0.1", port: ${mockPort} },
				},
				hook: {
					onRequest(ctx) {
						writeFileSync(${JSON.stringify(marker)}, ctx.host + ctx.path);
					},
				},
				adminToken: "cfg-token",
				capture: ${JSON.stringify(capture)},
				allow: ["127.0.0.1"],
			},
		};
		`,
	);
	const cli = startCli(t, ["--config", "config.mjs"], dir);
	await cli.backend();
	const { connectPort } = await cli.proxyPorts();
	assert.match(cli.stdout(), /preset: custom config/);

	const denied = await fetchJson(`http://127.0.0.1:${connectPort}/__proxy__/health`);
	assert.equal(denied.status, 401, "config adminToken enforced");
	const health = await fetchJson(`http://127.0.0.1:${connectPort}/__proxy__/health`, {
		headers: { "x-admin-token": "cfg-token" },
	});
	assert.equal(health.body.rules.defaultAction, "block");
	assert.equal(health.body.rules.rules.length, 1);

	const res = await viaProxy(connectPort, "http://example.invalid/__mock__/health");
	assert.equal(res.status, 200);
	assert.equal(JSON.parse(res.body).ok, true, "passthrough rule + upstreamMap reached the mock");
	assert.equal(await waitForFile(marker), "example.invalid/__mock__/health", "config hook ran");
	const blocked = await viaProxy(connectPort, "http://example.invalid/other");
	assert.equal(blocked.status, 403, "defaultAction block applies");
	assert.match(await waitForFile(capture), /example\.invalid/, "capture file written");
});

test("--hook file overrides config hook", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const configMarker = join(dir, "config-hook.txt");
	const cliMarker = join(dir, "cli-hook.txt");
	writeFileSync(
		join(dir, "config.mjs"),
		`import { writeFileSync } from "node:fs";
		export default {
			mock: { port: 0, host: "127.0.0.1" },
			proxy: {
				preset: "all-mock",
				host: "127.0.0.1",
				connectPort: 0,
				tlsPort: 0,
				dataDir: ${JSON.stringify(join(dir, "data"))},
				hook: { onRequest() { writeFileSync(${JSON.stringify(configMarker)}, "config"); } },
			},
		};
		`,
	);
	writeFileSync(
		join(dir, "hook.mjs"),
		`import { writeFileSync } from "node:fs";
		export function onRequest() { writeFileSync(${JSON.stringify(cliMarker)}, "cli"); }
		`,
	);
	const cli = startCli(t, ["--config", "config.mjs", "--hook", "hook.mjs"], dir);
	await cli.backend();
	const { connectPort } = await cli.proxyPorts();
	const res = await viaProxy(connectPort, "http://example.invalid/__mock__/health");
	assert.equal(res.status, 200);
	assert.equal(await waitForFile(cliMarker), "cli");
	assert.equal(existsSync(configMarker), false, "config hook replaced by --hook file");
});

test("--no-proxy suppresses proxy from config section and start", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const connectPort = await freePort();
	writeFileSync(
		join(dir, "config.mjs"),
		`export default {
			mock: { port: 0, host: "127.0.0.1" },
			proxy: {
				preset: "all-mock",
				host: "127.0.0.1",
				connectPort: ${connectPort},
				tlsPort: 0,
				dataDir: ${JSON.stringify(join(dir, "data"))},
			},
		};
		`,
	);
	const cli = startCli(t, ["start", "--config", "config.mjs", "--no-proxy"], dir);
	const baseUrl = await cli.backend();
	assert.equal((await fetchJson(`${baseUrl}/__mock__/health`)).body.ok, true);
	assert.match(cli.stdout(), /proxy: disabled \(--no-proxy\)/);
	assert.equal(await canConnect(connectPort), false, "CONNECT port stays closed");
});

test("rules.json: start starts proxy as before, no subcommand is mock only", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	writeFileSync(
		join(dir, "rules.json"),
		JSON.stringify({
			defaultAction: "passthrough",
			rules: [{ match: { path: "/S4", thriftMethod: "getProfile" }, action: "mock" }],
		}),
	);

	const mockOnly = startCli(t, ["--config", "rules.json", "--port", "0", "--host", "127.0.0.1"], dir);
	const baseUrl = await mockOnly.backend();
	assert.equal((await fetchJson(`${baseUrl}/__mock__/health`)).body.ok, true);
	assert.doesNotMatch(mockOnly.stdout(), /proxy: CONNECT/);
	await mockOnly.stop();

	const cli = startCli(
		t,
		[
			"start",
			"--config", "rules.json",
			"--port", "0",
			"--host", "127.0.0.1",
			"--connect-port", "0",
			"--tls-port", "0",
			"--data-dir", join(dir, "data"),
		],
		dir,
	);
	await cli.backend();
	const { connectPort } = await cli.proxyPorts();
	assert.match(cli.stdout(), /preset: custom config/);
	assert.match(cli.stdout(), /config: .*rules\.json \(proxy rules JSON\)/);
	const health = await fetchJson(`http://127.0.0.1:${connectPort}/__proxy__/health`);
	assert.equal(health.body.rules.defaultAction, "passthrough");
	assert.equal(health.body.rules.rules[0].action, "mock");
});

test("CLI flags win over config: --port/--preset/--connect-port/--admin-token, --host", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const configMockPort = await freePort();
	const cliMockPort = await freePort();
	const configConnectPort = await freePort();
	writeFileSync(
		join(dir, "config.mjs"),
		`export default {
			mock: { port: ${configMockPort}, host: "127.0.0.1" },
			proxy: {
				preset: "observe",
				host: "127.0.0.1",
				connectPort: ${configConnectPort},
				tlsPort: 0,
				dataDir: ${JSON.stringify(join(dir, "data"))},
				adminToken: "cfg-token",
			},
		};
		`,
	);
	const cli = startCli(
		t,
		[
			"--config", "config.mjs",
			"--port", String(cliMockPort),
			"--preset", "all-mock",
			"--connect-port", "0",
			"--admin-token", "cli-token",
		],
		dir,
	);
	const baseUrl = await cli.backend();
	assert.equal(Number(new URL(baseUrl).port), cliMockPort, "CLI --port beats mock.port");
	assert.equal(await canConnect(configMockPort), false);
	const { connectPort } = await cli.proxyPorts();
	assert.notEqual(connectPort, configConnectPort, "CLI --connect-port beats proxy.connectPort");
	assert.equal(await canConnect(configConnectPort), false);
	assert.match(cli.stdout(), /preset: all-mock/, "CLI --preset beats proxy.preset");
	const denied = await fetchJson(`http://127.0.0.1:${connectPort}/__proxy__/health`, {
		headers: { "x-admin-token": "cfg-token" },
	});
	assert.equal(denied.status, 401, "config adminToken replaced by CLI");
	const health = await fetchJson(`http://127.0.0.1:${connectPort}/__proxy__/health`, {
		headers: { "x-admin-token": "cli-token" },
	});
	assert.equal(health.body.rules.preset, "all-mock");
	await cli.stop();

	// --host in mock-only mode beats config mock.host.
	writeFileSync(
		join(dir, "host.mjs"),
		`export default { mock: { port: 0, host: "127.0.0.1" } };\n`,
	);
	const hostCli = startCli(t, ["--config", "host.mjs", "--host", "0.0.0.0"], dir);
	const hostBase = await hostCli.backend();
	assert.match(hostBase, /^http:\/\/0\.0\.0\.0:\d+$/);
	const port = Number(new URL(hostBase).port);
	assert.equal((await fetchJson(`http://127.0.0.1:${port}/__mock__/health`)).body.ok, true);
});

test("invalid config files fail with a clear error", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const cases = [
		["no-default.mjs", "export const config = {};\n", /no default export/],
		["number.mjs", "export default 42;\n", /default export must be a config object/],
		["bad-default.mjs", 'export default { default: "sideways" };\n', /default must be "mock" or "legy"/],
		["bad-typed.mjs", 'export default { typed: "yes" };\n', /typed must be a boolean/],
		["rules.txt", "{}\n", /unsupported --config extension/],
		["broken.json", "{not json\n", /failed to load config/],
	];
	for (const [name, content, pattern] of cases) {
		writeFileSync(join(dir, name), content);
		const cli = startCli(t, ["--config", name], dir);
		const { code } = await cli.waitExit();
		assert.notEqual(code, 0, name);
		assert.match(cli.stderr(), pattern, name);
	}
	const missing = startCli(t, ["--config", "does-not-exist.mjs"], dir);
	assert.notEqual((await missing.waitExit()).code, 0);
	assert.match(missing.stderr(), /failed to load config/);
});

test("ca init ignores --config and honors --data-dir", { timeout: 30000 }, async (t) => {
	const dir = tempDir(t);
	const dataDir = join(dir, "ca-data");
	const cli = startCli(t, ["ca", "init", "--config", "does-not-exist.js", "--data-dir", dataDir], dir);
	const { code } = await cli.waitExit();
	assert.equal(code, 0, cli.output());
	assert.match(cli.stdout(), /CA ready in/);
	assert.ok(existsSync(join(dataDir, "ca-cert.pem")));
});
