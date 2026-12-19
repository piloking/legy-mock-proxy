// Upstream forwarding with loop avoidance.
//
// When the Android device overrides /etc/hosts, this host's own resolver
// may also be polluted, so upstream IPs are resolved via DoH (default
// Cloudflare 1.1.1.1 dns-json) or a fixed upstream map. SNI and Host stay
// as the original host.
//
// upstreamMap: { "legy-jp.line-apps.com": { protocol: "https"|"http",
//   host: "127.0.0.1", port: 8443, servername?, rejectUnauthorized? } }
// Tests point the map at a second mock instance; no real server is used.

import http from "node:http";
import https from "node:https";
import net from "node:net";

export class Upstream {
	constructor({ upstreamMap = {}, dohUrl = "https://1.1.1.1/dns-query", insecure = false } = {}) {
		this.upstreamMap = upstreamMap;
		this.dohUrl = dohUrl;
		this.insecure = insecure;
		this.dnsCache = new Map();
		this.agents = new Map();
	}

	async resolve(host) {
		const mapped = this.upstreamMap[host];
		if (mapped) return mapped;
		if (net.isIP(host)) return { protocol: "https", host, port: 443 };
		const cached = this.dnsCache.get(host);
		if (cached && cached.expires > Date.now()) return cached.value;
		const url = `${this.dohUrl}?name=${encodeURIComponent(host)}&type=A`;
		const res = await fetch(url, { headers: { accept: "application/dns-json" } });
		if (!res.ok) throw new Error(`DoH resolve ${host}: HTTP ${res.status}`);
		const data = await res.json();
		const answer = (data.Answer ?? []).find((a) => a.type === 1);
		if (!answer) throw new Error(`DoH resolve ${host}: no A record`);
		const value = { protocol: "https", host: answer.data, port: 443 };
		this.dnsCache.set(host, { value, expires: Date.now() + 60_000 });
		return value;
	}

	#agent(key, protocol) {
		if (!this.agents.has(key)) {
			const Agent = protocol === "https" ? https.Agent : http.Agent;
			this.agents.set(key, new Agent({ keepAlive: true, maxSockets: 32 }));
		}
		return this.agents.get(key);
	}

	/**
	 * Open an upstream HTTP request. Returns the ClientRequest; caller
	 * pipes the request body in and handles the response event.
	 */
	async request({ host, port = 443, method, path, headers }) {
		const target = await this.resolve(host);
		const protocol = target.protocol ?? "https";
		const lib = protocol === "https" ? https : http;
		const options = {
			host: target.host,
			port: target.port ?? port,
			method,
			path,
			headers: { ...headers, host: port === 443 ? host : `${host}:${port}` },
			agent: this.#agent(`${protocol}:${target.host}:${target.port ?? port}`, protocol),
		};
		if (protocol === "https") {
			options.servername = target.servername ?? host;
			options.rejectUnauthorized = target.rejectUnauthorized ?? !this.insecure;
			options.ALPNProtocols = ["http/1.1"];
		}
		return lib.request(options);
	}

	/** Raw TCP connection to upstream (tunnel). */
	async connectRaw(host, port = 443) {
		const target = await this.resolve(host);
		return new Promise((resolve, reject) => {
			const socket = net.connect(target.port ?? port, target.host, () => resolve(socket));
			socket.once("error", reject);
		});
	}
}
