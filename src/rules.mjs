// Rule engine: first match wins. See DESIGN.md section 6.
//
// Rule: {
//   match: { host?: glob, path?: prefix | "/regex/", method?: string,
//            header?: { name: value }, thriftMethod?: string },
//   action: "mock" | "passthrough" | "tunnel" | "rewrite" | "block" | "delay",
//   target?: "mock" | "upstream",   // for rewrite/delay (default upstream)
//   delayMs?: number,
//   blockStatus?: number,
//   rewrite?: { request?: Op[], response?: Op[] },
// }
// Op:
//   { op: "headerSet", name, value }      { op: "headerDelete", name }
//   { op: "statusSet", value }            (response only)
//   { op: "bodyReplace", pattern, replacement }
//   { op: "jsonSet", path: "$.a.b[0]", value }
//   { op: "jsonDelete", path }
//   { op: "thriftSet", field: "2.10" | "message.text", value }
//   { op: "thriftDelete", field }

/** @typedef {object} RuleMatch
 * @property {string} [host] glob
 * @property {string} [path] prefix, or "/regex/"
 * @property {string} [method]
 * @property {Record<string, string>} [header]
 * @property {string} [thriftMethod]
 */
/** @typedef {object} RewriteOp
 * @property {string} op
 * @property {string} [name]
 * @property {any} [value]
 * @property {string} [pattern]
 * @property {string} [replacement]
 * @property {string} [path]
 * @property {string | number[]} [field]
 * @property {number} [type]
 */
/** @typedef {object} Rule
 * @property {RuleMatch} [match]
 * @property {string} action mock|passthrough|tunnel|rewrite|block|delay
 * @property {string} [target]
 * @property {number} [delayMs]
 * @property {number} [blockStatus]
 * @property {{ request?: RewriteOp[], response?: RewriteOp[] }} [rewrite]
 */
/** @typedef {{ preset?: string, defaultAction?: string, rules?: Rule[],
 *   upstreamMap?: Record<string, any>,
 *   hook?: { onRequest?: (ctx: any) => any, onResponse?: (ctx: any) => any } }} RuleConfig */
/** @typedef {{ host?: string, path?: string, method?: string,
 *   headers?: Record<string, any>, thriftMethod?: string }} RuleContext */

/** @type {Record<string, { defaultAction: string, rules: Rule[] }>} */
export const PRESETS = {
	"all-mock": { defaultAction: "mock", rules: [] },
	observe: { defaultAction: "passthrough", rules: [] },
	hybrid: {
		defaultAction: "passthrough",
		rules: [
			{ match: { host: "*.line-scdn.net" }, action: "tunnel" },
			{ match: { path: "/SYNC4" }, action: "passthrough" },
			{ match: { path: "/P4" }, action: "passthrough" },
			{ match: { path: "/enc" }, action: "passthrough" },
			{ match: { host: "obs.line-apps.com" }, action: "passthrough" },
		],
	},
};

// Named thrift field paths for common Talk methods (fid paths).
// Args struct is the root; result struct root has success=0, exception=1.
/** @type {Record<string, number[]>} */
const THRIFT_FIELD_ALIASES = {
	"message.text": [2, 10],
	"message.to": [2, 2],
	"message.from": [2, 1],
	"message.contentType": [2, 15],
	"success.displayName": [0, 20],
	"success.statusMessage": [0, 24],
	"success.mid": [0, 1],
};

/** @param {string | number[]} field @returns {number[] | null} */
export function resolveThriftFieldPath(field) {
	if (Array.isArray(field)) return field.map(Number);
	if (THRIFT_FIELD_ALIASES[field]) return THRIFT_FIELD_ALIASES[field];
	if (/^\d+(\.\d+)*$/.test(field)) return field.split(".").map(Number);
	return null;
}

