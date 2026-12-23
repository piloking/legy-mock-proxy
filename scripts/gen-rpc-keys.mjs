// Generate types/rpc-keys.d.ts (known "service.method" handler keys)
// from src/server.mjs. Run: npm run gen:rpc-keys
//
// How a method gets its service (the handler key is decided by the
// request path at runtime, so this is a static approximation whose
// only job is editor completion; unknown keys stay allowed via
// `(string & {})` in RpcKey):
//
// 1. The per-service dispatch functions in server.mjs: #rpc (the
//    pre-auth switch: QR / email login / token refresh) -> auth,
//    #talkRpc -> talk, #squareRpc -> square, #shopRpc -> shop,
//    #channelRpc -> channel, #squareBotRpc -> bot, #liffRpc -> liff.
//    Method names are the `case "name"` labels plus `name === "x"` /
//    `name !== "x"` guards (channel/bot/liff dispatch that way).
// 2. The routing sets SQUARE_METHODS / CHANNEL_METHODS / BOT_METHODS /
//    SHOP_METHODS, as a cross-check for uniquely-named methods.
// 3. OVERRIDES below for methods whose implementing function does not
//    match the path(s) clients actually call them on.
//
// compact (/CA5, /ECA5) has no thrift method name (plain compact
// message send, not dispatched through #rpc), so it contributes no
// keys; "compact.*" remains usable as a plain string key.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(root, "src", "server.mjs");
const outPath = join(root, "types", "rpc-keys.d.ts");
const source = readFileSync(sourcePath, "utf8");

// Service order in the generated union (design table order).
const SERVICES = [
	"talk",
	"square",
	"sync",
	"poll",
	"channel",
	"shop",
	"bot",
	"liff",
	"auth",
	"compact",
];

// Dispatch function name -> service. Matched by substring so a rename
// like #talkRpc -> #builtinTalkRpc still resolves; #rpc itself is the
// pre-auth switch, hence auth. Functions not matching any entry are
// reported as unassigned instead of silently dropped.
const FUNCTION_SERVICES = [
	[/squareBot/i, "bot"],
	[/square/i, "square"],
	[/channel/i, "channel"],
	[/shop/i, "shop"],
	[/liff/i, "liff"],
	[/talk/i, "talk"],
	[/^rpc$/, "auth"],
];

// Routing sets in server.mjs -> service.
const SET_SERVICES = {
	SQUARE_METHODS: "square",
	CHANNEL_METHODS: "channel",
	BOT_METHODS: "bot",
	SHOP_METHODS: "shop",
};

// method -> services, replacing whatever extraction found. Only for
// methods whose call path differs from their implementing function:
// - registerE2EEPublicKey sits in the pre-auth switch but delegates to
//   the Talk implementation and is called on /S4.
// - sync is implemented in #talkRpc but called on /SYNC4 (and /S4).
// - fetchOperations is implemented in #talkRpc but polled on /P4
//   (and callable on /S4).
const OVERRIDES = {
	registerE2EEPublicKey: ["talk"],
	sync: ["talk", "sync"],
	fetchOperations: ["talk", "poll"],
	// Routed by a `name === "issueLiffView"` check inside #rpc, but
	// implemented in #liffRpc and called on /LIFF1.
	issueLiffView: ["liff"],
};

// *Rpc functions that mention method names without dispatching them:
// #rpcLogSummary only picks log fields, #dispatchRpc is the handler
// chain entry (comparisons there are not implementations).
const NON_DISPATCH_FUNCTIONS = new Set(["rpcLogSummary", "dispatchRpc"]);

/** Split the class body into per-method chunks. Class methods sit at
 * one tab of indentation; nested switches/cases are deeper. */
