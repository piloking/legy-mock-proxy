// LEGY encrypted transport (x-le: 7) format, as implemented by linejs
// (base/request/legy.ts):
//   inner plaintext = [0x07] || headerBlock || thriftBody
//   headerBlock     = u16be(len) || u16be(count) || (u16be(klen) k u16be(vlen) v)*
//                     with x-lpqs (inner path) and x-lt (access token)
//   ciphertext      = AES-128-CBC(randomKey, fixed IV, PKCS7) || hmac4
//   x-lcs header    = "0008" || base64(RSA-OAEP-SHA1(publicKey, randomKey))
//   response        = AES-128-CBC(randomKey, IV) of
//                     [0x07] || headerBlock(x-lc: status) || thriftBody
//                     (no hmac trailer on the response)
//
// linejs hardcodes LINE's RSA public key, so an unmodified linejs client
// encrypts the AES key to LINE and this mock cannot decrypt it. The mock
// therefore generates its own RSA keypair, publishes the public key at
// /__mock__/legy-public-key, and ships a client-side transport
// (createLegyFetch in client-fetch.mjs) that speaks the same format with
// the mock key. Requests whose x-lcs cannot be decrypted get the same
// empty 404 the real gf/legy-jp /enc returns for unauthenticated probes.

import {
	constants,
	createCipheriv,
	createDecipheriv,
	generateKeyPairSync,
	privateDecrypt,
	publicEncrypt,
	randomBytes,
} from "node:crypto";

export const LEGY_IV = Buffer.from([78, 9, 72, 62, 56, 245, 255, 114, 128, 18, 123, 158, 251, 92, 45, 51]);
export const LEGY_LE = 7;

/** @returns {{ publicKeyPem: string, privateKeyPem: string }} */
export function generateLegyKeyPair() {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	return {
		publicKeyPem: String(publicKey.export({ type: "spki", format: "pem" })),
		privateKeyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })),
	};
}

const u16be = (n) => {
	const b = Buffer.alloc(2);
	b.writeUInt16BE(n);
	return b;
};

/** @param {Record<string, string>} headers @returns {Buffer} */
export function encodeLegyHeaders(headers) {
	const parts = [];
	const entries = Object.entries(headers);
	parts.push(u16be(entries.length));
	for (const [k, v] of entries) {
		const kb = Buffer.from(k, "ascii");
		const vb = Buffer.from(v, "utf8");
		parts.push(u16be(kb.length), kb, u16be(vb.length), vb);
	}
	const body = Buffer.concat(parts);
	return Buffer.concat([u16be(body.length), body]);
}

/** @param {Buffer} data @returns {{ headers: Record<string, string>, data: Buffer }} */
export function decodeLegyHeaders(data) {
	let offset = 0;
	const readU16 = () => {
		const v = data.readUInt16BE(offset);
		offset += 2;
		return v;
	};
	const dataLength = readU16() + 2;
	const count = readU16();
	/** @type {Record<string, string>} */
	const headers = {};
	for (let i = 0; i < count; i++) {
		const klen = readU16();
		const key = data.subarray(offset, offset + klen).toString("ascii");
		offset += klen;
		const vlen = readU16();
		headers[key] = data.subarray(offset, offset + vlen).toString("utf8");
		offset += vlen;
	}
	return { headers, data: data.subarray(dataLength) };
}

/** @param {Buffer} data @param {number} [seed] @returns {number} */
export function xxhash32(data, seed = 0) {
	const P1 = 0x9e3779b1, P2 = 0x85ebca77, P3 = 0xc2b2ae3d, P4 = 0x27d4eb2f, P5 = 0x165667b1;
	const rotl = (v, b) => ((v << b) | (v >>> (32 - b))) >>> 0;
	const round = (acc, input) => Math.imul(rotl((acc + Math.imul(input, P2)) >>> 0, 13), P1) >>> 0;
	const readU32 = (o) => (data[o] | (data[o + 1] << 8) | (data[o + 2] << 16) | (data[o + 3] << 24)) >>> 0;
	const len = data.length;
	let offset = 0;
	let h;
	if (len >= 16) {
		let v1 = (seed + P1 + P2) >>> 0, v2 = (seed + P2) >>> 0, v3 = seed >>> 0, v4 = (seed - P1) >>> 0;
		while (offset <= len - 16) {
			v1 = round(v1, readU32(offset)); offset += 4;
			v2 = round(v2, readU32(offset)); offset += 4;
			v3 = round(v3, readU32(offset)); offset += 4;
			v4 = round(v4, readU32(offset)); offset += 4;
		}
		h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0;
	} else {
		h = (seed + P5) >>> 0;
	}
	h = (h + len) >>> 0;
	while (offset <= len - 4) {
		h = Math.imul(rotl((h + Math.imul(readU32(offset), P3)) >>> 0, 17), P4) >>> 0;
		offset += 4;
	}
	while (offset < len) {
		h = Math.imul(rotl((h + Math.imul(data[offset], P5)) >>> 0, 11), P1) >>> 0;
		offset++;
	}
	h ^= h >>> 15;
	h = Math.imul(h, P2) >>> 0;
	h ^= h >>> 13;
	h = Math.imul(h, P3) >>> 0;
	h ^= h >>> 16;
	return h >>> 0;
}

