// Generate src/thrift-schema.mjs + types/rpc-typed.d.ts for the typed
// thrift conversion (TYPED-THRIFT-DESIGN.md). Run: npm run gen:thrift-schema
//
// Inputs (development-time only; the generated files are committed and
// the runtime stays dependency-free):
//   1. @evex-dev/linejs-types (devDependency) ./thrift: the runtime
//      `Thrift` metadata object (struct field lists + enum tables).
//   2. A linejs checkout (LINEJS_DIR, default ../linejs next to this
//      repo): scripts/services/endpoints.json + the static wiring in
//      packages/linejs/base/service/*/mod.ts, i.e. which
//      (requestPath, wireMethod) calls which LINEStruct.<key>_args.
//   3. src/handlers.mjs serviceForPath(), so the map keys are exactly
//      the handler keys the runtime computes from a request path
//      (known services talk/square/... plus the mechanical first
//      segment name for everything else, e.g. /EXT/... -> "ext").
//
// Schema scope: every *_args / *_result struct plus the closure of
// struct/enum names reachable from them. Known dirt in the source is
// cleaned here and reported on stdout:
//   - *_args contaminated with result fields (fid 0 "success" /
//     fid 1 "e") have those fields dropped;
//   - duplicate fids inside one struct keep the first field only;
//   - abnormal fields (no type/struct/list/set/map, or a map `key`
//     with no value type) and references to names missing from the
//     schema are kept verbatim; the converter passes them through.
//
// The (mockService.method -> schema key) map is the composition of
// the linejs wiring with serviceForPath(). Two paths landing on the
// same handler key with different schema keys is a collision: the
// generator refuses to write unless OVERRIDES below resolves it.
// OVERRIDES also adds handler keys the mock dispatches but linejs
// does not wire that way (dual-path methods, mock-only methods).
// Methods with no *_args in the schema at all (QR login, getContact,
// ...) get no entry and stay in fid form at runtime.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Thrift } from "@evex-dev/linejs-types/thrift";
import { SERVICE_PATHS, serviceForPath } from "../src/handlers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const linejsDir = process.env.LINEJS_DIR ?? join(root, "..", "linejs");
const typesPkgDir = join(root, "node_modules", "@evex-dev", "linejs-types");

// Handler key -> schema key base name (without _args/_result), for
// keys the linejs wiring does not produce. Each entry is validated
// against the schema; an entry that disagrees with an extracted
// wiring entry wins and is reported.
const OVERRIDES = {
	// Implemented by the mock on /S4; linejs wires sync on /SYNC4
	// only (gen-rpc-keys.mjs OVERRIDES has the same dual placement).
	"talk.sync": "sync",
	// Polled on /P4 by real clients; linejs wires it on /S4.
	"poll.fetchOperations": "fetchOperations",
	// linejs sends raw [] args without LINEStruct; schema exists.
	"talk.noop": "noop",
	// Mock-implemented, schema exists, not wired in linejs services.
	"talk.getUserFriendIds": "getUserFriendIds",
	"talk.getContactsV3": "getContactsV3",
	// linejs sends a hand-built NestedArray; schema exists.
	"liff.issueLiffView": "issueLiffView",
	// Same: Relation addFriendByMid is hand-built in linejs, so the
	// wiring extraction misses it; schema exists. (Its sibling
	// findContactBySearchIdOrTicketV3 has no *_args in
	// linejs-types at all and stays in fid form.)
	"re4.addFriendByMid": "addFriendByMid",
};

const warnings = [];
const warn = (msg) => warnings.push(msg);

// ---------- 1. schema extraction + cleaning ----------

const isStruct = (v) => Array.isArray(v);
const allNames = Object.keys(Thrift);
const argsNames = allNames.filter((n) => n.endsWith("_args"));
const resultNames = allNames.filter((n) => n.endsWith("_result"));

const cleaned = {
	argsContamination: [], // "struct.field" dropped
	fidDuplicates: [],
	abnormalFields: [],
};