function classMethods(src) {
	const re = /^\t(?:async\s+)?(#?[A-Za-z_$][\w$]*)\s*\(/gm;
	const starts = [];
	for (let m; (m = re.exec(src)); ) starts.push({ name: m[1], index: m.index });
	return starts.map((s, i) => ({
		name: s.name,
		body: src.slice(s.index, starts[i + 1]?.index ?? src.length),
	}));
}

/** Method names dispatched on inside one function body, in source
 * order: switch case labels and `name ===/!== "x"` guards. */
function dispatchedNames(body) {
	const names = [];
	const re = /\bcase\s+"([A-Za-z][\w]*)"\s*:|\bname\s*(?:===|!==)\s*"([A-Za-z][\w]*)"/g;
	for (let m; (m = re.exec(body)); ) names.push(m[1] ?? m[2]);
	return names;
}

/** String literals inside a `const NAME = new Set([...])` literal. */
function setMembers(src, setName) {
	const m = src.match(new RegExp(`const ${setName} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
	if (!m) return [];
	return [...m[1].matchAll(/"([A-Za-z][\w]*)"/g)].map((x) => x[1]);
}

// service -> method names in first-seen order (deduped).
const byService = new Map(SERVICES.map((s) => [s, []]));
const seen = new Set();
function add(service, method) {
	const key = `${service}.${method}`;
	if (seen.has(key)) return;
	seen.add(key);
	byService.get(service).push(method);
}

const foundMethods = new Set();
const placedOverrides = new Set();
const unassigned = [];
for (const { name, body } of classMethods(source)) {
	const bare = name.replace(/^#/, "");
	if (NON_DISPATCH_FUNCTIONS.has(bare)) continue;
	const service = FUNCTION_SERVICES.find(([re]) => re.test(bare))?.[1];
	const names = dispatchedNames(body);
	if (!service) {
		// Only warn about functions that look like RPC dispatch, so
		// ordinary helpers with a stray case/name check stay quiet.
		if (/rpc/i.test(bare) && names.length > 0) unassigned.push({ name, names });
		continue;
	}
	for (const method of names) {
		foundMethods.add(method);
		const override = OVERRIDES[method];
		if (!override) {
			add(service, method);
		} else if (override.includes(service) && !placedOverrides.has(method)) {
			// Place override keys at their implementing position.
			placedOverrides.add(method);
			for (const s of override) add(s, method);
		}
	}
}
for (const [setName, service] of Object.entries(SET_SERVICES)) {
	for (const method of setMembers(source, setName)) {
		foundMethods.add(method);
		if (!(method in OVERRIDES)) add(service, method);
	}
}
for (const [method, services] of Object.entries(OVERRIDES)) {
	if (!foundMethods.has(method)) {
		console.error(`warning: override method "${method}" not found in src/server.mjs; skipped`);
		continue;
	}
	for (const service of services) add(service, method);
}
for (const { name, names } of unassigned) {
	console.error(
		`warning: ${name} dispatches ${names.length} method(s) but maps to no service; ` +
			`add it to FUNCTION_SERVICES in scripts/gen-rpc-keys.mjs: ${names.join(", ")}`,
	);
}

const keys = SERVICES.flatMap((s) => byService.get(s).map((m) => `${s}.${m}`));
if (keys.length === 0) {
	console.error("error: no RPC keys extracted from src/server.mjs; refusing to write");
	process.exit(1);
}

const lines = [
	"// GENERATED by scripts/gen-rpc-keys.mjs from src/server.mjs — do not edit.",
	"// Regenerate with: npm run gen:rpc-keys",
	"//",
	"// Known \"service.method\" handler keys for mock.on(). The service is",
	"// decided by the request path at runtime; this list is the static",
	"// approximation used for editor completion (see the generator for",
	"// the assignment rules). Unknown keys are still accepted: RpcKey",
	"// includes `(string & {})`.",
	"",
	"/** RPC service names, by request path (see CONFIG-DESIGN.md). */",
	`export type RpcService = ${SERVICES.map((s) => `"${s}"`).join(" | ")};`,
	"",
	"/** Handler keys with a built-in mock implementation, plus wildcards. */",
	"export type KnownRpcKey =",
	...keys.map((k) => `\t| "${k}"`),
	'\t| `${RpcService}.*`',
	'\t| "*";',
	"",
	"/** Any handler key: known keys complete in editors, others pass. */",
	"export type RpcKey = KnownRpcKey | (string & {});",
	"",
];
writeFileSync(outPath, lines.join("\n"));

const counts = SERVICES.filter((s) => byService.get(s).length > 0)
	.map((s) => `${s}=${byService.get(s).length}`)
	.join(" ");
console.log(`wrote types/rpc-keys.d.ts: ${keys.length} keys (${counts})`);
