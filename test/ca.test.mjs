import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { CertificateAuthority } from "../src/ca.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function tempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legy-mock-proxy-ca-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("CA generation (in-memory)", () => {
	const ca = new CertificateAuthority();
	assert.match(ca.caCertPem, /^-----BEGIN CERTIFICATE-----\n/);
	assert.match(ca.caKeyPem, /^-----BEGIN PRIVATE KEY-----\n/);

	const cert = new crypto.X509Certificate(ca.caCertPem);
	assert.equal(cert.ca, true);
	assert.match(cert.subject, /CN=legy-mock-proxy Local Root CA/);
	assert.equal(cert.issuer, cert.subject); // self-signed
	assert.equal(cert.verify(cert.publicKey), true);

	const key = crypto.createPrivateKey(ca.caKeyPem);
	assert.equal(key.asymmetricKeyType, "rsa");
	assert.equal(key.asymmetricKeyDetails.modulusLength, 2048);

	const validityDays =
		(Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / DAY_MS;
	assert.ok(validityDays > 3650 && validityDays < 3652, `${validityDays}`);
});

test("leaf issuance: SAN, issuer, cache, IP hosts", () => {
	const ca = new CertificateAuthority();
	const caCert = new crypto.X509Certificate(ca.caCertPem);

	const leaf = ca.leafFor("legy-jp.line-apps.com");
	const leafCert = new crypto.X509Certificate(leaf.certPem);
	assert.equal(leafCert.ca, false);
	assert.equal(leafCert.subjectAltName, "DNS:legy-jp.line-apps.com");
	assert.equal(leafCert.checkHost("legy-jp.line-apps.com"), "legy-jp.line-apps.com");
	assert.equal(leafCert.checkHost("other.line-apps.com"), undefined);
	assert.equal(leafCert.checkIssued(caCert), true);
	assert.equal(leafCert.verify(caCert.publicKey), true);
	// Extended key usage: serverAuth.
	assert.deepEqual(leafCert.keyUsage, ["1.3.6.1.5.5.7.3.1"]);

	const leafKey = crypto.createPrivateKey(leaf.keyPem);
	assert.equal(leafKey.asymmetricKeyType, "ec");
	assert.equal(leafKey.asymmetricKeyDetails.namedCurve, "prime256v1");

	const validityDays =
		(Date.parse(leafCert.validTo) - Date.parse(leafCert.validFrom)) / DAY_MS;
	assert.ok(validityDays > 90 && validityDays <= 397, `${validityDays}`);

	// Cached per host (case / trailing dot normalized), distinct per host.
	assert.equal(ca.leafFor("legy-jp.line-apps.com").certPem, leaf.certPem);
	assert.equal(ca.leafFor("LEGY-JP.line-apps.com.").certPem, leaf.certPem);
	assert.notEqual(ca.leafFor("gf.line.naver.jp").certPem, leaf.certPem);

	// IP hosts get an iPAddress SAN, not dNSName.
	const ipLeaf = new crypto.X509Certificate(ca.leafFor("192.168.1.1").certPem);
	assert.equal(ipLeaf.subjectAltName, "IP Address:192.168.1.1");
	assert.equal(ipLeaf.checkIP("192.168.1.1"), "192.168.1.1");
	const ip6Leaf = new crypto.X509Certificate(ca.leafFor("::1").certPem);
	assert.match(ip6Leaf.subjectAltName, /^IP Address:/);
	assert.equal(ip6Leaf.checkIP("::1"), "::1");

	// Host longer than the 64-char CN limit: SAN still carries it.
	const longHost = `${"a".repeat(63)}.example.com`;
	const longLeaf = new crypto.X509Certificate(ca.leafFor(longHost).certPem);
	assert.equal(longLeaf.subjectAltName, `DNS:${longHost}`);
	assert.equal(longLeaf.checkHost(longHost), longHost);

	assert.throws(() => ca.leafFor("*.example.com"), /invalid hostname/);
	assert.throws(() => ca.leafFor("exa mple.com"), /invalid hostname/);
	assert.throws(() => ca.leafFor(""), /non-empty/);
});

