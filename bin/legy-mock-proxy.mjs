#!/usr/bin/env node
// legy-mock-proxy CLI.
//
//   legy-mock-proxy ca init [--data-dir ~/.legy-mock-proxy]
//   legy-mock-proxy ca export [--data-dir ~/.legy-mock-proxy] [--out ./ca-export]
//   legy-mock-proxy start [--port 8917] [--connect-port 8918] [--tls-port 8943]
//                   [--host 127.0.0.1] [--preset all-mock|observe|hybrid]
//                   [--config config.js|rules.json] [--hook hook.mjs]
//                   [--data-dir ~/.legy-mock-proxy] [--log]
//                   [--accept-qr-certificate] [--force-refresh-once]
//                   [--upstream-insecure] [--capture flows.ndjson]
//                   [--capture-thrift-dir rpc-capture/]
//                   [--upstream-map host=http://127.0.0.1:PORT,...]
//                     (point upstream at a local mock for self-contained
//                      passthrough/rewrite checks; config may also carry
//                      an "upstreamMap" object)
//                   [--admin-token TOKEN] [--allow 192.168.1.10,...]
//   legy-mock-proxy [--port ...] [--config config.js]
//                     (mock only, unless --proxy or the config has a
//                      proxy section; --no-proxy suppresses the proxy
//                      even with `start`)
//
// --config branches on extension: .js/.mjs is a config module whose
// default export is the config object ({ default, defaults, upstream,
// mock, proxy, setup(mock) }; see CONFIG-DESIGN.md), .json is the legacy
// proxy-rules JSON. Paths are cwd-relative. CLI flags win over config
// values, which win over built-in defaults.
//
// Default (no subcommand, no config proxy section): mock backend only on
// 127.0.0.1:8917, as before. `start` also opens the MITM proxy listeners
// (proxy bind defaults to 0.0.0.0; the mock backend stays on loopback
// unless config mock.host says otherwise). Bind LAN only when you mean
// to: --host 0.0.0.0 exposes the proxy to your network.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createLegyMock } from "../src/server.mjs";
import { CertificateAuthority } from "../src/ca.mjs";
import { loadConfigFile, resolveSettings } from "../src/config-loader.mjs";

const VALUE_FLAGS = new Map([
	["--port", "port"],
	["--host", "host"],
	["--preset", "preset"],
	["--config", "config"],
	["--hook", "hook"],
	["--connect-port", "connectPort"],
	["--tls-port", "tlsPort"],
	["--data-dir", "dataDir"],
	["--capture", "capture"],
	["--capture-thrift-dir", "captureThriftDir"],
	["--admin-token", "adminToken"],
	["--allow", "allow"],
	["--upstream-map", "upstreamMap"],
	["--out", "out"],
]);
const BOOL_FLAGS = new Map([
	["--proxy", "proxy"],
	["--no-proxy", "noProxy"],
	["--log", "log"],
	["--accept-qr-certificate", "acceptQrCertificate"],
	["--force-refresh-once", "forceRefreshOnce"],
	["--upstream-insecure", "upstreamInsecure"],
	["--capture-bodies", "captureBodies"],
	["--unmask-tokens", "unmaskTokens"],
]);

/** @param {string[]} argv */
function parseArgs(argv) {
	/** @type {Record<string, string>} */
	const values = {};
	/** @type {Record<string, boolean>} */
	const bools = {};
	/** @type {string[]} */
	const positionals = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const name = eq === -1 ? arg : arg.slice(0, eq);
		if (VALUE_FLAGS.has(name)) {
			const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
			if (value === undefined) {
				console.error(`legy-mock-proxy: ${name} requires a value`);
				process.exit(1);
			}
			values[VALUE_FLAGS.get(name)] = value;
		} else if (BOOL_FLAGS.has(name) && eq === -1) {
			bools[BOOL_FLAGS.get(name)] = true;
		} else {
			positionals.push(arg);
		}
	}
	return { values, bools, positionals };
}

const { values, bools, positionals } = parseArgs(process.argv.slice(2));
const defaultDataDir = join(homedir(), ".legy-mock-proxy");

if (positionals[0] === "ca") {
	// ca never reads --config; --data-dir is CLI-only here.
	const dataDir = resolve(values.dataDir ?? defaultDataDir);
	const ca = new CertificateAuthority({ dataDir });
	if (positionals[1] === "init") {
		console.log(`CA ready in ${dataDir}`);
		console.log(`  cert: ${join(dataDir, "ca-cert.pem")}`);
		console.log(`  key:  ${join(dataDir, "ca-key.pem")} (0600, keep private)`);
		console.log(`  android file name: ${ca.subjectHashOld()}.0`);
	} else if (positionals[1] === "export") {
		const out = resolve(values.out ?? join(dataDir, "export"));
		const path = ca.exportAndroid(out);
		console.log(`exported: ${path}`);
		console.log(`also copy ca-cert.pem for curl --cacert: ${join(dataDir, "ca-cert.pem")}`);
	} else {
		console.error("usage: legy-mock-proxy ca init|export");
		process.exit(1);
	}
	process.exit(0);
}

