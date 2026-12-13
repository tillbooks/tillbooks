// HEV (version negotiation) against the mock bank: an unauthenticated H000 request; H005 offered =>
// ok, anything else => refused, NEVER a silent H004 fallback (A36 D-A36.2). SPR was cut with the
// upload path (A36 D-A36.12: a block is local, SPR needs the ES key that OD-2 never keeps).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { serializeHevRequest, parseHevResponse } from '../../dist/ebics-wire/protocol/hev.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const keystore = createTestKeystore();
const { keyRef } = keystore.generate({ keyLength: 2048 });

function connection() {
  return {
    hostUrl: 'https://mock.bank.local/ebics',
    hostId: 'ZKBKCHZZ',
    partnerId: 'PARTNER01',
    userIdEbics: 'USER01',
    protocolVersion: 'H005',
    keyRef,
  };
}

/* ------------------------------------------------------------------------ HEV */

test('HEV: a bank offering H005 lets the wire proceed', () => {
  const bank = createMockBank({ hevVersions: ['H004', 'H005'] });
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  assert.deepEqual(wire({ connection: connection(), orderType: 'HEV' }), { ok: true, responseBase64: '' });
  const hev = bank.state.requests.find((r) => r.kind === 'HEV');
  assert.match(hev.xml, /<ebicsHEVRequest xmlns="http:\/\/www\.ebics\.org\/H000"><HostID>ZKBKCHZZ<\/HostID><\/ebicsHEVRequest>/);
  assert.ok(!/AuthSignature|Nonce|Timestamp/.test(hev.xml), 'HEV is unauthenticated, HostID only');
});

test('HEV: an H004-only bank is unsupported_ebics_version, NEVER a silent fallback (A36 D-A36.2)', () => {
  const bank = createMockBank({ hevVersions: ['H004'] });
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  assert.deepEqual(wire({ connection: connection(), orderType: 'HEV' }), { ok: false, reason: 'unsupported_ebics_version', detail: 'H004' });
});

test('HEV: a bank offering no version is unsupported_ebics_version', () => {
  const bank = createMockBank({ hevVersions: [] });
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  assert.deepEqual(wire({ connection: connection(), orderType: 'HEV' }), { ok: false, reason: 'unsupported_ebics_version', detail: 'none' });
});

test('HEV: a host that does not know the HostID answers a raw code (091011), never a version list', () => {
  const answer = Buffer.from(
    '<ebicsHEVResponse xmlns="http://www.ebics.org/H000"><SystemReturnCode><ReturnCode>091011</ReturnCode>' +
      '<ReportText>[EBICS_INVALID_HOST_ID]</ReportText></SystemReturnCode></ebicsHEVResponse>',
  );
  const wire = createEbicsWire({ keystore, http: { post: () => answer } });
  assert.deepEqual(wire({ connection: connection(), orderType: 'HEV' }), { ok: false, reason: 'bank_code', codes: { technical: '091011', business: null } });
});

test('the HEV request and response parser agree with the golden H000 fixtures', () => {
  const requestFixture = readFileSync(join(here, 'vectors', 'ebics.h000.hev-request.xml'), 'utf8');
  const fixtureBody = requestFixture.slice(requestFixture.indexOf('<ebicsHEVRequest')).trim();
  const emitted = Buffer.from(serializeHevRequest('ZKBKCHZZ')).toString('utf8');
  assert.equal(emitted, `<?xml version="1.0" encoding="UTF-8"?>${fixtureBody.replace(/>\s+</g, '><')}`);

  const responseFixture = readFileSync(join(here, 'vectors', 'ebics.h000.hev-response.xml'), 'utf8');
  // The fixture opens with a documentation comment; a bank's answer carries none (the tokenizer refuses one).
  assert.equal(parseHevResponse(responseFixture), null, 'a comment is refused');
  const parsed = parseHevResponse(responseFixture.replace(/<!--[\s\S]*?-->\s*/, ''));
  assert.deepEqual(parsed, { returnCode: '000000', versions: ['H004', 'H005'] });
});
