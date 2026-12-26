// CLI config loading: `--config config.js` (JS module, default export is
// the config object; see CONFIG-DESIGN.md) vs `--config rules.json`
// (legacy proxy-rules JSON). Also resolves CLI flag > config > default
// precedence into the concrete mock/proxy settings the bin starts with.
//
// Config shape:
//   {
//     default: "mock" | "legy",          // standard RPC handling
//     defaults: { "square": "legy", "talk.sendMessage": "mock" },
//     typed: true,                       // name-keyed handler args/results
//                                        // (default true; false = fid form)
//     upstream: { protocol, host, port, insecure, timeoutMs },
//     mock: { port, host, qrPinCode, email, password, emailPinCode,
//             log, acceptQrCertificate, forceRefreshOnce },
//     proxy: { preset, rules, defaultAction, host, connectPort, tlsPort,
//              hook, allow, capture, captureBodies, captureThriftDir,
//              unmaskTokens, adminToken, upstreamMap, upstreamInsecure,
//              dataDir },
//     setup(mock) { /* may be async; runs before listen */ },
//   }
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PRESETS } from "./rules.mjs";

/** @typedef {"mock" | "legy"} DefaultMode */
/** @typedef {object} MockConfigSection
 * @property {number} [port]
 * @property {string} [host]
 * @property {string} [qrPinCode]
 * @property {string} [email]
 * @property {string} [password]
 * @property {string} [emailPinCode]
 * @property {boolean} [log]
 * @property {boolean} [acceptQrCertificate]
 * @property {boolean} [forceRefreshOnce]
 * @property {boolean} [typed] fallback for the top-level typed key
 */
/** @typedef {object} ProxyConfigSection
 * @property {string} [preset]
 * @property {any[]} [rules]
 * @property {string} [defaultAction]
 * @property {string} [host]
 * @property {number} [connectPort]
 * @property {number} [tlsPort]
 * @property {{ onRequest?: (ctx: any) => any, onResponse?: (ctx: any) => any,
 *   onSync?: (ctx: any) => any, onPushFrame?: (ctx: any) => any }} [hook]
 *   onSync/onPushFrame rewrite upstream-bound /PUSH/ streams
 * @property {string[] | string} [allow]
 * @property {string} [capture]
 * @property {boolean} [captureBodies]
 * @property {string} [captureThriftDir] per-RPC decoded thrift JSON
 *   capture directory (created when missing)
 * @property {boolean} [unmaskTokens]
 * @property {string} [adminToken]
 * @property {Record<string, any>} [upstreamMap]
 * @property {boolean} [upstreamInsecure]
 * @property {string} [dataDir]
 * @property {boolean} [log] not in the design's proxy section; accepted
 *   as an extra so proxy logging can be set without mock.log
 */
/** @typedef {object} LegyMockProxyConfig
 * @property {DefaultMode} [default]
 * @property {Record<string, DefaultMode>} [defaults]
 * @property {boolean} [typed] name-keyed handler args/results
 *   (default true; false keeps the fid-keyed form)
 * @property {{ protocol?: string, host?: string, port?: number,
 *   insecure?: boolean, timeoutMs?: number }} [upstream]
 * @property {MockConfigSection | false | null} [mock]
 * @property {ProxyConfigSection | false | null} [proxy]
 * @property {(mock: any) => any} [setup]
 */
/** @typedef {{ kind: "js", path: string, config: LegyMockProxyConfig }
 *   | { kind: "json", path: string, rules: Record<string, any> }} LoadedConfig */
/** @typedef {object} CliFlags raw flag values as parsed by the bin
 * @property {boolean} start `start` subcommand given
 * @property {boolean} proxy `--proxy` given
 * @property {boolean} noProxy `--no-proxy` given
 * @property {string} [port]
 * @property {string} [host]
 * @property {string} [preset]
 * @property {string} [connectPort]
 * @property {string} [tlsPort]
 * @property {string} [dataDir]
 * @property {string} [capture]
 * @property {string} [captureThriftDir]
 * @property {string} [adminToken]
 * @property {string} [allow]
 * @property {string} [upstreamMap]
 * @property {boolean} log
 * @property {boolean} acceptQrCertificate
 * @property {boolean} forceRefreshOnce
 * @property {boolean} upstreamInsecure
 * @property {boolean} captureBodies
 * @property {boolean} unmaskTokens
 */

