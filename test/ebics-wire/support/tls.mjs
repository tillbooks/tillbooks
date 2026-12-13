// A loopback TLS server certificate for the suites, GENERATED AT TEST TIME: a fresh RSA 2048 pair and a
// self-signed certificate for localhost and 127.0.0.1, written to a temporary folder that is removed
// when the process exits. No TLS key is committed. The certificate is trusted only by the test that
// passes it as the wire's extra anchor, and the wire accepts an extra anchor for loopback hosts only.

import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { selfSignedCertificate } from './x509.mjs';

function pem(label, der) {
  const b64 = Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n').trimEnd();
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

let made = null;

/** `{ certPath, keyPath, cert }`: one pair per process, created on first use. */
export function loopbackTls() {
  if (made !== null) return made;
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = selfSignedCertificate(pair, { commonName: 'localhost', purpose: 'ca', keyUsage: false, loopbackSan: true });
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-tls-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  const cert = Buffer.from(pem('CERTIFICATE', der), 'ascii');
  writeFileSync(certPath, cert, { mode: 0o600 });
  writeFileSync(keyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  made = { certPath, keyPath, cert };
  return made;
}