function cleanFields(name, fields) {
	const out = [];
	const seenFids = new Set();
	for (const field of fields) {
		if (
			name.endsWith("_args") &&
			((field.fid === 0 && field.name === "success") ||
				(field.fid === 1 && field.name === "e"))
		) {
			cleaned.argsContamination.push(`${name}.${field.name}`);
			continue;
		}
		if (seenFids.has(field.fid)) {
			cleaned.fidDuplicates.push(`${name}.${field.name} (fid ${field.fid})`);
			continue;
		}
		seenFids.add(field.fid);
		const kinds = ["type", "struct", "list", "set", "map"].filter(
			(k) => k in field,
		);
		if (kinds.length !== 1) {
			cleaned.abnormalFields.push(`${name}.${field.name}`);
		}
		out.push(field);
	}
	return out;
}

// Closure from every *_args / *_result root over string references in
// struct/list/set/map positions. Missing reference targets are kept
// as-is in the fields and counted, not followed.
const reachable = new Set([...argsNames, ...resultNames]);
const queue = [...reachable];
const missingRefs = new Set();
let missingRefFields = 0;
while (queue.length > 0) {
	const name = queue.pop();
	const value = Thrift[name];
	if (!isStruct(value)) continue;
	for (const field of value) {
		for (const prop of ["struct", "list", "set", "map"]) {
			const ref = field[prop];
			if (typeof ref !== "string") continue;
			if (ref in Thrift) {
				if (!reachable.has(ref)) {
					reachable.add(ref);
					queue.push(ref);
				}
			} else {
				missingRefs.add(ref);
				missingRefFields++;
			}
		}
	}
}

const schema = {}; // struct name -> cleaned field list
const enums = {}; // enum name -> { valueString: "NAME" }
for (const name of [...reachable].sort()) {
	if (isStruct(Thrift[name])) schema[name] = cleanFields(name, Thrift[name]);
	else enums[name] = Thrift[name];
}

// ---------- 2. linejs wiring extraction ----------

/** Index of the paren matching src[open] (which must be "("), skipping
 * string literals. -1 if unbalanced. */
function matchParen(src, open) {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const c = src[i];
		if (c === '"' || c === "'" || c === "`") {
			i++;
			while (i < src.length && src[i] !== c) {
				if (src[i] === "\\") i++;
				i++;
			}
		} else if (c === "(") depth++;
		else if (c === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Split the argument list starting at src[start] (just after a comma)
 * into top-level argument strings, stopping at the closing paren. */
function splitArgs(src, start, max) {
	const parts = [];
	let depth = 0;
	let cur = "";
	for (let i = start; i < src.length && parts.length < max; i++) {
		const c = src[i];
		if (c === '"' || c === "'" || c === "`") {
			cur += c;
			i++;
			while (i < src.length && src[i] !== c) {
				if (src[i] === "\\") cur += src[i++];
				cur += src[i++];
			}
			cur += src[i] ?? "";
			continue;
		}
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) {
			if (depth === 0) break;
			depth--;
		}
		if (c === "," && depth === 0) {
			parts.push(cur);
			cur = "";
		} else cur += c;
	}
	if (cur.trim() !== "") parts.push(cur);
	return parts;
}

/** requestPath argument of a request.request(...) call: given the
 * source just after the wire-method string literal, the call shape is
 * (args, "method", protocol, bool, path, ...). Returns the path
 * string, resolving this.requestPath to the service's base path. */
function callPath(src, afterMethod, basePath, where) {
	const parts = splitArgs(src, afterMethod, 3);
	const pathArg = (parts[2] ?? "").trim();
	if (pathArg === "this.requestPath") return basePath;
	const literal = pathArg.match(/^"([^"]+)"$/);
	if (literal) return literal[1];
	warn(`${where}: unrecognized requestPath argument ${JSON.stringify(pathArg)}; skipped`);
	return null;
}

const serviceDir = join(linejsDir, "packages", "linejs", "base", "service");
if (!existsSync(serviceDir)) {
	console.error(
		`error: linejs checkout not found at ${linejsDir} (set LINEJS_DIR)`,
	);
	process.exit(1);
}

// (path, method) -> schema key base name
const wiring = new Map();
function addWiring(path, method, key, where) {
	if (!path) return;
	const id = `${path} ${method}`;
	const prev = wiring.get(id);
	if (prev && prev !== key) {
		console.error(
			`error: wiring collision at ${id}: ${prev} vs ${key} (${where})`,
		);
		process.exit(1);
	}
	wiring.set(id, key);
}