/** @param {any} value @returns {boolean} */
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {any} value @returns {string} */
function describe(value) {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	return typeof value;
}

/**
 * Load a `--config` file, branching on its extension: `.js`/`.mjs`
 * (`.cjs` too) are imported as a module whose default export is the
 * config object; `.json` is the legacy proxy-rules JSON. The path is
 * resolved relative to `cwd`.
 * @param {string} configPath
 * @param {string} [cwd]
 * @returns {Promise<LoadedConfig>}
 */
export async function loadConfigFile(configPath, cwd = process.cwd()) {
	const path = resolve(cwd, configPath);
	const ext = extname(path).toLowerCase();
	if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		let mod;
		try {
			mod = await import(pathToFileURL(path).href);
		} catch (err) {
			const message = /** @type {Error} */ (err).message;
			// A .js config with ESM syntax outside a "type": "module"
			// package fails to parse; point at the two fixes.
			const hint =
				ext === ".js" && /import statement|export|require is not defined/.test(message)
					? ' (hint: rename to .mjs, or add "type": "module" to the nearest package.json, for ESM config syntax)'
					: "";
			throw new Error(`failed to load config ${path}: ${message}${hint}`, { cause: err });
		}
		if (!("default" in mod) || mod.default === undefined) {
			throw new Error(
				`config ${path} has no default export; export the config object as ` +
					"`export default defineConfig({ ... })` (or a plain object)",
			);
		}
		if (!isObject(mod.default)) {
			throw new Error(
				`config ${path}: default export must be a config object, got ${describe(mod.default)}`,
			);
		}
		validateConfig(mod.default, path);
		return { kind: "js", path, config: mod.default };
	}
	if (ext === ".json") {
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch (err) {
			throw new Error(`failed to load config ${path}: ${/** @type {Error} */ (err).message}`, { cause: err });
		}
		if (!isObject(parsed)) {
			throw new Error(`config ${path}: rules JSON must be an object, got ${describe(parsed)}`);
		}
		return { kind: "json", path, rules: parsed };
	}
	throw new Error(
		`unsupported --config extension "${ext || "(none)"}" for ${path}; ` +
			"use a .js/.mjs config module or a .json rules file",
	);
}