/** @param {Buffer} key @param {Buffer} data @returns {Buffer} */
export function legyHmac(key, data) {
	const opad = Buffer.alloc(16);
	const ipad = Buffer.alloc(16);
	for (let i = 0; i < 16; i++) {
		opad[i] = 0x5c ^ key[i];
		ipad[i] = 0x36 ^ key[i];
	}
	const innerHex = xxhash32(Buffer.concat([ipad, data])).toString(16).padStart(8, "0");
	const outerHex = xxhash32(Buffer.concat([opad, Buffer.from(innerHex, "hex")])).toString(16).padStart(8, "0");
	return Buffer.from(outerHex, "hex");
}

function aesEncrypt(key, plaintext) {
	const cipher = createCipheriv("aes-128-cbc", key, LEGY_IV);
	return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function aesDecrypt(key, ciphertext) {
	const decipher = createDecipheriv("aes-128-cbc", key, LEGY_IV);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Client side: build an /enc request body + x-lcs for a given public key. */
/** @param {{ publicKeyPem: string, aesKey: Buffer, path: string,
 *   accessToken: string, body: Buffer }} input
 * @returns {{ xLcs: string, payload: Buffer }} */
export function encryptLegyRequest({ publicKeyPem, aesKey, path, accessToken, body }) {
	const innerHeaders = { "x-lpqs": path };
	if (accessToken) innerHeaders["x-lt"] = accessToken;
	const plaintext = Buffer.concat([Buffer.from([LEGY_LE]), encodeLegyHeaders(innerHeaders), body]);
	const encrypted = aesEncrypt(aesKey, plaintext);
	const payload = Buffer.concat([encrypted, legyHmac(aesKey, encrypted)]);
	const xLcs =
		"0008" +
		publicEncrypt(
			{ key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
			aesKey,
		).toString("base64");
	return { payload, xLcs };
}

/** Client side: decrypt an /enc response body. Returns { headers, data }. */
/** @param {{ aesKey: Buffer, body: Buffer }} input
 * @returns {{ headers: Record<string, string>, data: Buffer }} */
export function decryptLegyResponse({ aesKey, body }) {
	let decrypted = aesDecrypt(aesKey, body);
	if (decrypted[0] === LEGY_LE) decrypted = decrypted.subarray(1);
	return decodeLegyHeaders(decrypted);
}

/**
 * Server side: decrypt an /enc request.
 * Returns { path, accessToken, body, aesKey } or null when the x-lcs
 * cannot be decrypted with the mock private key (e.g. unmodified linejs
 * encrypting to LINE's key) or the hmac does not verify.
 */
/** @param {{ privateKeyPem: string, xLcs: string | undefined, body: Buffer }} input
 * @returns {{ path: string, accessToken: string, headers: Record<string, string>,
 *   body: Buffer, aesKey: Buffer } | null} */
export function decryptLegyRequest({ privateKeyPem, xLcs, body }) {
	try {
		if (!xLcs || !xLcs.startsWith("0008")) return null;
		const aesKey = privateDecrypt(
			{ key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
			Buffer.from(xLcs.slice(4), "base64"),
		);
		if (aesKey.length !== 16) return null;
		if (body.length < 20 || (body.length - 4) % 16 !== 0) return null;
		const ciphertext = body.subarray(0, body.length - 4);
		const hmac = body.subarray(body.length - 4);
		if (!legyHmac(aesKey, ciphertext).equals(hmac)) return null;
		let decrypted = aesDecrypt(aesKey, ciphertext);
		if (decrypted[0] === LEGY_LE) decrypted = decrypted.subarray(1);
		const { headers, data } = decodeLegyHeaders(decrypted);
		return { path: headers["x-lpqs"], accessToken: headers["x-lt"], headers, body: data, aesKey };
	} catch {
		return null;
	}
}

/** Server side: encrypt an /enc response for the client's AES key. */
/** @param {{ aesKey: Buffer, status?: number, body: Buffer }} input @returns {Buffer} */
export function encryptLegyResponse({ aesKey, status = 200, body }) {
	const plaintext = Buffer.concat([
		Buffer.from([LEGY_LE]),
		encodeLegyHeaders({ "x-lc": String(status) }),
		body,
	]);
	return aesEncrypt(aesKey, plaintext);
}

/** @returns {Buffer} */
export function newLegyAesKey() {
	return randomBytes(16);
}
