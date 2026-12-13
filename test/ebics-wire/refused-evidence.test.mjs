// Critic W4: an answer the wire REFUSES as a `protocol_error` leaves its raw bytes in the same capped
// untrusted-bytes folder as an `untrusted_response`. The unsigned-by-design answers to HEV, INI, HIA and
// HPB are exactly where a strict-reader mismatch with ZKB would show first at the test platform (R1a),
// so a refusal there must leave evidence a fixed TILL version can read again. A refused HPB keeps its
// decrypted order data too (the bank's PUBLIC keys only). Each file is private and at most 4 MiB.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { untrustedFolder } from '../../dist/ebics-wire/untrusted.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { activeChannel, connectionRef, statementsZip } from './support/harness.mjs';

const td = new TextDecoder();

function kindOf(body) {
  const xml = td.decode(body);
  if (xml.includes('<ebicsHEVRequest')) return 'HEV';
  const admin = /<AdminOrderType>([A-Z0-9]+)<\/AdminOrderType>/.exec(xml);
  return admin ? admin[1] : 'OTHER';
}

/** A bank behind a proxy that rewrites the answer to one kind of request, and a wire that keeps evidence. */
function setup({ rewrite = {}, bank: bankOpts = {} } = {}) {
  const untrustedDir = mkdtempSync(join(tmpdir(), 'ebics-refused-'));
  const bank = createMockBank(bankOpts);
  const keystore = createTestKeystore();
  const { keyRef } = keystore.generate({ keyLength: 2048 });
  const http = {
    post: (_url, body) => {
      const out = bank.handle(body);
      const fn = rewrite[kindOf(body)];
      return fn ? Buffer.from(fn(td.decode(out)), 'utf8') : out;
    },
  };
  const wire = createEbicsWire({ keystore, http, untrustedDir });
  return { bank, wire, connection: connectionRef(keyRef), untrustedDir };
}

const kept = (dir) => readdirSync(dir).filter((f) => f.endsWith('.xml')).sort();

test('a refused INI answer (a comment banner the strict reader will not read) keeps its raw bytes', () => {
  const banner = (xml) => xml.replace('<ebicsKeyManagementResponse', '<!-- ZKB --><ebicsKeyManagementResponse');
  const { wire, connection, untrustedDir } = setup({ rewrite: { INI: banner } });
  const res = wire({ connection, orderType: 'INI' });
  assert.equal(res.reason, 'protocol_error');
  assert.match(res.detail, /^structure_refused: comment refused/);
  const files = kept(untrustedDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /-INI-Unsigned-structure_refused\.xml$/);
  assert.match(readFileSync(join(untrustedDir, files[0]), 'utf8'), /^<\?xml[^>]*\?><!-- ZKB --><ebicsKeyManagementResponse /, 'the exact bytes the bank sent');
  assert.equal(statSync(join(untrustedDir, files[0])).mode & 0o777, 0o600, 'a private file');
});

test('a refused HIA answer (a gateway page) keeps its raw bytes', () => {
  const { wire, connection, untrustedDir } = setup({ rewrite: { HIA: () => '<html><body>502 Bad Gateway</body></html>' } });
  assert.equal(wire({ connection, orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection, orderType: 'HIA' }).reason, 'protocol_error');
  const files = kept(untrustedDir);
  assert.equal(files.length, 1, 'the confirmed INI left nothing');
  assert.match(files[0], /-HIA-Unsigned-not_well_formed\.xml$/);
  assert.equal(readFileSync(join(untrustedDir, files[0]), 'utf8'), '<html><body>502 Bad Gateway</body></html>');
});

test('an unreadable HEV answer keeps its raw bytes', () => {
  const { wire, connection, untrustedDir } = setup({ rewrite: { HEV: (xml) => xml.replace('<ebicsHEVResponse', '<!-- banner --><ebicsHEVResponse') } });
  assert.deepEqual(wire({ connection, orderType: 'HEV' }), { ok: false, reason: 'protocol_error', detail: 'unreadable HEV response' });
  const files = kept(untrustedDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /-HEV-Unsigned-unreadable_hev_response\.xml$/);
  assert.match(readFileSync(join(untrustedDir, files[0]), 'utf8'), /<!-- banner -->/);
});

