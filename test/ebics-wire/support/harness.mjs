/**
 * Shared test harness: a connection ref, the pin the core would hold, and the ceremony the core runs
 * (INI, HIA, HPB, the reviewed pin) so a download test starts from an `active` channel.
 */

import assert from 'node:assert/strict';

import { createEbicsTransport, createEbicsWire } from '../../../dist/ebics-wire/index.js';
import { createMockBank } from '../mock-bank/mock-bank.mjs';
import { createTestKeystore } from '../keystore/test-keystore.mjs';
import { buildZip } from '../mock-bank/zip.mjs';
import { splitStatement, statementChain, syntheticIban } from './camt053.mjs';

export function connectionRef(keyRef, extra = {}) {
  return {
    hostUrl: 'https://mock.bank.local/ebicsweb',
    hostId: 'ZKBKCHZZ',
    partnerId: 'PARTNER01',
    userIdEbics: 'USER01',
    protocolVersion: 'H005',
    keyRef,
    ...extra,
  };
}

/** The PIN the core would hold for a mock bank after the human review (HPB carries no A005). */
export function pinOf(bank) {
  return { electronicSignature: '', ...bank.bankHashes() };
}

/**
 * Run the ceremony the core runs: INI, HIA (separate legs), HPB through `createEbicsTransport`, then
 * pin exactly what HPB reported. Returns the connection ref with the pin, as the core passes it.
 */
export function activate(wire, keyRef, extra = {}) {
  const connection = connectionRef(keyRef, extra);
  const ini = wire({ connection, orderType: 'INI' });
  assert.equal(ini.ok, true, `INI: ${JSON.stringify(ini)}`);
  const hia = wire({ connection, orderType: 'HIA' });
  assert.equal(hia.ok, true, `HIA: ${JSON.stringify(hia)}`);
  const fetched = createEbicsTransport({ wire }).fetchBankKeys({ connection });
  assert.equal(fetched.ok, true, `HPB: ${JSON.stringify(fetched)}`);
  return { ...connection, bankKeyHashes: { electronicSignature: '', ...fetched.bankKeyHashes } };
}

/** A fresh bank, keystore and wire, activated. */
export function activeChannel(opts = {}) {
  const bank = createMockBank(opts.bank ?? {});
  const keystore = opts.keystore ?? createTestKeystore();
  const { keyRef } = keystore.generate({ keyLength: 2048 });
  const http = opts.http ? opts.http(bank) : bank.httpPort;
  const wire = createEbicsWire({ keystore, http, ...(opts.wire ?? {}) });
  const connection = activate(wire, keyRef);
  return { bank, keystore, keyRef, wire, connection };
}

/**
 * The synthetic feed situations A36 section 7 (R0) asks the mock to serve, each as one EOP container:
 * a two-statement sequence, a gap (a missing day between two), a year turn (number 1 after the last
 * number of the year), and a split statement (two pages under `GrpHdr/MsgPgntn`). The wire hands each
 * over byte for byte; the successor rule that reads them is the core's (A36 section 4.4).
 */
export function feedFixtures() {
  const iban = syntheticIban(4711);
  const pack = (docs, zip = {}) => buildZip(docs.map((d, k) => ({ name: `camt.053_${iban}_${k + 1}.xml`, data: d })), zip);
  const run = statementChain({
    iban,
    firstSeq: 250,
    firstDate: '2026-12-29',
    opening: 500_000,
    days: [{ entries: [{ minor: 1_000 }] }, { entries: [{ minor: -400 }] }, { entries: [] }, { entries: [{ minor: 2_500 }] }, { entries: [{ minor: 75 }] }],
  });
  const [d29, d30, d31, jan1, jan2] = run;
  return {
    sequence: { statements: [d29, d30], bytes: pack([d29.bytes, d30.bytes]) },
    gap: { statements: [d29, d31], bytes: pack([d29.bytes, d31.bytes], { deflate: true }) },
    yearTurn: { statements: [d31, jan1, jan2], bytes: pack([d31.bytes, jan1.bytes, jan2.bytes], { dataDescriptor: true }) },
    split: {
      statements: [],
      bytes: pack(splitStatement({ iban, seq: 3, date: '2027-01-03', opening: jan2.closing, entries: [{ minor: 100 }, { minor: 200 }, { minor: -50 }] })),
    },
  };
}

/** A synthetic EOP container: `n` consecutive day-end statements for one synthetic account. */
export function statementsZip({ n = 2, firstSeq = 187, firstDate = '2026-10-01', zip = {} } = {}) {
  const iban = syntheticIban(4711);
  const chain = statementChain({
    iban,
    firstSeq,
    firstDate,
    opening: 1_234_500,
    days: Array.from({ length: n }, (_, k) => ({ entries: [{ minor: 10_000 + k }, { minor: -2_500 }] })),
  });
  return { chain, bytes: buildZip(chain.map((s) => ({ name: s.name, data: s.bytes })), zip) };
}