for (const entry of readdirSync(serviceDir, { withFileTypes: true })) {
	if (!entry.isDirectory()) continue;
	const modPath = join(serviceDir, entry.name, "mod.ts");
	if (!existsSync(modPath)) continue;
	const src = readFileSync(modPath, "utf8");
	const basePath = src.match(/requestPath = "([^"]+)";/)?.[1] ?? null;

	// const message = LINEStruct.sendMessage_args({...}) style: the
	// request call then passes the variable, not the LINEStruct call.
	const assignments = new Map();
	for (const m of src.matchAll(
		/const\s+([A-Za-z_$][\w$]*)\s*=\s*LINEStruct\.(\w+)_args\(/g,
	)) {
		assignments.set(m[1], m[2]);
	}

	for (const m of src.matchAll(/LINEStruct\.(\w+)_args\(/g)) {
		const key = m[1];
		const close = matchParen(src, m.index + m[0].length - 1);
		if (close < 0) {
			warn(`${entry.name}/mod.ts: unbalanced LINEStruct.${key}_args call`);
			continue;
		}
		const rest = src.slice(close + 1);
		const wm = rest.match(/^\s*,\s*"([^"]+)"\s*,/);
		if (!wm) continue; // assignment form; handled via identifier below
		const path = callPath(
			src,
			close + 1 + wm[0].length,
			basePath,
			`${entry.name}/mod.ts ${key}`,
		);
		addWiring(path, wm[1], key, `${entry.name}/mod.ts`);
	}

	for (const m of src.matchAll(
		/request\.request\(\s*([A-Za-z_$][\w$]*)\s*,\s*"([^"]+)"\s*,/g,
	)) {
		const key = assignments.get(m[1]);
		if (!key) continue;
		const path = callPath(
			src,
			m.index + m[0].length,
			basePath,
			`${entry.name}/mod.ts ${key}`,
		);
		addWiring(path, m[2], key, `${entry.name}/mod.ts`);
	}
}

// endpoints.json cross-check: every explicitly listed method should
// have been found in the wiring above.
const endpointsPath = join(linejsDir, "scripts", "services", "endpoints.json");
if (existsSync(endpointsPath)) {
	const endpoints = JSON.parse(readFileSync(endpointsPath, "utf8"));
	for (const [service, def] of Object.entries(endpoints)) {
		for (const method of def.methods ?? []) {
			if (!wiring.has(`${def.endpoint} ${method}`)) {
				warn(
					`endpoints.json: ${service} ${def.endpoint} ${method} not found in service wiring`,
				);
			}
		}
	}
} else {
	warn(`endpoints.json not found at ${endpointsPath}; cross-check skipped`);
}

// ---------- 3. compose with mock services ----------

// handler key -> schema key base name
const rpcMap = new Map();
const collisions = [];
for (const [id, key] of wiring) {
	const sep = id.indexOf(" ");
	const path = id.slice(0, sep);
	const method = id.slice(sep + 1);
	const handlerKey = `${serviceForPath(path)}.${method}`;
	const prev = rpcMap.get(handlerKey);
	if (prev && prev !== key) {
		collisions.push(`${handlerKey}: ${prev} vs ${key} (from ${path})`);
	} else {
		rpcMap.set(handlerKey, key);
	}
}
for (const [handlerKey, key] of Object.entries(OVERRIDES)) {
	const prev = rpcMap.get(handlerKey);
	if (prev && prev !== key) {
		warn(`override ${handlerKey}: ${key} replaces wired ${prev}`);
		// An override resolving a collision removes it from the list.
		for (let i = collisions.length - 1; i >= 0; i--) {
			if (collisions[i].startsWith(`${handlerKey}:`)) collisions.splice(i, 1);
		}
	}
	rpcMap.set(handlerKey, key);
}
if (collisions.length > 0) {
	console.error(
		"error: handler-key collisions with different schema keys;\n" +
			"resolve them in OVERRIDES (scripts/gen-thrift-schema.mjs):\n" +
			collisions.map((c) => `  ${c}`).join("\n"),
	);
	process.exit(1);
}

// Every mapped key must have both structs in the schema.
for (const [handlerKey, key] of rpcMap) {
	if (!(`${key}_args` in schema) || !(`${key}_result` in schema)) {
		console.error(
			`error: ${handlerKey} -> ${key}: ${key}_args/${key}_result not both in schema`,
		);
		process.exit(1);
	}
}

