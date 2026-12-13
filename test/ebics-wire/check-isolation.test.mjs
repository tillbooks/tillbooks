// Critic W7: checks whose removal left the gate green. Each case below is a GENUINELY signed answer (or,
// for the unsigned-by-design HPB, a genuine key-management answer) whose ONE defect is the one under
// test, so that exactly one check stands between it and success. Where a check has a twin that would
// refuse the same answer later (M2/M2b, M6, C11), the case is built so each twin is seen alone: a
// download of several segments must be refused BEFORE a transfer is requested, and HPB exercises the
// decryption-side twin, which has no earlier check in front of it.
//
//   M8   the phase of a signed answer, for each of the three phases
//   C3   an initialisation must carry SegmentNumber 1
//   C5   a transfer answer must not carry a DataEncryptionInfo (a second key)
//   C6   a leaf takes no attribute it does not own (signed and key-management answers)
//   C11  the EncryptionPubKeyDigest must be Version E002, Algorithm SHA-256 (both twins)
//   C12  an initialisation must carry the DataEncryptionInfo
//   M2   CanonicalizationMethod alone declaring exclusive C14N; M2b the Transform alone
//   M6   the own-E002 digest refused before the segments are fetched (its decryption twin is in
//        hpb.test.mjs: "an HPB answer encrypted to another key")

import test from 'node:test';
import assert from 'node:assert/strict';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { activeChannel, connectionRef, statementsZip } from './support/harness.mjs';

const td = new TextDecoder();
const EXCLUSIVE = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const SHA1 = 'http://www.w3.org/2000/09/xmldsig#sha1';

/** A channel offering a download of several segments (a transfer phase exists). */
function multiSegment() {
  const ctx = activeChannel({ bank: { segmentBytes: 64 } });
  ctx.bank.offerStatements(statementsZip({ n: 4 }).bytes);
  return ctx;
}

function assertNothingHandedOver(res, { bank, wire, connection }, label) {
  assert.equal(res.ok, false, label);
  assert.equal(res.responseBase64, undefined, `${label}: no container`);
  assert.equal(res.transactionId, undefined, `${label}: no TransactionID`);
  assert.equal(bank.state.receipts.length, 0, `${label}: no receipt`);
  for (const txId of bank.state.transactions.keys()) {
    assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: txId, receiptCode: 0 }).reason, 'unknown_transaction', `${label}: never receiptable`);
  }
}

function assertUntrusted(res, detail, ctx, label) {
  assert.deepEqual([res.reason, res.detail, res.codes], ['untrusted_response', detail, undefined], `${label}: ${JSON.stringify(res)}`);
  assertNothingHandedOver(res, ctx, label);
}

const transfersSent = (bank) => bank.state.requests.filter((r) => r.kind === 'TRANSFER').length;

/* ---------------------------------------------------------------- M8: the phase */

test('M8: a signed Receipt-phase answer to an initialisation is not_for_this_transaction', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.patchNext('Initialisation', (r) => ({ ...r, phase: 'Receipt' }));
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_transaction', ctx, 'init answered as Receipt');
  assert.equal(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }).ok, true, 'the genuine answer arrives next time');
});

test('M8: a signed Initialisation-phase answer to a transfer is not_for_this_transaction', () => {
  const ctx = multiSegment();
  ctx.bank.patchNext('Transfer', (r) => ({ ...r, phase: 'Initialisation' }));
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_transaction', ctx, 'transfer answered as Initialisation');
});

test('M8: a signed Transfer-phase answer to a receipt is not_for_this_transaction, and the receipt stays retryable', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  const btd = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  assert.equal(btd.ok, true);
  ctx.bank.patchNext('Receipt', (r) => ({ ...r, phase: 'Transfer' }));
  const ack = { connection: ctx.connection, orderType: 'BTD-ACK', transactionId: btd.transactionId, receiptCode: 0 };
  assert.deepEqual(ctx.wire(ack), { ok: false, reason: 'untrusted_response', phase: 'Receipt', detail: 'not_for_this_transaction' });
  // The wire did not close the transaction on an answer of the wrong phase: the retry reaches the bank.
  const retry = ctx.wire(ack);
  assert.deepEqual([retry.reason, retry.codes], ['bank_code', { technical: '091101', business: '000000' }]);
});

/* ---------------------------------------------------------------- C3: SegmentNumber 1 */

test('C3: a signed initialisation carrying SegmentNumber 2 is refused, nothing handed over', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.patchNext('Initialisation', (r) => ({ ...r, segment: { number: 2, last: true } }));
  const res = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  assert.deepEqual([res.reason, res.phase], ['protocol_error', 'Initialisation']);
  assert.match(res.detail, /SegmentNumber 1/);
  assertNothingHandedOver(res, ctx, 'SegmentNumber 2');
});

/* ---------------------------------------------------------------- C5: a key in a transfer */

test('C5: a signed transfer answer carrying a DataEncryptionInfo (a second key) is structure_refused', () => {
  const ctx = multiSegment();
  ctx.bank.patchNext('Transfer', (r) => ({ ...r, dei: { digestB64: Buffer.alloc(32, 5).toString('base64'), keyB64: Buffer.alloc(256, 6).toString('base64') } }));
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'structure_refused', ctx, 'DEI in a transfer');
});