test("TLS handshake with leaf issued by the CA", async (t) => {
	const ca = new CertificateAuthority();
	const leaf = ca.leafFor("legy-jp.line-apps.com");
	const server = tls.createServer(
		{ cert: leaf.certPem, key: leaf.keyPem },
		(socket) => socket.pipe(socket),
	);
	server.on("tlsClientError", () => {});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const { port } = server.address();

	const socket = tls.connect({
		port,
		host: "127.0.0.1",
		servername: "legy-jp.line-apps.com",
		ca: ca.caCertPem,
		rejectUnauthorized: true,
	});
	t.after(() => socket.destroy());
	await new Promise((resolve, reject) => {
		socket.once("secureConnect", resolve);
		socket.once("error", reject);
	});
	assert.equal(socket.authorized, true);
	const echoed = new Promise((resolve) => socket.once("data", resolve));
	socket.write("ping");
	assert.equal((await echoed).toString(), "ping");
	socket.end();

	// Without trusting our CA the same leaf must be rejected.
	const untrusted = tls.connect({
		port,
		host: "127.0.0.1",
		servername: "legy-jp.line-apps.com",
		rejectUnauthorized: true,
	});
	t.after(() => untrusted.destroy());
	await assert.rejects(
		new Promise((resolve, reject) => {
			untrusted.once("secureConnect", resolve);
			untrusted.once("error", reject);
		}),
		/self-signed|unable to verify|certificate/i,
	);
});

test("subjectHashOld and Android export", (t) => {
	const ca = new CertificateAuthority();
	const hash = ca.subjectHashOld();
	assert.match(hash, /^[0-9a-f]{8}$/);
	// Subject is fixed (CN=legy-mock-proxy Local Root CA, O=legy-mock-proxy), so the
	// hash is deterministic. Verified against
	// `openssl x509 -subject_hash_old`.
	assert.equal(hash, "0ae7a709");

	const dir = path.join(tempDir(t), "cacerts");
	const filePath = ca.exportAndroid(dir);
	assert.equal(filePath, path.join(dir, "0ae7a709.0"));
	assert.equal(fs.readFileSync(filePath, "utf8"), ca.caCertPem);
});

test("persistence: generate, save with tight modes, reload same CA", (t) => {
	const dataDir = path.join(tempDir(t), "data");
	const ca = new CertificateAuthority({ dataDir });

	const certPath = path.join(dataDir, "ca-cert.pem");
	const keyPath = path.join(dataDir, "ca-key.pem");
	assert.equal(fs.readFileSync(certPath, "utf8"), ca.caCertPem);
	assert.equal(fs.readFileSync(keyPath, "utf8"), ca.caKeyPem);
	assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
	assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);

	const reloaded = CertificateAuthority.init(dataDir);
	assert.equal(reloaded.caCertPem, ca.caCertPem);
	assert.equal(reloaded.caKeyPem, ca.caKeyPem);
	assert.equal(reloaded.subjectHashOld(), ca.subjectHashOld());

	// Leaves from the reloaded CA chain to the original CA certificate.
	const leafCert = new crypto.X509Certificate(
		reloaded.leafFor("obs.line-apps.com").certPem,
	);
	assert.equal(
		leafCert.verify(new crypto.X509Certificate(ca.caCertPem).publicKey),
		true,
	);
});

test("persistence: partial or mismatched files are refused", (t) => {
	const partialDir = path.join(tempDir(t), "partial");
	fs.mkdirSync(partialDir, { recursive: true });
	const ca = new CertificateAuthority();
	fs.writeFileSync(path.join(partialDir, "ca-cert.pem"), ca.caCertPem);
	assert.throws(
		() => new CertificateAuthority({ dataDir: partialDir }),
		/only one of/,
	);

	const mismatchDir = path.join(tempDir(t), "mismatch");
	fs.mkdirSync(mismatchDir, { recursive: true });
	const other = new CertificateAuthority();
	fs.writeFileSync(path.join(mismatchDir, "ca-cert.pem"), ca.caCertPem);
	fs.writeFileSync(path.join(mismatchDir, "ca-key.pem"), other.caKeyPem);
	assert.throws(
		() => new CertificateAuthority({ dataDir: mismatchDir }),
		/do not match/,
	);
});
