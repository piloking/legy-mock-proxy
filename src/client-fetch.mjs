// Client-side helpers for pointing linejs at legy-mock-proxy.
//
// linejs builds request URLs as https://<endpoint><path>, so a plain HTTP
// mock needs a fetch that rewrites the origin. In the browser bookmarklet
// case the app runs same-origin on the mock's /sn page and linejs-app can
// do the equivalent rewrite to location.origin.
//
// With `legyPublicKeyPem` set, Talk-path requests are wrapped in the LEGY
// encrypted transport and sent to <baseUrl>/enc, speaking the same format
// as linejs' LegyEncryptedTransport but encrypting the AES key to the
// mock's RSA key instead of LINE's hardcoded key. Use it with
// `legy: { encrypted: false }` in the linejs client options so linejs
// itself does not also try to encrypt.

import {
	decryptLegyResponse,
	encryptLegyRequest,
	newLegyAesKey,
} from "./legy.mjs";

const LEGY_TALK_PATHS = new Set([
	"/S3", "/S4", "/V4", "/SYNC3", "/SYNC4", "/P4", "/P5",
	"/NP4", "/NP5", "/C5", "/CA5", "/ECA5",
]);

/**
 * @param {string} baseUrl e.g. "http://127.0.0.1:8917"
 * @param {{ legyPublicKeyPem?: string, fetch?: typeof fetch }} [options]
 * @returns {(input: any, init?: any) => Promise<Response>}
 */
export function createMockFetch(baseUrl, options = {}) {
	const base = baseUrl.replace(/\/$/, "");
	const realFetch = options.fetch ?? globalThis.fetch;
	const aesKey = options.legyPublicKeyPem ? newLegyAesKey() : null;
	let xLcs;

	return async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		const path = url.pathname.replace(/\/{2,}/g, "/"); // OBS URLs have //r/...

		if (aesKey && LEGY_TALK_PATHS.has(path) && request.headers.get("x-line-access")) {
			const body = Buffer.from(await request.arrayBuffer());
			const encrypted = encryptLegyRequest({
				publicKeyPem: options.legyPublicKeyPem,
				aesKey,
				path: path + url.search,
				accessToken: request.headers.get("x-line-access"),
				body,
			});
			xLcs = encrypted.xLcs;
			const response = await realFetch(`${base}/enc`, {
				method: "POST",
				headers: {
					"x-line-application": request.headers.get("x-line-application") ?? "",
					"x-le": "7",
					"x-lap": "5",
					"x-lpv": request.headers.get("x-lpv") ?? "1",
					"x-lcs": xLcs,
					"user-agent": request.headers.get("user-agent") ?? "",
					"content-type": "application/x-thrift",
					"x-lal": request.headers.get("x-lal") ?? "ja_JP",
					"x-lhm": request.method,
					accept: "application/x-thrift",
				},
				body: new Uint8Array(encrypted.payload),
				signal: request.signal,
			});
			const responseBody = Buffer.from(await response.arrayBuffer());
			if (!responseBody.length) {
				return new Response(new Uint8Array(responseBody), { status: response.status });
			}
			const decoded = decryptLegyResponse({ aesKey, body: responseBody });
			const status = decoded.headers["x-lc"]
				? Number.parseInt(decoded.headers["x-lc"], 10)
				: response.status;
			return new Response(new Uint8Array(decoded.data), {
				status,
				headers: { "content-type": "application/x-thrift" },
			});
		}

		// Rewrite https://<any-host><path> to the mock origin. OBS URLs
		// (https://obs.line-apps.com/r/...) land on the mock's /r/* routes.
		const target = `${base}${path}${url.search}`;
		return realFetch(new Request(target, request));
	};
}

/** Fetch the mock's LEGY RSA public key from its admin API.
 * @param {string} baseUrl @returns {Promise<string>} */
export async function fetchLegyPublicKey(baseUrl) {
	const res = await fetch(`${baseUrl.replace(/\/$/, "")}/__mock__/legy-public-key`);
	if (!res.ok) throw new Error(`legy-public-key: HTTP ${res.status}`);
	return (await res.json()).publicKeyPem;
}