/* ---------------------------------------------------------------- C6: leaf attributes */

test('C6: an unexpected attribute on a signed leaf is structure_refused', () => {
  for (const [label, rewrite] of [
    ['ReportText', (h) => h.replace('<ReportText>', '<ReportText lang="de">')],
    ['TransactionPhase', (h) => h.replace('<TransactionPhase>', '<TransactionPhase authenticate="true">')],
    ['TransactionID', (h) => h.replace('<TransactionID>', '<TransactionID Id="t">')],
  ]) {
    const ctx = activeChannel();
    ctx.bank.offerStatements(statementsZip().bytes);
    ctx.bank.patchNext('Initialisation', (r) => ({ ...r, headerRewrite: rewrite }));
    assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'structure_refused', ctx, label);
  }
});

test('C6: an unexpected attribute on a key-management leaf is a protocol_error', () => {
  const bank = createMockBank();
  const keystore = createTestKeystore();
  const { keyRef } = keystore.generate({ keyLength: 2048 });
  let rewrite = null;
  const wire = createEbicsWire({
    keystore,
    http: {
      post: (_u, body) => {
        const out = bank.handle(body);
        return rewrite ? Buffer.from(rewrite(td.decode(out))) : out;
      },
    },
  });
  const connection = connectionRef(keyRef);
  rewrite = (xml) => xml.replace('<ReportText>', '<ReportText lang="de">');
  const ini = wire({ connection, orderType: 'INI' });
  assert.equal(ini.reason, 'protocol_error');
  assert.match(ini.detail, /^structure_refused: unexpected attribute lang on <ReportText>/);
});

/* ---------------------------------------------------------------- C11: the digest's Version and Algorithm */

for (const [label, patch] of [
  ['Version E001', { version: 'E001' }],
  ['Algorithm SHA-1', { algorithm: SHA1 }],
]) {
  test(`C11: a signed initialisation whose EncryptionPubKeyDigest says ${label} is refused before any segment is fetched`, () => {
    const ctx = multiSegment();
    ctx.bank.patchNext('Initialisation', (r) => ({ ...r, dei: { ...r.dei, ...patch } }));
    assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_subscriber', ctx, label);
    assert.equal(transfersSent(ctx.bank), 0, 'refused at the initialisation, not after the transfers');
  });

  test(`C11: an HPB answer whose EncryptionPubKeyDigest says ${label} is never decrypted`, () => {
    const bank = createMockBank();
    const keystore = createTestKeystore();
    const { keyRef } = keystore.generate({ keyLength: 2048 });
    let hpb = false;
    const wire = createEbicsWire({
      keystore,
      http: {
        post: (_u, body) => {
          const out = td.decode(bank.handle(body));
          if (!hpb) return Buffer.from(out);
          const attr = patch.version ? ['Version="E002"', `Version="${patch.version}"`] : ['Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"', `Algorithm="${patch.algorithm}"`];
          assert.ok(out.includes(attr[0]));
          return Buffer.from(out.replace(attr[0], attr[1]));
        },
      },
    });
    const connection = connectionRef(keyRef);
    assert.equal(wire({ connection, orderType: 'INI' }).ok, true);
    assert.equal(wire({ connection, orderType: 'HIA' }).ok, true);
    hpb = true;
    assert.deepEqual(wire({ connection, orderType: 'HPB' }), { ok: false, reason: 'protocol_error', detail: 'not_for_this_subscriber' });
  });
}

/* ---------------------------------------------------------------- C12: the init's DataEncryptionInfo */

test('C12: a signed initialisation without a DataEncryptionInfo is not_for_this_subscriber', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.patchNext('Initialisation', ({ dei: _dei, ...r }) => r);
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_subscriber', ctx, 'no DEI');
});

test('C12: a signed 000000 initialisation without any DataTransfer is not_for_this_subscriber', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.patchNext('Initialisation', ({ dei: _dei, orderDataB64: _data, ...r }) => r);
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_subscriber', ctx, 'no DataTransfer');
});

/* ---------------------------------------------------------------- M2 / M2b: each algorithm alone */

test('M2: exclusive C14N declared in the CanonicalizationMethod alone is signature_algorithm_refused', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.patchNext('Initialisation', (r) => ({ ...r, c14nMethod: EXCLUSIVE }));
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'signature_algorithm_refused', ctx, 'method');
});

test('M2b: exclusive C14N declared in the Transform alone is signature_algorithm_refused', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.patchNext('Initialisation', (r) => ({ ...r, c14nTransform: EXCLUSIVE }));
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'signature_algorithm_refused', ctx, 'transform');
});

/* ---------------------------------------------------------------- M6: the own-E002 digest, early */

test('M6: an initialisation encrypted to a key that is not TILL E002 is refused before any segment is fetched', () => {
  const ctx = multiSegment();
  const other = activeChannel({ keystore: createTestKeystore({ freshKeys: true }) });
  ctx.bank.state.clientKeys.e002 = other.bank.state.clientKeys.e002;
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_subscriber', ctx, 'foreign E002');
  assert.equal(transfersSent(ctx.bank), 0, 'refused at the initialisation, not after the transfers');
});