/** @param {string} glob @returns {RegExp} */
function globToRegExp(glob) {
	const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

/** @param {Rule} rule @param {RuleContext} ctx @returns {boolean} */
export function matchRule(rule, ctx) {
	const m = rule.match ?? {};
	if (m.host && !globToRegExp(m.host).test(ctx.host ?? "")) return false;
	if (m.path) {
		if (m.path.startsWith("/") && m.path.endsWith("/") && m.path.length > 2) {
			if (!new RegExp(m.path.slice(1, -1)).test(ctx.path ?? "")) return false;
		} else if (!(ctx.path ?? "").startsWith(m.path)) {
			return false;
		}
	}
	if (m.method && m.method.toUpperCase() !== (ctx.method ?? "").toUpperCase()) return false;
	if (m.thriftMethod && m.thriftMethod !== ctx.thriftMethod) return false;
	if (m.header) {
		for (const [name, value] of Object.entries(m.header)) {
			if (String(ctx.headers?.[name.toLowerCase()] ?? "") !== String(value)) return false;
		}
	}
	return true;
}

export class RuleEngine {
	/** @type {string | null} */
	presetName;
	/** @type {string} */
	defaultAction;
	/** @type {Rule[]} */
	rules;
	/** @type {RuleConfig["hook"] | null} */
	hook;

	/** @param {string | RuleConfig} [config] preset name or config object */
	constructor(config = {}) {
		this.setConfig(config);
	}

	/** @param {string | RuleConfig} [config] */
	setConfig(config = {}) {
		if (typeof config === "string") {
			const preset = PRESETS[config];
			if (!preset) throw new Error(`unknown preset: ${config}`);
			this.presetName = config;
			this.defaultAction = preset.defaultAction;
			this.rules = structuredClone(preset.rules);
		} else {
			this.presetName = config.preset ?? null;
			this.defaultAction = config.defaultAction ?? "passthrough";
			this.rules = config.rules ?? [];
		}
		this.hook = typeof config === "string" ? null : (config.hook ?? null);
	}

	getConfig() {
		return { preset: this.presetName, defaultAction: this.defaultAction, rules: this.rules };
	}

	/** Whether any rule needs the decoded thrift method to decide. */
	needsThriftMethod() {
		return this.rules.some((r) => r.match?.thriftMethod);
	}

	decide(ctx) {
		for (const rule of this.rules) {
			if (matchRule(rule, ctx)) return rule;
		}
		return { action: this.defaultAction };
	}

	/** Host-only decision for tunnel-before-TLS (CONNECT / SNI peek). */
	decideHost(host) {
		for (const rule of this.rules) {
			const m = rule.match ?? {};
			if (m.path || m.method || m.thriftMethod || m.header) continue;
			if (m.host && globToRegExp(m.host).test(host)) return rule;
		}
		if (this.defaultAction === "tunnel") return { action: "tunnel" };
		return null;
	}
}

// ---------- rewrite ops ----------

/** @param {string} path @returns {(string | number)[]} */
function parseJsonPath(path) {
	// "$.a.b[0].c" -> ["a", "b", 0, "c"]
	if (!path.startsWith("$")) throw new Error(`json path must start with $: ${path}`);
	const parts = [];
	const re = /\.([^.[\]]+)|\[(\d+)\]/g;
	let m;
	while ((m = re.exec(path.slice(1)))) {
		parts.push(m[2] !== undefined ? Number(m[2]) : m[1]);
	}
	return parts;
}

/** @param {any} obj @param {RewriteOp} op @returns {any} */
export function applyJsonOp(obj, op) {
	const parts = parseJsonPath(op.path);
	if (!parts.length) return obj;
	let cur = obj;
	for (const part of parts.slice(0, -1)) {
		if (cur[part] === undefined) cur[part] = typeof part === "number" ? [] : {};
		cur = cur[part];
	}
	const last = parts[parts.length - 1];
	if (op.op === "jsonSet") cur[last] = op.value;
	else if (op.op === "jsonDelete") {
		if (Array.isArray(cur)) cur.splice(Number(last), 1);
		else delete cur[last];
	}
	return obj;
}

/**
 * Apply rewrite ops to a buffered message.
 * @param {RewriteOp[]} ops
 * @param {{ headers: Record<string, any>, status?: number, body: Buffer,
 *   thriftTree?: any, codec?: any }} ctx
 * @returns {{ headers: Record<string, any>, status: number | undefined,
 *   body: Buffer, changed: string[] }}
 */
export function applyRewriteOps(ops, ctx) {
	const changed = [];
	let { headers, status, body } = ctx;
	headers = { ...headers };
	for (const op of ops ?? []) {
		switch (op.op) {
			case "headerSet":
				headers[op.name.toLowerCase()] = op.value;
				changed.push(`headerSet:${op.name}`);
				break;
			case "headerDelete":
				delete headers[op.name.toLowerCase()];
				changed.push(`headerDelete:${op.name}`);
				break;
			case "statusSet":
				status = op.value;
				changed.push(`statusSet:${op.value}`);
				break;
			case "bodyReplace": {
				const text = body.toString("utf8");
				const replaced = text.replace(new RegExp(op.pattern, "g"), op.replacement);
				if (replaced !== text) {
					body = Buffer.from(replaced, "utf8");
					changed.push("bodyReplace");
				}
				break;
			}
			case "jsonSet":
			case "jsonDelete": {
				try {
					const obj = JSON.parse(body.toString("utf8"));
					applyJsonOp(obj, op);
					body = Buffer.from(JSON.stringify(obj), "utf8");
					changed.push(op.op);
				} catch {}
				break;
			}
			case "thriftSet":
			case "thriftDelete": {
				if (!ctx.thriftTree || !ctx.codec) break;
				const fidPath = resolveThriftFieldPath(op.field);
				if (!fidPath) break;
				const ok =
					op.op === "thriftSet"
						? ctx.codec.setField(ctx.thriftTree.fields, fidPath, op.value, op.type)
						: ctx.codec.deleteField(ctx.thriftTree.fields, fidPath);
				if (ok) {
					body = ctx.codec.encodeThriftTree(ctx.thriftTree);
					changed.push(`${op.op}:${op.field}`);
				}
				break;
			}
			default:
				break;
		}
	}
	return { headers, status, body, changed };
}
