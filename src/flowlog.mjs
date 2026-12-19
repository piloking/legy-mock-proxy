// Flow log / capture. Token-like headers are masked by default.

import { appendFileSync } from "node:fs";

const SENSITIVE_HEADERS = new Set([
	"x-line-access",
	"x-lt",
	"x-lcs",
	"authorization",
	"cookie",
	"set-cookie",
	"x-hmac",
]);

/** @typedef {Record<string, any>} FlowEntry */
/** @param {Record<string, any>} [headers] @param {{ unmask?: boolean }} [options]
 * @returns {Record<string, any>} */
export function maskHeaders(headers, { unmask = false } = {}) {
	const out = {};
	for (const [k, v] of Object.entries(headers ?? {})) {
		out[k] = !unmask && SENSITIVE_HEADERS.has(k.toLowerCase()) ? "[masked]" : v;
	}
	return out;
}

export class FlowLog {
	/** @type {FlowEntry[]} */
	flows;
	/** @type {string | undefined} */
	capturePath;
	/** @type {boolean} */
	captureBodies;
	/** @type {boolean} */
	unmask;
	/** @type {number} */
	maxFlows;
	/** @type {number} */
	seq;

	/** @param {{ capturePath?: string, captureBodies?: boolean,
	 *   unmask?: boolean, maxFlows?: number }} [options] */
	constructor({ capturePath, captureBodies = false, unmask = false, maxFlows = 1000 } = {}) {
		this.flows = [];
		this.capturePath = capturePath;
		this.captureBodies = captureBodies;
		this.unmask = unmask;
		this.maxFlows = maxFlows;
		this.seq = 0;
	}

	/** @param {FlowEntry} flow @returns {FlowEntry} */
	record(flow) {
		/** @type {FlowEntry} */
		const entry = {
			id: ++this.seq,
			at: new Date().toISOString(),
			...flow,
			requestHeaders: flow.requestHeaders
				? maskHeaders(flow.requestHeaders, { unmask: this.unmask })
				: undefined,
			responseHeaders: flow.responseHeaders
				? maskHeaders(flow.responseHeaders, { unmask: this.unmask })
				: undefined,
		};
		if (!this.captureBodies) {
			delete entry.requestBody;
			delete entry.responseBody;
		}
		this.flows.push(entry);
		if (this.flows.length > this.maxFlows) this.flows.shift();
		if (this.capturePath) {
			try {
				appendFileSync(this.capturePath, JSON.stringify(entry) + "\n");
			} catch {}
		}
		return entry;
	}

	/** @param {number} [limit] @returns {FlowEntry[]} */
	list(limit = 100) {
		return this.flows.slice(-limit);
	}
}