/** @type {import("../src/server.mjs").LegyMock | undefined} */
let mock;
/** @type {import("../src/proxy.mjs").LegyProxy | undefined} */
let proxy;

async function main() {
	const loaded = values.config ? await loadConfigFile(values.config) : null;
	const settings = resolveSettings({
		loaded,
		flags: {
			start: positionals[0] === "start",
			proxy: bools.proxy ?? false,
			noProxy: bools.noProxy ?? false,
			port: values.port,
			host: values.host,
			preset: values.preset,
			connectPort: values.connectPort,
			tlsPort: values.tlsPort,
			dataDir: values.dataDir,
			capture: values.capture,
			captureThriftDir: values.captureThriftDir,
			adminToken: values.adminToken,
			allow: values.allow,
			upstreamMap: values.upstreamMap,
			log: bools.log ?? false,
			acceptQrCertificate: bools.acceptQrCertificate ?? false,
			forceRefreshOnce: bools.forceRefreshOnce ?? false,
			upstreamInsecure: bools.upstreamInsecure ?? false,
			captureBodies: bools.captureBodies ?? false,
			unmaskTokens: bools.unmaskTokens ?? false,
		},
		env: process.env,
		defaultDataDir,
	});

	// mockOptions may carry default/defaults/upstream (config.js); the
	// cast keeps this compiling against MockOptions shapes that do not
	// declare them yet.
	mock = createLegyMock(/** @type {any} */ (settings.mockOptions));
	if (settings.setup) await settings.setup(mock);
	await mock.listen(settings.mockPort, settings.mockHost);
	console.log(`legy-mock-proxy backend listening at ${mock.baseUrl}`);
	console.log(`  error page (bookmarklet launch): ${mock.baseUrl}/sn`);
	console.log(`  admin state:                     ${mock.baseUrl}/__mock__/state`);
	console.log(`  inject message:                  POST ${mock.baseUrl}/__mock__/inject-message`);
	console.log(`  mock login: QR (PIN ${mock.options.qrPinCode}) / ${mock.options.email} + ${mock.options.password}`);
	if (settings.configKind === "js") {
		const defaults = settings.defaults ? `, defaults: ${JSON.stringify(settings.defaults)}` : "";
		console.log(`  config: ${settings.configPath} (default: ${settings.defaultMode}${defaults})`);
	} else if (settings.configKind === "json") {
		console.log(`  config: ${settings.configPath} (proxy rules JSON)`);
	}
	if (settings.proxySuppressed) {
		console.log("  proxy: disabled (--no-proxy)");
	}
	if (settings.mockHostWarning) {
		console.log(
			`  warning: mock host ${settings.mockHost} is not loopback; ` +
				"the proxy forwards mock-bound flows to 127.0.0.1, so they will not reach the mock",
		);
	}

	if (settings.startProxy && settings.proxy) {
		const { LegyProxy } = await import("../src/proxy.mjs");
		// --hook file wins over the config hook object. The module may
		// export onRequest/onResponse/onSync/onPushFrame by name (as
		// before) or as a default-exported object.
		let hook = settings.proxy.hook;
		if (values.hook) {
			const mod = await import(pathToFileURL(resolve(values.hook)).href);
			hook = mod.onRequest || mod.onResponse || mod.onSync || mod.onPushFrame
				? mod
				: (mod.default ?? mod);
		}
		proxy = new LegyProxy({
			mockPort: mock.port,
			caDataDir: settings.proxy.dataDir,
			rules: settings.proxy.rules,
			hook,
			log: settings.proxy.log,
			upstreamInsecure: settings.proxy.upstreamInsecure,
			upstreamMap: settings.proxy.upstreamMap,
			capturePath: settings.proxy.capturePath,
			captureBodies: settings.proxy.captureBodies,
			captureThriftDir: settings.proxy.captureThriftDir,
			unmaskTokens: settings.proxy.unmaskTokens,
			adminToken: settings.proxy.adminToken,
			clientAllowlist: settings.proxy.clientAllowlist,
		});
		await proxy.listen({
			connectPort: settings.proxy.connectPort,
			tlsPort: settings.proxy.tlsPort,
			host: settings.proxy.host,
		});
		console.log(`legy-mock-proxy proxy: CONNECT http://${settings.proxy.host}:${proxy.connectPort}  TLS-direct ${settings.proxy.host}:${proxy.tlsPort}`);
		console.log(`  preset: ${settings.proxy.presetLabel}`);
		console.log(`  CA: ${join(settings.proxy.dataDir, "ca-cert.pem")} (android: ${proxy.ca.subjectHashOld()}.0)`);
		console.log(`  proxy admin (loopback): http://127.0.0.1:${proxy.connectPort}/__proxy__/health`);
		if (settings.proxy.captureThriftDir) {
			console.log(`  thrift capture dir: ${settings.proxy.captureThriftDir}`);
		}
	}

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		await proxy?.close();
		await mock?.close();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

main().catch(async (err) => {
	await proxy?.close().catch(() => {});
	await mock?.close().catch(() => {});
	console.error(`legy-mock-proxy: ${err?.message ?? err}`);
	process.exit(1);
});
