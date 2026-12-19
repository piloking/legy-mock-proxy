// Local root CA + per-host leaf issuance for the MITM proxy (DESIGN.md §3).
//
// Node standard library only. X.509 certificates are DER-encoded by hand
// below and signed with node:crypto; no openssl CLI, no dependencies.
//
//   const ca = new CertificateAuthority({ dataDir: "~/.local/share/legy-mock-proxy" });
//   const { certPem, keyPem } = ca.leafFor("legy-jp.line-apps.com");
//   ca.exportAndroid("./cacerts"); // writes <subject_hash_old>.0
//
// Without dataDir the CA is generated in memory only (tests).

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const CA_CERT_FILE = "ca-cert.pem";
const CA_KEY_FILE = "ca-key.pem";
const CA_VALIDITY_DAYS = 3650;
const LEAF_VALIDITY_DAYS = 90;
// Backdate notBefore a little so a client clock slightly behind ours
// does not reject a freshly issued certificate.
const BACKDATE_MS = 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Minimal DER encoder (only what X.509 needs)
// ---------------------------------------------------------------------------

function derLength(length) {
	if (length < 0x80) return Buffer.from([length]);
	const bytes = [];
	for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
	return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const sequence = (...items) => tlv(0x30, Buffer.concat(items));
const setOf = (...items) =>
	// DER SET OF: elements sorted by their encoding.
	tlv(0x31, Buffer.concat([...items].sort(Buffer.compare)));
const octetString = (content) => tlv(0x04, content);
const nullValue = () => Buffer.from([0x05, 0x00]);
const booleanTrue = () => Buffer.from([0x01, 0x01, 0xff]);
const utf8String = (value) => tlv(0x0c, Buffer.from(value, "utf8"));
// [n] EXPLICIT, constructed.
const explicit = (n, content) => tlv(0xa0 + n, content);
// [n] IMPLICIT primitive (content replaces the underlying type's encoding).
const implicitPrimitive = (n, content) => tlv(0x80 + n, content);

function bitString(content, unusedBits = 0) {
	return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

// KeyUsage bit positions (RFC 5280 §4.2.1.3).
const KU = { digitalSignature: 0, keyEncipherment: 2, keyCertSign: 5, cRLSign: 6 };

function keyUsageBitString(bits) {
	const byteLength = Math.floor(Math.max(...bits) / 8) + 1;
	const bytes = Buffer.alloc(byteLength);
	for (const bit of bits) bytes[Math.floor(bit / 8)] |= 0x80 >> (bit % 8);
	const unusedBits = byteLength * 8 - (Math.max(...bits) + 1);
	return bitString(bytes, unusedBits);
}

// INTEGER from an unsigned big-endian byte string (serials, RSA n/e).
function integerFromBytes(bytes) {
	let start = 0;
	while (start < bytes.length - 1 && bytes[start] === 0) start++;
	let content = bytes.subarray(start);
	if (content.length === 0) content = Buffer.from([0]);
	if (content[0] & 0x80) content = Buffer.concat([Buffer.from([0]), content]);
	return tlv(0x02, content);
}

const integer = (value) => {
	if (value === 0) return tlv(0x02, Buffer.from([0]));
	const bytes = [];
	for (let n = value; n > 0; n >>= 8) bytes.unshift(n & 0xff);
	return integerFromBytes(Buffer.from(bytes));
};

function oidContent(dotted) {
	const arcs = dotted.split(".").map(Number);
	const out = [];
	const encodeArc = (value) => {
		const encoded = [value & 0x7f];
		for (let n = Math.floor(value / 128); n > 0; n = Math.floor(n / 128)) {
			encoded.unshift(0x80 | (n & 0x7f));
		}
		out.push(...encoded);
	};
	encodeArc(arcs[0] * 40 + arcs[1]);
	for (const arc of arcs.slice(2)) encodeArc(arc);
	return Buffer.from(out);
}

const oid = (dotted) => tlv(0x06, oidContent(dotted));

const OID = {
	sha256WithRSAEncryption: "1.2.840.113549.1.1.11",
	ecdsaWithSHA256: "1.2.840.10045.4.3.2",
	rsaEncryption: "1.2.840.113549.1.1.1",
	ecPublicKey: "1.2.840.10045.2.1",
	prime256v1: "1.2.840.10045.3.1.7",
	commonName: "2.5.4.3",
	organizationName: "2.5.4.10",
	basicConstraints: "2.5.29.19",
	keyUsage: "2.5.29.15",
	subjectAltName: "2.5.29.17",
	subjectKeyIdentifier: "2.5.29.14",
	authorityKeyIdentifier: "2.5.29.35",
	extKeyUsage: "2.5.29.37",
	serverAuth: "1.3.6.1.5.5.7.3.1",
};

function derTime(date) {
	const pad = (n, width = 2) => String(n).padStart(width, "0");
	const year = date.getUTCFullYear();
	const rest =
		pad(date.getUTCMonth() + 1) +
		pad(date.getUTCDate()) +
		pad(date.getUTCHours()) +
		pad(date.getUTCMinutes()) +
		pad(date.getUTCSeconds()) +
		"Z";
	// RFC 5280: through 2049 UTCTime, from 2050 GeneralizedTime.
	if (year >= 1950 && year <= 2049) {
		return tlv(0x17, Buffer.from(pad(year % 100) + rest, "ascii"));
	}
	return tlv(0x18, Buffer.from(pad(year, 4) + rest, "ascii"));
}

// Name ::= SEQUENCE OF RelativeDistinguishedName (single-valued here).
function nameDer(attributes) {
	return sequence(
		...attributes.map(([attrOid, value]) =>
			setOf(sequence(oid(attrOid), utf8String(value))),
		),
	);
}

function extension(extOid, critical, valueDer) {
	return sequence(
		oid(extOid),
		...(critical ? [booleanTrue()] : []),
		octetString(valueDer),
	);
}

// SubjectPublicKeyInfo, built from the JWK export of the public key.
// Returns the SPKI DER plus the raw subjectPublicKey bytes (for SKI).
function spkiDer(publicKey) {
	const jwk = publicKey.export({ format: "jwk" });
	if (jwk.kty === "RSA") {
		const rsaPublicKey = sequence(
			integerFromBytes(Buffer.from(jwk.n, "base64url")),
			integerFromBytes(Buffer.from(jwk.e, "base64url")),
		);
		return {
			der: sequence(
				sequence(oid(OID.rsaEncryption), nullValue()),
				bitString(rsaPublicKey),
			),
			publicKeyBytes: rsaPublicKey,
		};
	}
	if (jwk.kty === "EC" && jwk.crv === "P-256") {
		const point = Buffer.concat([
			Buffer.from([0x04]),
			Buffer.from(jwk.x, "base64url"),
			Buffer.from(jwk.y, "base64url"),
		]);
		return {
			der: sequence(
				sequence(oid(OID.ecPublicKey), oid(OID.prime256v1)),
				bitString(point),
			),
			publicKeyBytes: point,
		};
	}
	throw new Error(`unsupported public key type: ${jwk.kty} ${jwk.crv ?? ""}`.trim());
}

// RFC 5280 §4.2.1.2 method (1): SHA-1 of the subjectPublicKey bytes.
const keyIdentifier = (publicKeyBytes) =>
	crypto.createHash("sha1").update(publicKeyBytes).digest();

function signatureAlgorithmDer(keyType) {
	if (keyType === "rsa") {
		return sequence(oid(OID.sha256WithRSAEncryption), nullValue());
	}
	if (keyType === "ec") {
		// ecdsa-with-SHA256 parameters MUST be absent (RFC 5758).
		return sequence(oid(OID.ecdsaWithSHA256));
	}
	throw new Error(`unsupported CA key type: ${keyType} (need RSA or EC)`);
}

function randomSerial() {
	const serial = crypto.randomBytes(16);
	serial[0] &= 0x7f; // keep it positive without a padding byte
	if (serial.every((b) => b === 0)) serial[15] = 1;
	return integerFromBytes(serial);
}

function buildCertificate({
	subjectDer,
	issuerDer,
	spki,
	extensions,
	notBefore,
	notAfter,
	signingKey,
}) {
	const sigAlg = signatureAlgorithmDer(signingKey.asymmetricKeyType);
	const tbs = sequence(
		explicit(0, integer(2)), // version v3
		randomSerial(),
		sigAlg,
		issuerDer,
		sequence(derTime(notBefore), derTime(notAfter)),
		subjectDer,
		spki,
		explicit(3, sequence(...extensions)),
	);
	// RSA: PKCS#1 v1.5. EC: Node returns the DER ECDSA-Sig-Value by
	// default, which is exactly the X.509 signature format.
	const signature = crypto.sign("sha256", tbs, signingKey);
	return sequence(tbs, sigAlg, bitString(signature));
}

function toPem(label, der) {
	const base64 = der.toString("base64").replace(/(.{64})/g, "$1\n");
	return `-----BEGIN ${label}-----\n${base64}${base64.endsWith("\n") ? "" : "\n"}-----END ${label}-----\n`;
}

function pemToDer(pem, label) {
	const match = pem.match(
		new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`),
	);
	if (!match) throw new Error(`no ${label} PEM block found`);
	return Buffer.from(match[1].replace(/\s+/g, ""), "base64");
}

// ---------------------------------------------------------------------------
// Minimal DER parser (only to read back an existing CA certificate:
// subject for leaf issuer / subject_hash_old, SKI for leaf AKI)
// ---------------------------------------------------------------------------

function readTlv(buf, offset) {
	if (offset + 2 > buf.length) throw new Error("truncated DER");
	const tag = buf[offset];
	if ((tag & 0x1f) === 0x1f) throw new Error("multi-byte DER tags unsupported");
	let pos = offset + 1;
	const firstLengthByte = buf[pos++];
	let length;
	if (firstLengthByte < 0x80) {
		length = firstLengthByte;
	} else {
		const lengthBytes = firstLengthByte & 0x7f;
		if (lengthBytes === 0) throw new Error("indefinite DER length unsupported");
		if (lengthBytes > 4 || pos + lengthBytes > buf.length) {
			throw new Error("invalid DER length");
		}
		length = 0;
		for (let i = 0; i < lengthBytes; i++) length = length * 256 + buf[pos++];
	}
	const end = pos + length;
	if (end > buf.length) throw new Error("truncated DER");
	return {
		tag,
		raw: buf.subarray(offset, end),
		content: buf.subarray(pos, end),
		end,
	};
}

function readChildren(tlvNode) {
	const children = [];
	let offset = 0;
	const buf = tlvNode.content;
	while (offset < buf.length) {
		const child = readTlv(buf, offset);
		children.push(child);
		offset = child.end;
	}
	return children;
}

// Extract { subjectDer, ski, tbsDer, signature, sigAlgOidContent } from a
// certificate DER. SKI comes from the extension when present, else it is
// recomputed from the SPKI the same way we generate it.
function parseCertificate(der) {
	const cert = readTlv(der, 0);
	if (cert.tag !== 0x30 || cert.end !== der.length) {
		throw new Error("not a DER certificate");
	}
	const [tbs, sigAlg, signatureBits] = readChildren(cert);
	if (!tbs || !sigAlg || !signatureBits || signatureBits.tag !== 0x03) {
		throw new Error("malformed certificate");
	}
	const fields = readChildren(tbs);
	let i = fields[0]?.tag === 0xa0 ? 1 : 0; // optional [0] version
	// serial, signature, issuer, validity, subject, spki, ...
	const subject = fields[i + 4];
	const spki = fields[i + 5];
	if (!subject || subject.tag !== 0x30 || !spki || spki.tag !== 0x30) {
		throw new Error("malformed TBSCertificate");
	}

	let ski = null;
	for (const field of fields.slice(i + 6)) {
		if (field.tag !== 0xa3) continue;
		const [extensionsSeq] = readChildren(field);
		for (const ext of readChildren(extensionsSeq)) {
			const parts = readChildren(ext);
			const value = parts[parts.length - 1];
			if (
				parts[0].tag === 0x06 &&
				parts[0].content.equals(oidContent(OID.subjectKeyIdentifier)) &&
				value.tag === 0x04
			) {
				// extnValue wraps an OCTET STRING holding the key id.
				ski = Buffer.from(readTlv(value.content, 0).content);
			}
		}
	}
	if (!ski) {
		const [, publicKeyBits] = readChildren(spki);
		ski = keyIdentifier(publicKeyBits.content.subarray(1));
	}

	return {
		subjectDer: Buffer.from(subject.raw),
		ski,
		tbsDer: tbs.raw,
		signature: signatureBits.content.subarray(1),
		sigAlgOidContent: readChildren(sigAlg)[0].content,
	};
}

// ---------------------------------------------------------------------------
// Hostname / IP handling for SAN
// ---------------------------------------------------------------------------

function ipv4Bytes(ip) {
	return Buffer.from(ip.split(".").map(Number));
}

function ipv6Bytes(ip) {
	const addr = ip.split("%")[0]; // drop zone id
	const [head, tail] = addr.split("::");
	const parseGroups = (part) => {
		if (!part) return [];
		const groups = [];
		for (const piece of part.split(":")) {
			if (piece.includes(".")) {
				const v4 = ipv4Bytes(piece);
				groups.push(v4.readUInt16BE(0), v4.readUInt16BE(2));
			} else {
				groups.push(parseInt(piece, 16));
			}
		}
		return groups;
	};
	const headGroups = parseGroups(head);
	const tailGroups = tail === undefined ? [] : parseGroups(tail);
	const missing = 8 - headGroups.length - tailGroups.length;
	const groups = [
		...headGroups,
		...Array(Math.max(missing, 0)).fill(0),
		...tailGroups,
	];
	const bytes = Buffer.alloc(16);
	groups.forEach((group, i) => bytes.writeUInt16BE(group, i * 2));
	return bytes;
}

function normalizeHostname(hostname) {
	if (typeof hostname !== "string" || hostname.trim() === "") {
		throw new TypeError("hostname must be a non-empty string");
	}
	const host = hostname.trim().replace(/\.$/, "").toLowerCase();
	const ipVersion = net.isIP(host);
	if (ipVersion !== 0) return { host, ipVersion };
	if (host.length > 253) throw new Error(`hostname too long: ${hostname}`);
	for (const label of host.split(".")) {
		if (!/^[a-z0-9_-]{1,63}$/.test(label)) {
			throw new Error(`invalid hostname: ${hostname}`);
		}
	}
	return { host, ipVersion: 0 };
}

// ---------------------------------------------------------------------------
// CertificateAuthority
// ---------------------------------------------------------------------------

export class CertificateAuthority {
	#caKey;
	#subjectDer;
	#ski;
	/** @type {Map<string, { certPem: string, keyPem: string }>} */
	#leafCache = new Map();
	/** @type {string | null} */
	dataDir;
	/** @type {string} */
	caCertPem;
	/** @type {string} */
	caKeyPem;

	/** @param {{ dataDir?: string }} [options] */
	constructor({ dataDir } = {}) {
		this.dataDir = dataDir ?? null;
		if (dataDir) {
			fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
			fs.chmodSync(dataDir, 0o700);
			const certPath = path.join(dataDir, CA_CERT_FILE);
			const keyPath = path.join(dataDir, CA_KEY_FILE);
			const hasCert = fs.existsSync(certPath);
			const hasKey = fs.existsSync(keyPath);
			if (hasCert !== hasKey) {
				throw new Error(
					`${dataDir} contains only one of ${CA_CERT_FILE} / ${CA_KEY_FILE}; ` +
						"refusing to overwrite the existing file",
				);
			}
			if (hasCert) {
				this.caCertPem = ensureTrailingNewline(fs.readFileSync(certPath, "utf8"));
				this.caKeyPem = ensureTrailingNewline(fs.readFileSync(keyPath, "utf8"));
				fs.chmodSync(keyPath, 0o600);
			} else {
				this.#generateCa();
				// "wx": never clobber a CA another process just created.
				fs.writeFileSync(keyPath, this.caKeyPem, { mode: 0o600, flag: "wx" });
				fs.chmodSync(keyPath, 0o600);
				fs.writeFileSync(certPath, this.caCertPem, { mode: 0o644, flag: "wx" });
			}
		} else {
			this.#generateCa();
		}

		this.#caKey = crypto.createPrivateKey(this.caKeyPem);
		if (!["rsa", "ec"].includes(this.#caKey.asymmetricKeyType)) {
			throw new Error(
				`unsupported CA key type: ${this.#caKey.asymmetricKeyType} (need RSA or EC)`,
			);
		}
		const parsed = parseCertificate(pemToDer(this.caCertPem, "CERTIFICATE"));
		this.#subjectDer = parsed.subjectDer;
		this.#ski = parsed.ski;

		// If the cert is sha256-signed (everything we generate), make sure
		// the key actually belongs to it instead of failing at leaf time.
		const knownSigAlgs = [
			oidContent(OID.sha256WithRSAEncryption),
			oidContent(OID.ecdsaWithSHA256),
		];
		if (knownSigAlgs.some((content) => content.equals(parsed.sigAlgOidContent))) {
			const ok = crypto.verify(
				"sha256",
				parsed.tbsDer,
				crypto.createPublicKey(this.#caKey),
				parsed.signature,
			);
			if (!ok) {
				throw new Error("CA certificate and key do not match");
			}
		}
	}

	/** @param {string} dataDir @returns {CertificateAuthority} */
	static init(dataDir) {
		return new CertificateAuthority({ dataDir });
	}

	#generateCa() {
		const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
			modulusLength: 2048,
			publicExponent: 0x10001,
		});
		const subjectDer = nameDer([
			[OID.commonName, "legy-mock-proxy Local Root CA"],
			[OID.organizationName, "legy-mock-proxy"],
		]);
		const spki = spkiDer(publicKey);
		const now = Date.now();
		const der = buildCertificate({
			subjectDer,
			issuerDer: subjectDer,
			spki: spki.der,
			extensions: [
				extension(
					OID.basicConstraints,
					true,
					sequence(booleanTrue()), // cA=TRUE, no pathLenConstraint
				),
				extension(
					OID.keyUsage,
					true,
					keyUsageBitString([KU.keyCertSign, KU.cRLSign]),
				),
				extension(
					OID.subjectKeyIdentifier,
					false,
					octetString(keyIdentifier(spki.publicKeyBytes)),
				),
			],
			notBefore: new Date(now - BACKDATE_MS),
			notAfter: new Date(now + CA_VALIDITY_DAYS * 24 * 60 * 60 * 1000),
			signingKey: privateKey,
		});
		this.caCertPem = toPem("CERTIFICATE", der);
		this.caKeyPem = String(privateKey.export({ type: "pkcs8", format: "pem" }));
	}

	/**
	 * Issue (or return the cached) leaf certificate for one host.
	 * SAN is exactly the host — no wildcard. IPs get an iPAddress SAN.
	 * @returns {{ certPem: string, keyPem: string }}
	 */
	/** @param {string} hostname @returns {{ certPem: string, keyPem: string }} */
	leafFor(hostname) {
		const { host, ipVersion } = normalizeHostname(hostname);
		const cached = this.#leafCache.get(host);
		if (cached) return { ...cached };

		const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
			namedCurve: "P-256",
		});
		const spki = spkiDer(publicKey);
		// CN is capped at 64 chars; the SAN carries the host regardless.
		// With an empty subject the SAN must be critical (RFC 5280).
		const subjectDer =
			host.length <= 64
				? nameDer([[OID.commonName, host]])
				: sequence();
		const generalName =
			ipVersion === 4
				? implicitPrimitive(7, ipv4Bytes(host)) // iPAddress
				: ipVersion === 6
					? implicitPrimitive(7, ipv6Bytes(host))
					: implicitPrimitive(2, Buffer.from(host, "ascii")); // dNSName (IA5)
		const now = Date.now();
		const der = buildCertificate({
			subjectDer,
			issuerDer: this.#subjectDer,
			spki: spki.der,
			extensions: [
				extension(OID.basicConstraints, true, sequence()), // cA=FALSE
				extension(
					OID.keyUsage,
					true,
					// ECDSA leaf: digitalSignature only.
					keyUsageBitString([KU.digitalSignature]),
				),
				extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
				extension(
					OID.subjectAltName,
					host.length > 64,
					sequence(generalName),
				),
				extension(
					OID.subjectKeyIdentifier,
					false,
					octetString(keyIdentifier(spki.publicKeyBytes)),
				),
				extension(
					OID.authorityKeyIdentifier,
					false,
					sequence(implicitPrimitive(0, this.#ski)), // keyIdentifier [0]
				),
			],
			notBefore: new Date(now - BACKDATE_MS),
			notAfter: new Date(now + LEAF_VALIDITY_DAYS * 24 * 60 * 60 * 1000),
			signingKey: this.#caKey,
		});
		const leaf = {
			certPem: toPem("CERTIFICATE", der),
			keyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })),
		};
		this.#leafCache.set(host, leaf);
		return { ...leaf };
	}

	/**
	 * OpenSSL subject_hash_old: first 4 bytes of MD5(subject Name DER)
	 * as a little-endian uint32, 8 lowercase hex digits. This is the
	 * file name Android's cacerts store expects (`<hash>.0`).
	 *
	 * Note the "_old" algorithm hashes the Name DER exactly as encoded
	 * in the certificate — no canonicalization (that is the newer
	 * SHA-1 subject_hash). Verified against `openssl x509
	 * -subject_hash_old` for both UTF8String and PrintableString
	 * subjects, so no canonical form is needed here.
	 */
	/** @returns {string} */
	subjectHashOld() {
		const digest = crypto.createHash("md5").update(this.#subjectDer).digest();
		return digest.readUInt32LE(0).toString(16).padStart(8, "0");
	}

	/**
	 * Write the CA certificate as `<subject_hash_old>.0` into dir
	 * (created if needed) for installation into Android's system trust
	 * store. Returns the file path.
	 */
	/** @param {string} dir @returns {string} file path */
	exportAndroid(dir) {
		if (!dir) throw new TypeError("exportAndroid(dir) requires a directory");
		fs.mkdirSync(dir, { recursive: true });
		const filePath = path.join(dir, `${this.subjectHashOld()}.0`);
		fs.writeFileSync(filePath, this.caCertPem, { mode: 0o644 });
		return filePath;
	}
}

/** @param {string} text @returns {string} */
function ensureTrailingNewline(text) {
	return text.endsWith("\n") ? text : text + "\n";
}