/** @param {LegyMockProxyConfig} config @param {string} path */
function validateConfig(config, path) {
	/** @param {string} message @returns {never} */
	const fail = (message) => {
		throw new Error(`invalid config ${path}: ${message}`);
	};
	if (config.default !== undefined && config.default !== "mock" && config.default !== "legy") {
		fail(`default must be "mock" or "legy", got ${JSON.stringify(config.default)}`);
	}
	if (config.defaults !== undefined) {
		if (!isObject(config.defaults)) fail(`defaults must be an object, got ${describe(config.defaults)}`);
		for (const [key, value] of Object.entries(config.defaults)) {
			if (value !== "mock" && value !== "legy") {
				fail(`defaults[${JSON.stringify(key)}] must be "mock" or "legy", got ${JSON.stringify(value)}`);
			}
		}
	}
	if (config.typed !== undefined && typeof config.typed !== "boolean") {
		fail(`typed must be a boolean, got ${JSON.stringify(config.typed)}`);
	}
	if (config.upstream !== undefined && !isObject(config.upstream)) {
		fail(`upstream must be an object, got ${describe(config.upstream)}`);
	}
	for (const section of ["mock", "proxy"]) {
		const value = config[section];
		if (value !== undefined && value !== null && value !== false && !isObject(value)) {
			fail(`${section} must be an object, got ${describe(value)}`);
		}
	}
	if (config.setup !== undefined && typeof config.setup !== "function") {
		fail(`setup must be a function, got ${describe(config.setup)}`);
	}
	const mock = /** @type {MockConfigSection} */ (isObject(config.mock) ? config.mock : {});
	for (const key of ["host", "qrPinCode", "email", "password", "emailPinCode"]) {
		if (mock[key] !== undefined && typeof mock[key] !== "string") fail(`mock.${key} must be a string`);
	}
	for (const key of ["log", "acceptQrCertificate", "forceRefreshOnce", "typed"]) {
		if (mock[key] !== undefined && typeof mock[key] !== "boolean") fail(`mock.${key} must be a boolean`);
	}
	const proxy = /** @type {ProxyConfigSection} */ (isObject(config.proxy) ? config.proxy : {});
	for (const key of ["preset", "defaultAction", "host", "capture", "captureThriftDir", "adminToken", "dataDir"]) {
		if (proxy[key] !== undefined && typeof proxy[key] !== "string") fail(`proxy.${key} must be a string`);
	}
	for (const key of ["captureBodies", "unmaskTokens", "upstreamInsecure", "log"]) {
		if (proxy[key] !== undefined && typeof proxy[key] !== "boolean") fail(`proxy.${key} must be a boolean`);
	}
	if (proxy.rules !== undefined && !Array.isArray(proxy.rules)) fail("proxy.rules must be an array");
	if (proxy.hook !== undefined && !isObject(proxy.hook)) {
		fail("proxy.hook must be an object { onRequest, onResponse, onSync, onPushFrame }");
	}
	for (const key of ["onRequest", "onResponse", "onSync", "onPushFrame"]) {
		if (proxy.hook?.[key] !== undefined && typeof proxy.hook[key] !== "function") {
			fail(`proxy.hook.${key} must be a function`);
		}
	}
	if (proxy.upstreamMap !== undefined && !isObject(proxy.upstreamMap)) fail("proxy.upstreamMap must be an object");
	if (
		proxy.allow !== undefined &&
		typeof proxy.allow !== "string" &&
		!(Array.isArray(proxy.allow) && proxy.allow.every((entry) => typeof entry === "string"))
	) {
		fail("proxy.allow must be an array of IP strings");
	}
}

/** @param {string | number | undefined} value @param {string} label @returns {number | undefined} */
function portValue(value, label) {
	if (value === undefined || value === "") return undefined;
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`invalid ${label}: ${JSON.stringify(value)} (expected a port number 0-65535)`);
	}
	return port;
}

/**
 * Build the LegyProxy `rules` argument plus its log label.
 * - JS config: rules/defaultAction present -> rule object, with the
 *   preset's rules appended after the config's (first match wins, so
 *   config rules take precedence) and the preset's defaultAction used
 *   when the config does not set one. Preset only -> preset name.
 * - Legacy rules JSON without a CLI --preset: passed through untouched,
 *   exactly as before. A CLI --preset overrides the JSON's preset field
 *   (config rules/defaultAction are kept, preset rules appended).
 * @param {{ preset?: string, rules?: any[], defaultAction?: string } | null} section
 *   proxy section (JS config) or rules JSON object; null = no config
 * @param {string | undefined} cliPreset
 * @param {boolean} legacyJson
 * @returns {{ rules: string | Record<string, any>, presetLabel: string }}
 */
function buildRules(section, cliPreset, legacyJson) {
	if (legacyJson && section && cliPreset === undefined) {
		return { rules: section, presetLabel: "custom config" };
	}
	const preset = cliPreset ?? section?.preset;
	if (preset !== undefined && !PRESETS[preset]) {
		throw new Error(`unknown preset: ${preset} (expected one of ${Object.keys(PRESETS).join(", ")})`);
	}
	const hasRules = section?.rules !== undefined || section?.defaultAction !== undefined;
	if (!hasRules) {
		const name = preset ?? "observe";
		return { rules: name, presetLabel: name };
	}
	const presetDef = preset ? PRESETS[preset] : undefined;
	return {
		rules: {
			...(preset ? { preset } : {}),
			defaultAction: section?.defaultAction ?? presetDef?.defaultAction ?? "passthrough",
			rules: [...(section?.rules ?? []), ...(presetDef ? structuredClone(presetDef.rules) : [])],
		},
		presetLabel: preset ? `${preset} + custom rules` : "custom config",
	};
}