test('an HPB answer in a shape the reader refuses (an unused S002 declaration, critic W3) keeps its raw bytes', () => {
  const jaxb = (xml) => xml.replace('<ebicsKeyManagementResponse ', '<ebicsKeyManagementResponse xmlns:ns3="http://www.ebics.org/S002" ');
  const { wire, connection, untrustedDir } = setup({ rewrite: { HPB: jaxb } });
  assert.equal(wire({ connection, orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection, orderType: 'HIA' }).ok, true);
  const res = wire({ connection, orderType: 'HPB' });
  assert.equal(res.reason, 'protocol_error');
  assert.match(res.detail, /^structure_refused: namespace "http:\/\/www\.ebics\.org\/S002" is not admitted/);
  const files = kept(untrustedDir);
  assert.deepEqual(files.map((f) => f.replace(/^.*-HPB-/, 'HPB-')), ['HPB-Unsigned-structure_refused.xml']);
  assert.match(readFileSync(join(untrustedDir, files[0]), 'utf8'), /xmlns:ns3="http:\/\/www\.ebics\.org\/S002"/);
});

test('an HPB whose order data will not parse keeps the raw answer AND the decrypted order data', () => {
  const extra = (xml) => xml.replace('</HPBResponseOrderData>', '<Extra>x</Extra></HPBResponseOrderData>');
  const { wire, connection, untrustedDir } = setup({ bank: { hpbOrderData: extra } });
  assert.equal(wire({ connection, orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection, orderType: 'HIA' }).ok, true);
  const res = wire({ connection, orderType: 'HPB' });
  assert.equal(res.reason, 'protocol_error');
  assert.match(res.detail, /^unreadable_hpb_order_data: /);
  const files = kept(untrustedDir);
  assert.equal(files.length, 2);
  const orderData = files.find((f) => /-HPB-OrderData-unreadable_hpb_order_data\.xml$/.test(f));
  const answer = files.find((f) => /-HPB-Unsigned-unreadable_hpb_order_data\.xml$/.test(f));
  assert.ok(orderData && answer, files.join(' '));
  assert.match(readFileSync(join(untrustedDir, orderData), 'utf8'), /<Extra>x<\/Extra><\/HPBResponseOrderData>$/, 'the plaintext, readable');
  assert.match(readFileSync(join(untrustedDir, answer), 'utf8'), /<ebicsKeyManagementResponse /, 'the encrypted answer as sent');
});

test('an HPB answer whose order data inflates beyond its cap keeps its raw bytes', () => {
  const { wire, connection, untrustedDir } = setup({ bank: { hpbPadding: 2 * 1024 * 1024 } });
  assert.equal(wire({ connection, orderType: 'INI' }).ok, true);
  assert.equal(wire({ connection, orderType: 'HIA' }).ok, true);
  assert.deepEqual(wire({ connection, orderType: 'HPB' }), { ok: false, reason: 'protocol_error', detail: 'order_data_integrity' });
  assert.match(kept(untrustedDir).join(' '), /-HPB-Unsigned-order_data_integrity\.xml$/);
});

test('a download answer that is not XML at all keeps its raw bytes too', () => {
  const untrustedDir = mkdtempSync(join(tmpdir(), 'ebics-refused-'));
  const { bank, wire, connection } = activeChannel({ wire: { untrustedDir } });
  bank.offerStatements(statementsZip().bytes);
  bank.nextResponse('garbage');
  assert.equal(wire({ connection, orderType: 'BTD' }).reason, 'protocol_error');
  const files = kept(untrustedDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /-BTD-Initialisation-not_well_formed\.xml$/);
});

test('one kept answer holds at most its cap and says so in its name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ebics-refused-'));
  const keeper = untrustedFolder(dir, { maxBytes: 8 });
  keeper.keep({ orderType: 'BTD', phase: 'Initialisation', detail: 'order_data_integrity', bytes: Buffer.from('0123456789abcdef') });
  keeper.keep({ orderType: 'HPB', phase: 'Unsigned', detail: 'structure_refused', bytes: Buffer.from('01234567') });
  const files = kept(dir);
  assert.equal(files.length, 2);
  assert.match(files[0], /-BTD-Initialisation-order_data_integrity-truncated\.xml$/);
  assert.equal(readFileSync(join(dir, files[0]), 'utf8'), '01234567');
  assert.match(files[1], /-HPB-Unsigned-structure_refused\.xml$/, 'exactly at the cap is whole');
});