// Deterministic order: known mock services in SERVICE_PATHS order,
// then mechanical service names alphabetically; methods alphabetical.
const serviceOrder = Object.keys(SERVICE_PATHS);
function compareHandlerKeys(a, b) {
	const [sa, ma] = [a.slice(0, a.indexOf(".")), a.slice(a.indexOf(".") + 1)];
	const [sb, mb] = [b.slice(0, b.indexOf(".")), b.slice(b.indexOf(".") + 1)];
	const ia = serviceOrder.indexOf(sa);
	const ib = serviceOrder.indexOf(sb);
	if (ia !== ib) {
		if (ia === -1) return 1;
		if (ib === -1) return -1;
		return ia - ib;
	}
	if (ia === -1 && sa !== sb) return sa < sb ? -1 : 1;
	return ma < mb ? -1 : ma > mb ? 1 : 0;
}
const sortedRpcKeys = [...rpcMap.keys()].sort(compareHandlerKeys);

// ---------- 4. emit src/thrift-schema.mjs ----------

const typesVersion = JSON.parse(
	readFileSync(join(typesPkgDir, "package.json"), "utf8"),
).version;
const schemaSource = `linejs-types@${typesVersion}`;

const ident = (name) =>
	/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);

function fieldLiteral(field) {
	const parts = [`fid: ${field.fid}`, `name: ${JSON.stringify(field.name)}`];
	for (const prop of ["type", "struct", "list", "set", "map", "key"]) {
		if (prop in field) parts.push(`${prop}: ${JSON.stringify(field[prop])}`);
	}
	if (field.binary) parts.push("binary: true");
	return `{ ${parts.join(", ")} }`;
}

const schemaLines = Object.keys(schema)
	.sort()
	.map(
		(name) =>
			`\t${ident(name)}: [${schema[name].map(fieldLiteral).join(", ")}],`,
	);
const enumLines = Object.keys(enums)
	.sort()
	.map((name) => {
		const entries = Object.entries(enums[name]).sort(
			(a, b) => Number(a[0]) - Number(b[0]),
		);
		const body = entries
			.map(([v, n]) => `${JSON.stringify(v)}: ${JSON.stringify(n)}`)
			.join(", ");
		return `\t${ident(name)}: { ${body} },`;
	});
const rpcLines = sortedRpcKeys.map((handlerKey) => {
	const key = rpcMap.get(handlerKey);
	return `\t${JSON.stringify(handlerKey)}: { args: ${JSON.stringify(`${key}_args`)}, result: ${JSON.stringify(`${key}_result`)} },`;
});

const schemaModule = [
	"// GENERATED by scripts/gen-thrift-schema.mjs — do not edit.",
	"// Regenerate with: npm run gen:thrift-schema",
	"//",
	`// Source schema: @evex-dev/linejs-types@${typesVersion} (./thrift Thrift object),`,
	"// every *_args/*_result struct plus the reachable struct/enum closure,",
	"// with known source dirt cleaned by the generator (see its header).",
	"// RPC_SCHEMA_MAP composes the linejs service wiring",
	"// (packages/linejs/base/service/*/mod.ts in a linejs checkout) with",
	"// serviceForPath() from src/handlers.mjs, so keys are the handler",
	"// keys the runtime computes from a request path. Methods absent",
	"// here have no schema and stay in fid form when typed mode is on.",
	"",
	"/**",
	" * One thrift struct field. Exactly one of type/struct/list/set/map",
	" * is normally present: `type` is a thrift ttype number, the others",
	" * are a ttype number or a struct/enum name for struct and for",
	" * list/set/map elements (`key` is the map key ttype). Abnormal",
	" * source fields may carry none of them, or `key` alone; references",
	" * to names missing from THRIFT_SCHEMA/THRIFT_ENUMS also occur.",
	" * The converter passes both through unconverted.",
	" * @typedef {{ fid: number, name: string, type?: number,",
	" *   struct?: string, list?: number | string, set?: number | string,",
	" *   map?: number | string, key?: number, binary?: boolean }} ThriftField",
	" */",
	"",
	`export const SCHEMA_SOURCE = ${JSON.stringify(schemaSource)};`,
	"",
	"/** @type {Record<string, ThriftField[]>} struct name -> fields */",
	"export const THRIFT_SCHEMA = {",
	...schemaLines,
	"};",
	"",
	"/** @type {Record<string, Record<string, string>>} enum name -> value -> name */",
	"export const THRIFT_ENUMS = {",
	...enumLines,
	"};",
	"",
	"/** @type {Record<string, { args: string, result: string }>} */",
	"export const RPC_SCHEMA_MAP = {",
	...rpcLines,
	"};",
	"",
].join("\n");
writeFileSync(join(root, "src", "thrift-schema.mjs"), schemaModule);

