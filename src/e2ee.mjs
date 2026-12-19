// Letter Sealing V2 encryption for mock E2EE messages, matching what
// linejs decrypts (base/e2ee/mod.ts):
//   shared = X25519(senderPriv, receiverPub)
//   key    = SHA256(shared || salt || "Key"), salt = 16 random bytes
//   AES-256-GCM, nonce = 12 random bytes, tag appended
//   AAD    = to || from || senderKeyId(BE32) || receiverKeyId(BE32) || 2 || contentType
//   chunks = [salt, ciphertext+tag, nonce, senderKeyId(BE32), receiverKeyId(BE32)]
// Decryption stays linejs' job; the mock only produces encrypted data.

import {
	createCipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	randomBytes,
} from "node:crypto";

const X25519_PUB_DER_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PRIV_DER_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/** @returns {{ publicKey: Buffer, privateKey: Buffer }} raw 32-byte X25519 keys */
export function generateE2EEKeyPair() {
	const { publicKey, privateKey } = generateKeyPairSync("x25519");
	const pubDer = publicKey.export({ type: "spki", format: "der" });
	const privDer = privateKey.export({ type: "pkcs8", format: "der" });
	return {
		publicKey: Buffer.from(pubDer.subarray(pubDer.length - 32)),
		privateKey: Buffer.from(privDer.subarray(privDer.length - 32)),
	};
}

/** @param {Buffer} privateKeyRaw @param {Buffer} publicKeyRaw @returns {Buffer} */
function sharedSecret(privateKeyRaw, publicKeyRaw) {
	const privateKey = createPrivateKey({
		key: Buffer.concat([X25519_PRIV_DER_PREFIX, privateKeyRaw]),
		format: "der",
		type: "pkcs8",
	});
	const publicKey = createPublicKey({
		key: Buffer.concat([X25519_PUB_DER_PREFIX, publicKeyRaw]),
		format: "der",
		type: "spki",
	});
	return diffieHellman({ privateKey, publicKey });
}

/** @param {number} n @returns {Buffer} */
const be32 = (n) => {
	const b = Buffer.alloc(4);
	b.writeInt32BE(n);
	return b;
};

/**
 * Encrypt a text message from `from` to `to` (1:1, spec V2).
 * Returns chunks as Buffer[].
 * @param {{ from: string, to: string, text: string, senderPrivateKey: Buffer,
 *   senderKeyId: number, receiverPublicKey: Buffer, receiverKeyId: number }} input
 * @returns {Buffer[]}
 */
export function encryptE2EETextV2({ from, to, text, senderPrivateKey, senderKeyId, receiverPublicKey, receiverKeyId }) {
	const shared = sharedSecret(senderPrivateKey, receiverPublicKey);
	const salt = randomBytes(16);
	const key = createHash("sha256").update(shared).update(salt).update("Key").digest();
	const nonce = randomBytes(12);
	const aad = Buffer.concat([
		Buffer.from(to),
		Buffer.from(from),
		be32(senderKeyId),
		be32(receiverKeyId),
		be32(2),
		be32(0),
	]);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(aad);
	const data = Buffer.from(JSON.stringify({ text }));
	const enc = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
	return [salt, enc, nonce, be32(senderKeyId), be32(receiverKeyId)];
}
