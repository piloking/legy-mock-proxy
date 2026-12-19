#!/usr/bin/env node
// legy-mock-proxy CLI.
//
//   legy-mock-proxy ca init [--data-dir ~/.legy-mock-proxy]
//   legy-mock-proxy ca export [--data-dir ~/.legy-mock-proxy] [--out ./ca-export]
//   legy-mock-proxy start [--port 8917] [--connect-port 8918] [--tls-port 8943]
//                   [--host 127.0.0.1] [--preset all-mock|observe|hybrid]
//                   [--config rules.json] [--hook hook.mjs]
//                   [--data-dir ~/.legy-mock-proxy] [--log]
//                   [--accept-qr-certificate] [--force-refresh-once]
//                   [--upstream-insecure] [--capture flows.ndjson]
//                   [--upstream-map host=http://127.0.0.1:PORT,...]
//                     (point upstream at a local mock for self-contained
//                      passthrough/rewrite checks; config JSON may also
//                      carry an "upstreamMap" object)
//                   [--admin-token TOKEN] [--allow 192.168.1.10,...]
//   legy-mock-proxy [--port ...]        (same as start, mock only if --no-proxy)
//
// Default (no subcommand): mock backend only on 127.0.0.1:8917, as before.
// `start` also opens the MITM proxy listeners. Bind LAN only when you mean
// to: --host 0.0.0.0 exposes the proxy to your network.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createLegyMock } from "../src/server.mjs";
import { CertificateAuthority } from "../src/ca.mjs";

const args = process.argv.slice(2);
const get = (name, fallback) => {
	const i = args.indexOf(name);
	return i === -1 ? fallback : args[i + 1];
};
const dataDir = resolve(get("--data-dir", join(homedir(), ".legy-mock-proxy")));

if (args[0] === "ca") {
	const ca = new CertificateAuthority({ dataDir });
	if (args[1] === "init") {
		console.log(`CA ready in ${dataDir}`);
		console.log(`  cert: ${join(dataDir, "ca-cert.pem")}`);
		console.log(`  key:  ${join(dataDir, "ca-key.pem")} (0600, keep private)`);
		console.log(`  android file name: ${ca.subjectHashOld()}.0`);
	} else if (args[1] === "export") {
		const out = resolve(get("--out", join(dataDir, "export")));
		const path = ca.exportAndroid(out);
		console.log(`exported: ${path}`);
		console.log(`also copy ca-cert.pem for curl --cacert: ${join(dataDir, "ca-cert.pem")}`);
	} else {
		console.error("usage: legy-mock-proxy ca init|export");
		process.exit(1);
	}
	process.exit(0);
}

const startProxy = args[0] === "start" || args.includes("--proxy");
const port = Number(get("--port", process.env.PORT ?? "8917"));
const host = get("--host", startProxy ? "0.0.0.0" : "127.0.0.1");

const mock = createLegyMock({
	log: args.includes("--log"),
	acceptQrCertificate: args.includes("--accept-qr-certificate"),
	forceRefreshOnce: args.includes("--force-refresh-once"),
});
await mock.listen(port, startProxy ? "127.0.0.1" : host);
console.log(`legy-mock-proxy backend listening at ${mock.baseUrl}`);
console.log(`  error page (bookmarklet launch): ${mock.baseUrl}/sn`);
console.log(`  admin state:                     ${mock.baseUrl}/__mock__/state`);
console.log(`  inject message:                  POST ${mock.baseUrl}/__mock__/inject-message`);
console.log(`  mock login: QR (PIN ${mock.options.qrPinCode}) / ${mock.options.email} + ${mock.options.password}`);

let proxy;
if (startProxy) {
	const { LegyProxy } = await import("../src/proxy.mjs");
	let rules = get("--preset", "observe");
	const configPath = get("--config");
	if (configPath) rules = JSON.parse(readFileSync(resolve(configPath), "utf8"));
	// Upstream override for self-contained checks: config "upstreamMap"
	// object and/or --upstream-map host=protocol://host:port,... (flag wins).
	const upstreamMap = { ...(typeof rules === "object" ? rules.upstreamMap : undefined) };
	for (const entry of (get("--upstream-map") ?? "").split(",").filter(Boolean)) {
		const eq = entry.indexOf("=");
		const url = new URL(entry.slice(eq + 1));
		upstreamMap[entry.slice(0, eq)] = {
			protocol: url.protocol.replace(":", ""),
			host: url.hostname,
			port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
		};
	}
	let hook;
	const hookPath = get("--hook");
	if (hookPath) hook = await import(resolve(hookPath));
	proxy = new LegyProxy({
		mockPort: mock.port,
		caDataDir: dataDir,
		rules,
		hook,
		log: args.includes("--log"),
		upstreamInsecure: args.includes("--upstream-insecure"),
		upstreamMap,
		capturePath: get("--capture") ? resolve(get("--capture")) : undefined,
		captureBodies: args.includes("--capture-bodies"),
		unmaskTokens: args.includes("--unmask-tokens"),
		adminToken: get("--admin-token", process.env.LEGY_MOCK_ADMIN_TOKEN),
		clientAllowlist: get("--allow")?.split(",").map((s) => s.trim()),
	});
	await proxy.listen({
		connectPort: Number(get("--connect-port", "8918")),
		tlsPort: Number(get("--tls-port", "8943")),
		host,
	});
	console.log(`legy-mock-proxy proxy: CONNECT http://${host}:${proxy.connectPort}  TLS-direct ${host}:${proxy.tlsPort}`);
	console.log(`  preset: ${typeof rules === "string" ? rules : "custom config"}`);
	console.log(`  CA: ${join(dataDir, "ca-cert.pem")} (android: ${proxy.ca.subjectHashOld()}.0)`);
	console.log(`  proxy admin (loopback): http://127.0.0.1:${proxy.connectPort}/__proxy__/health`);
}

const shutdown = async () => {
	await proxy?.close();
	await mock.close();
	process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