// ---------- 5. emit types/rpc-typed.d.ts ----------

const lineTypesDts = readFileSync(
	join(typesPkgDir, "dist", "line_types.d.mts"),
	"utf8",
);
const exportedInterfaces = new Set(
	[...lineTypesDts.matchAll(/^export interface (\w+)/gm)].map((m) => m[1]),
);

const typedKeys = [];
const untypedKeys = [];
for (const handlerKey of sortedRpcKeys) {
	const key = rpcMap.get(handlerKey);
	if (
		exportedInterfaces.has(`${key}_args`) &&
		exportedInterfaces.has(`${key}_result`)
	) {
		typedKeys.push(handlerKey);
	} else {
		untypedKeys.push(handlerKey);
	}
}
const typeNames = [
	...new Set(
		typedKeys.flatMap((handlerKey) => {
			const key = rpcMap.get(handlerKey);
			return [`${key}_args`, `${key}_result`];
		}),
	),
].sort();

const typedModule = [
	"// GENERATED by scripts/gen-thrift-schema.mjs — do not edit.",
	"// Regenerate with: npm run gen:thrift-schema",
	"//",
	`// Handler key -> [args, result] thrift types from`,
	`// @evex-dev/linejs-types@${typesVersion}, for the typed mock.on() overload.`,
	"// Same key set as RPC_SCHEMA_MAP in src/thrift-schema.mjs (minus any",
	"// key whose types the package does not export).",
	"",
	"import type {",
	...typeNames.map((n) => `\t${n},`),
	'} from "@evex-dev/linejs-types";',
	"",
	"/** Handler keys with a known thrift schema, mapped to [args, result]. */",
	"export interface RpcTypeMap {",
	...typedKeys.map((handlerKey) => {
		const key = rpcMap.get(handlerKey);
		return `\t${JSON.stringify(handlerKey)}: [${key}_args, ${key}_result];`;
	}),
	"}",
	"",
	"/** Handler keys usable with typed args/results. */",
	"export type TypedRpcKey = keyof RpcTypeMap;",
	"",
].join("\n");
writeFileSync(join(root, "types", "rpc-typed.d.ts"), typedModule);

// ---------- report ----------

for (const w of warnings) console.error(`warning: ${w}`);
const structCount = Object.keys(schema).length;
const enumCount = Object.keys(enums).length;
const fieldCount = Object.values(schema).reduce((n, f) => n + f.length, 0);
console.log(
	`wrote src/thrift-schema.mjs + types/rpc-typed.d.ts from ${schemaSource}`,
);
console.log(
	`schema: ${argsNames.length} _args + ${resultNames.length} _result roots, ` +
		`closure ${structCount} structs (${fieldCount} fields) + ${enumCount} enums`,
);
console.log(
	`cleaned: ${cleaned.argsContamination.length} args success/e fields dropped ` +
		`(${[...new Set(cleaned.argsContamination.map((s) => s.split(".")[0]))].length} structs), ` +
		`${cleaned.fidDuplicates.length} fid duplicates dropped, ` +
		`${cleaned.abnormalFields.length} abnormal fields kept verbatim, ` +
		`${missingRefFields} fields referencing ${missingRefs.size} missing names kept verbatim`,
);
console.log(
	`wiring: ${wiring.size} (path, method) entries -> ${rpcMap.size} handler keys ` +
		`(${Object.keys(OVERRIDES).length} overrides), 0 unresolved collisions`,
);
console.log(
	`types: ${typedKeys.length} typed keys, ${untypedKeys.length} excluded (no exported type)` +
		(untypedKeys.length ? `: ${untypedKeys.join(", ")}` : ""),
);