/** @param {string | undefined} flag `--upstream-map host=protocol://host:port,...`
 * @returns {Record<string, any>} */
function parseUpstreamMapFlag(flag) {
	/** @type {Record<string, any>} */
	const map = {};
	for (const entry of (flag ?? "").split(",").filter(Boolean)) {
		const eq = entry.indexOf("=");
		if (eq <= 0) throw new Error(`invalid --upstream-map entry ${JSON.stringify(entry)} (expected host=protocol://host:port)`);
		let url;
		try {
			url = new URL(entry.slice(eq + 1));
		} catch {
			throw new Error(`invalid --upstream-map entry ${JSON.stringify(entry)} (expected host=protocol://host:port)`);
		}
		map[entry.slice(0, eq)] = {
			protocol: url.protocol.replace(":", ""),
			host: url.hostname,
			port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
		};
	}
	return map;
}

/**
 * Resolve CLI flags + loaded config + defaults into startup settings.
 * Precedence per setting: CLI flag > config > environment (PORT /
 * LEGY_MOCK_ADMIN_TOKEN, as before) > built-in default. Boolean CLI
 * flags are presence-only, so they OR with the config value.
 *
 * Hosts: config mock.host / proxy.host are respected individually.
 * A CLI --host binds the proxy when the proxy runs and the mock when it
 * does not; with the proxy running the mock backend stays on loopback
 * (the proxy forwards to 127.0.0.1:mockPort), as before. Without any
 * host setting: mock 127.0.0.1, proxy 0.0.0.0.
 *
 * @param {object} input
 * @param {LoadedConfig | null} input.loaded
 * @param {CliFlags} input.flags
 * @param {Record<string, string | undefined>} [input.env]
 * @param {string} [input.cwd]
 * @param {string} input.defaultDataDir
 */
