'use strict';
/**
 * Local certificate authority for TLS interception.
 *
 * On first run we generate a CA (key + self-signed cert) under data/ca/.
 * For every host the browser asks for over CONNECT we mint a leaf certificate
 * signed by that CA. One single leaf key pair is reused for every host (this is
 * what mitmproxy/Burp do too) so minting a new host certificate costs ~ms
 * instead of seconds.
 *
 * The CA is only trusted inside this app's browser session (see main.js,
 * setCertificateVerifyProc); nothing is installed into the Windows store.
 */
const fs = require('fs');
const path = require('path');
const forge = require('node-forge');

const CA_CN = 'Mini Browser CA';
const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

function pemPair(dir, name) {
  return {
    key: path.join(dir, `${name}.key.pem`),
    crt: path.join(dir, `${name}.crt.pem`),
  };
}

function randomSerial() {
  // Positive, <= 20 bytes.
  return '00' + forge.util.bytesToHex(forge.random.getBytesSync(16));
}

class CertAuthority {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'ca');
    this.leafDir = path.join(this.dir, 'hosts');
    fs.mkdirSync(this.leafDir, { recursive: true });
    this.cache = new Map();   // host -> {key, cert} (PEM strings)
    this.ca = null;           // {key, cert, keyPem, certPem}
    this.leafKeys = null;     // reused leaf key pair
  }

  init() {
    this._loadOrCreateCA();
    this._loadOrCreateLeafKey();
    return this;
  }

  get caCertPem() { return this.ca.certPem; }
  get caCertPath() { return pemPair(this.dir, 'ca').crt; }

  /** Fingerprint shown in the UI so the user can check what they trust. */
  get caFingerprint() {
    const der = forge.asn1.toDer(forge.pki.certificateToAsn1(this.ca.cert)).getBytes();
    const md = forge.md.sha256.create();
    md.update(der);
    return md.digest().toHex().replace(/(..)(?=.)/g, '$1:').toUpperCase();
  }

  get caValidTo() { return this.ca.cert.validity.notAfter; }

  _loadOrCreateCA() {
    const p = pemPair(this.dir, 'ca');
    if (fs.existsSync(p.key) && fs.existsSync(p.crt)) {
      const keyPem = fs.readFileSync(p.key, 'utf8');
      const certPem = fs.readFileSync(p.crt, 'utf8');
      try {
        const cert = forge.pki.certificateFromPem(certPem);
        if (cert.validity.notAfter > new Date()) {
          this.ca = { key: forge.pki.privateKeyFromPem(keyPem), cert, keyPem, certPem };
          return;
        }
      } catch { /* regenerate below */ }
    }
    this.ca = this._createCA();
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(p.key, this.ca.keyPem, 'utf8');
    fs.writeFileSync(p.crt, this.ca.certPem, 'utf8');
    // host certs signed by the previous CA are now worthless
    for (const f of fs.readdirSync(this.leafDir)) fs.rmSync(path.join(this.leafDir, f));
  }

  _createCA() {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = randomSerial();
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000);
    const attrs = [
      { name: 'commonName', value: CA_CN },
      { name: 'organizationName', value: 'Mini Browser (local interception)' },
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      { name: 'subjectKeyIdentifier' },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    return {
      key: keys.privateKey,
      cert,
      keyPem: forge.pki.privateKeyToPem(keys.privateKey),
      certPem: forge.pki.certificateToPem(cert),
    };
  }

  _loadOrCreateLeafKey() {
    const p = pemPair(this.dir, 'leaf');
    if (fs.existsSync(p.key)) {
      try {
        const keyPem = fs.readFileSync(p.key, 'utf8');
        const privateKey = forge.pki.privateKeyFromPem(keyPem);
        this.leafKeys = {
          privateKey,
          publicKey: forge.pki.setRsaPublicKey(privateKey.n, privateKey.e),
          keyPem,
        };
        return;
      } catch { /* regenerate */ }
    }
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
    fs.writeFileSync(p.key, keyPem, 'utf8');
    this.leafKeys = { privateKey: keys.privateKey, publicKey: keys.publicKey, keyPem };
  }

  /** Certificate + key (PEM) for `host`, minted and cached on demand. */
  certFor(host) {
    const name = String(host || '').toLowerCase().replace(/[^a-z0-9.\-_]/g, '_') || 'unknown';
    const hit = this.cache.get(name);
    if (hit) return hit;

    const file = path.join(this.leafDir, `${name}.crt.pem`);
    if (fs.existsSync(file)) {
      try {
        const certPem = fs.readFileSync(file, 'utf8');
        if (forge.pki.certificateFromPem(certPem).validity.notAfter > new Date()) {
          const pair = { key: this.leafKeys.keyPem, cert: certPem };
          this.cache.set(name, pair);
          return pair;
        }
      } catch { /* re-mint */ }
    }

    const certPem = this._mint(host);
    fs.writeFileSync(file, certPem, 'utf8');
    const pair = { key: this.leafKeys.keyPem, cert: certPem };
    this.cache.set(name, pair);
    return pair;
  }

  _mint(host) {
    const cert = forge.pki.createCertificate();
    cert.publicKey = this.leafKeys.publicKey;
    cert.serialNumber = randomSerial();
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 397 * 24 * 3600 * 1000);
    cert.setSubject([
      { name: 'commonName', value: host },
      { name: 'organizationName', value: 'Mini Browser intercepted' },
    ]);
    cert.setIssuer(this.ca.cert.subject.attributes);
    const altNames = IP_RE.test(host)
      ? [{ type: 7, ip: host }]
      : [{ type: 2, value: host }, { type: 2, value: `*.${host}` }];
    cert.setExtensions([
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
      { name: 'authorityKeyIdentifier', keyIdentifier: this.ca.cert.generateSubjectKeyIdentifier().getBytes() },
    ]);
    cert.sign(this.ca.key, forge.md.sha256.create());
    return forge.pki.certificateToPem(cert);
  }
}

module.exports = { CertAuthority, CA_CN };