export function resolveSettings({ loaded, flags, env = {}, cwd = process.cwd(), defaultDataDir }) {
	const config = loaded?.kind === "js" ? loaded.config : null;
	const mockCfg = /** @type {MockConfigSection} */ (config && isObject(config.mock) ? config.mock : {});
	const proxyCfg = /** @type {ProxyConfigSection | null} */ (config && isObject(config.proxy) ? config.proxy : null);
	const rulesJson = loaded?.kind === "json" ? loaded.rules : null;

	// Proxy runs on `start` / `--proxy`, or when a JS config carries a
	// proxy section; `--no-proxy` suppresses it in every case. A rules
	// JSON has no proxy section, so it behaves as before.
	const wouldStartProxy = flags.start || flags.proxy || proxyCfg !== null;
	const startProxy = wouldStartProxy && !flags.noProxy;

	const mockPort =
		portValue(flags.port, "--port") ??
		portValue(mockCfg.port, "mock.port") ??
		portValue(env.PORT, "PORT") ??
		8917;
	// A CLI --host wins over config mock.host: it binds the mock in
	// mock-only mode, and the proxy (below) when the proxy runs, with
	// the mock backend staying on loopback in that case (as before).
	// Without --host, config mock.host is respected individually.
	const mockHost = flags.host
		? startProxy
			? "127.0.0.1"
			: flags.host
		: (mockCfg.host ?? "127.0.0.1");

	/** @type {Record<string, any>} options for createLegyMock */
	const mockOptions = {
		...(mockCfg.qrPinCode !== undefined ? { qrPinCode: mockCfg.qrPinCode } : {}),
		...(mockCfg.email !== undefined ? { email: mockCfg.email } : {}),
		...(mockCfg.password !== undefined ? { password: mockCfg.password } : {}),
		...(mockCfg.emailPinCode !== undefined ? { emailPinCode: mockCfg.emailPinCode } : {}),
		acceptQrCertificate: flags.acceptQrCertificate || (mockCfg.acceptQrCertificate ?? false),
		forceRefreshOnce: flags.forceRefreshOnce || (mockCfg.forceRefreshOnce ?? false),
		log: flags.log || (mockCfg.log ?? false),
		...(config?.default !== undefined ? { default: config.default } : {}),
		...(config?.defaults !== undefined ? { defaults: config.defaults } : {}),
		...((config?.typed ?? mockCfg.typed) !== undefined
			? { typed: config?.typed ?? mockCfg.typed }
			: {}),
		...(config?.upstream !== undefined ? { upstream: config.upstream } : {}),
	};

	let proxy = null;
	if (startProxy) {
		const section = proxyCfg ?? rulesJson;
		const { rules, presetLabel } = buildRules(section, flags.preset, rulesJson !== null);
		const allow =
			flags.allow !== undefined
				? flags.allow.split(",").map((entry) => entry.trim()).filter(Boolean)
				: typeof proxyCfg?.allow === "string"
					? proxyCfg.allow.split(",").map((entry) => entry.trim()).filter(Boolean)
					: proxyCfg?.allow;
		const capture = flags.capture ?? proxyCfg?.capture;
		const captureThriftDir = flags.captureThriftDir ?? proxyCfg?.captureThriftDir;
		proxy = {
			host: flags.host ?? proxyCfg?.host ?? "0.0.0.0",
			connectPort:
				portValue(flags.connectPort, "--connect-port") ??
				portValue(proxyCfg?.connectPort, "proxy.connectPort") ??
				8918,
			tlsPort:
				portValue(flags.tlsPort, "--tls-port") ??
				portValue(proxyCfg?.tlsPort, "proxy.tlsPort") ??
				8943,
			rules,
			presetLabel,
			// Config hook object; a --hook file (loaded by the bin) wins.
			hook: proxyCfg?.hook,
			upstreamMap: {
				...(proxyCfg?.upstreamMap ?? rulesJson?.upstreamMap ?? {}),
				...parseUpstreamMapFlag(flags.upstreamMap),
			},
			upstreamInsecure: flags.upstreamInsecure || (proxyCfg?.upstreamInsecure ?? false),
			capturePath: capture ? resolve(cwd, capture) : undefined,
			captureBodies: flags.captureBodies || (proxyCfg?.captureBodies ?? false),
			captureThriftDir: captureThriftDir ? resolve(cwd, captureThriftDir) : undefined,
			unmaskTokens: flags.unmaskTokens || (proxyCfg?.unmaskTokens ?? false),
			adminToken: flags.adminToken ?? proxyCfg?.adminToken ?? env.LEGY_MOCK_ADMIN_TOKEN,
			clientAllowlist: allow,
			log: flags.log || (proxyCfg?.log ?? false) || (mockCfg.log ?? false),
			dataDir: resolve(cwd, flags.dataDir ?? proxyCfg?.dataDir ?? defaultDataDir),
		};
	}

	return {
		configPath: loaded?.path ?? null,
		configKind: loaded?.kind ?? null,
		defaultMode: config?.default ?? "mock",
		defaults: config?.defaults,
		typed: config?.typed ?? mockCfg.typed ?? true,
		setup: config?.setup,
		startProxy,
		proxySuppressed: wouldStartProxy && flags.noProxy,
		mockPort,
		mockHost: mockHost,
		// The proxy forwards mock-bound flows to 127.0.0.1:mockPort, so a
		// specific non-loopback mock.host would make them unreachable.
		mockHostWarning:
			startProxy &&
			!["127.0.0.1", "::1", "0.0.0.0", "::", "localhost"].includes(mockHost),
		mockOptions,
		proxy,
	};
}
