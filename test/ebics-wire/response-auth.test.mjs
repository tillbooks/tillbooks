// A36 section 8, wire row `test/response-auth.test.mjs`: nothing unverified is read (D-A36.4).
//
// Every case below must end `untrusted_response` with NOTHING handed over (no container, no
// TransactionID, no codes), NO receipt at the bank, and no way to receipt it afterwards (the wire never
// marked it delivered); its raw bytes land in the untrusted-bytes folder. The attacks:
//   - a man in the middle with valid TLS but without the bank's key serves a forged camt.053 encrypted
//     to TILL's PUBLIC E002 key, signed with its own key, or unsigned;
//   - proxy-and-wrap around a GENUINELY signed response: a transaction key in a comment, a second
//     DataEncryptionInfo (unsigned, or marked and so breaking the digest), a second body, a DOCTYPE,
//     an `authenticate="1"` marker, a tampered signed element, a foreign or exclusive algorithm;
//   - a 17-byte transaction key (what PKCS#1 v1.5 implicit rejection can hand back);
//   - a replayed transaction: a genuine initialisation served again, a transfer or receipt answer from
//     another transaction or for another segment;
//   - an encryption digest naming a key that is not TILL's.
// A response that is not XML at all (a gateway page) is a protocol failure, not an interception.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { activeChannel, statementsZip } from './support/harness.mjs';
import { buildZip } from './mock-bank/zip.mjs';
import { camt053Statement, syntheticIban } from './support/camt053.mjs';

const td = new TextDecoder();

const isRequest = (body, phase) => td.decode(body).includes(`<TransactionPhase>${phase}</TransactionPhase>`);

/** An active channel whose responses to one phase can be rewritten once (proxy-and-wrap). */
function wrappedChannel(bankOpts = {}) {
  let rewrite = null;
  const untrustedDir = mkdtempSync(join(tmpdir(), 'ebics-untrusted-'));
  const ctx = activeChannel({
    bank: bankOpts,
    http: (bank) => ({
      post: (_url, body) => {
        const out = bank.handle(body);
        if (rewrite !== null && isRequest(body, rewrite.phase)) {
          const fn = rewrite.fn;
          rewrite = null;
          return Buffer.from(fn(td.decode(out)), 'utf8');
        }
        return out;
      },
    }),
    wire: { untrustedDir },
  });
  return { ...ctx, untrustedDir, onNext: (phase, fn) => (rewrite = { phase, fn }) };
}

function assertUntrusted(res, detail, { bank, wire, connection }, message) {
  assert.equal(res.ok, false, message);
  assert.equal(res.reason, 'untrusted_response', `${message}: ${JSON.stringify(res)}`);
  assert.equal(res.detail, detail, message);
  assert.equal(res.responseBase64, undefined, `${message}: no container`);
  assert.equal(res.transactionId, undefined, `${message}: no TransactionID`);
  assert.equal(res.codes, undefined, `${message}: an unverified code is never reported`);
  assert.equal(bank.state.receipts.length, 0, `${message}: no receipt at the bank`);
  for (const txId of bank.state.transactions.keys()) {
    const ack = wire({ connection, orderType: 'BTD-ACK', transactionId: txId, receiptCode: 0 });
    assert.equal(ack.reason, 'unknown_transaction', `${message}: an untrusted transaction can never be receipted`);
  }
}

function keptFiles(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.xml'));
}

/* ---------------------------------------------------------------- the man in the middle */

function forgedContainer() {
  const forged = camt053Statement({ iban: syntheticIban(666), seq: 188, date: '2026-10-02', opening: 1_234_500, entries: [{ minor: -9_999_900, text: 'forged' }] });
  return buildZip([{ name: 'camt.053_forged.xml', data: forged }]);
}

for (const [mode, detail] of [
  [null, 'signature_invalid'],
  ['unsigned', 'signature_missing'],
]) {
  test(`a forged camt.053 encrypted to TILL's public E002 (${mode ?? 'signed with the attacker key'}) is ${detail}`, () => {
    let attacker = null;
    const ctx = activeChannel({ http: (bank) => ({ post: (_u, body) => (attacker ?? bank).handle(body) }) });
    // The attacker terminates TLS, knows TILL's PUBLIC keys (they travelled on INI/HIA) but not the bank's X002.
    attacker = createMockBank({ freshKeys: true, mitm: true });
    attacker.state.clientKeys = ctx.bank.state.clientKeys;
    attacker.state.subscriber = 'ready';
    attacker.offerStatements(forgedContainer());
    if (mode) attacker.nextResponse(mode);
    const res = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
    assertUntrusted(res, detail, { bank: attacker, wire: ctx.wire, connection: ctx.connection }, 'MITM');
    assert.equal(ctx.bank.state.receipts.length, 0);
  });
}

test('after a restart the man in the middle cannot slip its keys in: the pin gate refuses them', () => {
  const ctx = activeChannel();
  const attacker = createMockBank({ freshKeys: true, mitm: true });
  attacker.state.clientKeys = ctx.bank.state.clientKeys;
  attacker.state.subscriber = 'ready';
  attacker.offerStatements(forgedContainer());
  const cold = createEbicsWire({ keystore: ctx.keystore, http: { post: (_u, body) => attacker.handle(body) } });
  assert.deepEqual(cold({ connection: ctx.connection, orderType: 'BTD' }), { ok: false, reason: 'bank_keys_unverified', detail: 'the bank keys do not hash to the pin' });
  assert.deepEqual(attacker.state.requests.map((r) => r.kind), ['HPB'], 'only the key fetch, no download');
});

/* ---------------------------------------------------------------- proxy-and-wrap */

const WRAPS = {
  'a transaction key in a comment in front of the header': [
    (xml) => xml.replace('<header', '<!-- <TransactionKey>Zm9yZ2Vk</TransactionKey> --><header'),
    'structure_refused',
  ],
  'a transaction key in a comment inside the signed header (C14N would drop it)': [
    (xml) => xml.replace('<static>', '<static><!--<TransactionKey>Zm9yZ2Vk</TransactionKey>-->'),
    'structure_refused',
  ],
  'a second, unsigned DataEncryptionInfo in front of the signed one': [
    (xml) =>
      xml.replace(
        '<DataTransfer>',
        '<DataTransfer><DataEncryptionInfo><EncryptionPubKeyDigest Algorithm="http://www.w3.org/2001/04/xmlenc#sha256" Version="E002">Zm9yZ2Vk</EncryptionPubKeyDigest><TransactionKey>Zm9yZ2Vk</TransactionKey></DataEncryptionInfo>',
      ),
    'structure_refused',
  ],
  'a second DataEncryptionInfo after the order data': [
    (xml) =>
      xml.replace(
        '</OrderData>',
        '</OrderData><DataEncryptionInfo authenticate="true"><EncryptionPubKeyDigest Algorithm="http://www.w3.org/2001/04/xmlenc#sha256" Version="E002">Zm9yZ2Vk</EncryptionPubKeyDigest><TransactionKey>Zm9yZ2Vk</TransactionKey></DataEncryptionInfo>',
      ),
    'structure_refused',
  ],
  'a second body': [(xml) => xml.replace('</ebicsResponse>', '<body><ReturnCode authenticate="true">000000</ReturnCode></body></ebicsResponse>'), 'structure_refused'],
  'a second mutable header': [(xml) => xml.replace('</mutable>', '</mutable><mutable><ReturnCode>000000</ReturnCode></mutable>'), 'structure_refused'],
  'a DOCTYPE with an entity': [(xml) => xml.replace('<ebicsResponse', '<!DOCTYPE r [<!ENTITY k "Zm9yZ2Vk">]><ebicsResponse'), 'structure_refused'],
  'authenticate="1" on the body ReturnCode (drops it from the XPointer set)': [
    (xml) => xml.replace('<ReturnCode authenticate="true">', '<ReturnCode authenticate="1">'),
    'structure_refused',
  ],
  'an element in a foreign namespace in the extension slot': [
    (xml) => xml.replace('</mutable>', '<x:Extra xmlns:x="urn:evil">Zm9yZ2Vk</x:Extra></mutable>'),
    'structure_refused',
  ],
  'a tampered signed element': [(xml) => xml.replace('<ReportText>', '<ReportText>tampered '), 'signature_invalid'],
  'a flipped business code': [(xml) => xml.replace('<ReturnCode authenticate="true">000000', '<ReturnCode authenticate="true">090005'), 'signature_invalid'],
  'a transaction key swapped for another': [
    (xml) => xml.replace(/<TransactionKey>[^<]+<\/TransactionKey>/, `<TransactionKey>${Buffer.alloc(256, 3).toString('base64')}</TransactionKey>`),
    'signature_invalid',
  ],
  'a filled ds:Object': [(xml) => xml.replace('</ds:SignatureValue>', '</ds:SignatureValue><ds:Object>Zm9yZ2Vk</ds:Object>'), 'structure_refused'],
};

for (const [name, [fn, detail]] of Object.entries(WRAPS)) {
  test(`proxy-and-wrap around a genuinely signed init: ${name} is ${detail}`, () => {
    const ctx = wrappedChannel();
    ctx.bank.offerStatements(statementsZip().bytes);
    ctx.onNext('Initialisation', fn);
    assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), detail, ctx, name);
    assert.equal(keptFiles(ctx.untrustedDir).length, 1, 'the raw bytes were kept for diagnosis');
    // The genuine data is still on offer and arrives on the next, unwrapped, call.
    assert.equal(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }).ok, true);
  });
}

for (const [mode, detail] of [
  ['wrong-key', 'signature_invalid'],
  ['unsigned', 'signature_missing'],
  ['tamper', 'signature_invalid'],
  ['foreign-algorithm', 'signature_algorithm_refused'],
  ['exclusive-c14n', 'signature_algorithm_refused'],
]) {
  test(`a bank answer ${mode} is ${detail}`, () => {
    const ctx = activeChannel();
    ctx.bank.offerStatements(statementsZip().bytes);
    ctx.bank.nextResponse(mode);
    assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), detail, ctx, mode);
  });
}

test('a container that fails the ZIP CRC check is order_data_integrity: nothing handed over, no receipt', () => {
  const ctx = activeChannel();
  const zip = Buffer.from(statementsZip().bytes);
  zip[40] ^= 0xff; // a byte inside the first member's data
  ctx.bank.offerStatements(zip);
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'order_data_integrity', ctx, 'CRC');
});

test('a 17-byte transaction key is transaction_key_invalid, never used', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.nextTransactionKeyLength(17);
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'transaction_key_invalid', ctx, '17-byte key');
});

test('an encryption digest naming another key is not_for_this_subscriber: the data is never decrypted', () => {
  const ctx = wrappedChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.onNext('Initialisation', (xml) => xml.replace(/(<EncryptionPubKeyDigest[^>]*>)[^<]+</, `$1${Buffer.alloc(32, 9).toString('base64')}<`));
  // The digest sits inside the signed DataEncryptionInfo, so a rewrite breaks the signature first;
  // the bank itself naming another key is the case below.
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'signature_invalid', ctx, 'rewritten digest');
});

test('the bank itself encrypting to a key that is not TILL E002 is not_for_this_subscriber', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  // Another subscriber with its own keys: a genuine, correctly signed answer meant for someone else.
  const other = activeChannel({ keystore: createTestKeystore({ freshKeys: true }) });
  ctx.bank.state.clientKeys.e002 = other.bank.state.clientKeys.e002;
  assertUntrusted(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }), 'not_for_this_subscriber', ctx, 'foreign E002');
});

/* ---------------------------------------------------------------- replays and echoes */

test('a replayed initialisation (a genuine signed answer served again) is replayed_transaction', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  const first = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  assert.equal(first.ok, true);
  assert.equal(ctx.wire({ connection: ctx.connection, orderType: 'BTD-ACK', transactionId: first.transactionId, receiptCode: 0 }).ok, true);
  const receiptsBefore = ctx.bank.state.receipts.length;
  ctx.bank.replayNextInit(ctx.bank.state.initResponses[0].bytes);
  const res = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  assert.deepEqual([res.ok, res.reason, res.detail], [false, 'untrusted_response', 'replayed_transaction']);
  assert.equal(res.responseBase64, undefined);
  assert.equal(ctx.bank.state.receipts.length, receiptsBefore, 'no receipt for the replay');
});

test('a transfer answer from another transaction, or for another segment, is not_for_this_transaction', () => {
  for (const mode of ['wrong-echo', 'wrong-segment']) {
    const ctx = activeChannel({ bank: { segmentBytes: 64 } });
    ctx.bank.offerStatements(statementsZip({ n: 4 }).bytes);
    // The init is genuine; the fault applies to the next response, so let the init through first.
    let armed = false;
    const wire = createEbicsWire({
      keystore: ctx.keystore,
      http: {
        post: (_u, body) => {
          if (armed && isRequest(body, 'Transfer')) {
            armed = false;
            ctx.bank.nextResponse(mode);
          }
          if (isRequest(body, 'Initialisation')) armed = true;
          return ctx.bank.handle(body);
        },
      },
    });
    const res = wire({ connection: ctx.connection, orderType: 'BTD' });
    assertUntrusted(res, 'not_for_this_transaction', { ...ctx, wire }, mode);
  }
});

test('a receipt answer that fails verification keeps the transaction delivered; a retry completes it', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  const btd = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  ctx.bank.nextResponse('wrong-key');
  const bad = ctx.wire({ connection: ctx.connection, orderType: 'BTD-ACK', transactionId: btd.transactionId, receiptCode: 0 });
  assert.deepEqual([bad.reason, bad.detail, bad.codes], ['untrusted_response', 'signature_invalid', undefined]);
  // The bank did close it; the retry is answered (verified) 091101 and reported raw.
  const retry = ctx.wire({ connection: ctx.connection, orderType: 'BTD-ACK', transactionId: btd.transactionId, receiptCode: 0 });
  assert.deepEqual([retry.reason, retry.codes], ['bank_code', { technical: '091101', business: '000000' }]);
});

test('a receipt answer echoing another TransactionID is not_for_this_transaction', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  const btd = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  ctx.bank.nextResponse('wrong-echo');
  const res = ctx.wire({ connection: ctx.connection, orderType: 'BTD-ACK', transactionId: btd.transactionId, receiptCode: 0 });
  assert.deepEqual([res.reason, res.detail], ['untrusted_response', 'not_for_this_transaction']);
});

/* ---------------------------------------------------------------- not an interception */

test('a gateway page is a protocol_error (not XML), not an untrusted response, and changes nothing', () => {
  const ctx = activeChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  ctx.bank.nextResponse('garbage');
  const res = ctx.wire({ connection: ctx.connection, orderType: 'BTD' });
  assert.deepEqual([res.ok, res.reason], [false, 'protocol_error']);
  assert.match(res.detail, /^not_well_formed/);
});

/* ---------------------------------------------------------------- the untrusted-bytes folder */

test('the untrusted-bytes folder keeps the raw bytes, privately, and only the last 20', () => {
  const ctx = wrappedChannel();
  ctx.bank.offerStatements(statementsZip().bytes);
  for (let k = 0; k < 23; k += 1) {
    ctx.onNext('Initialisation', (xml) => xml.replace('<header', `<!-- ${k} --><header`));
    assert.equal(ctx.wire({ connection: ctx.connection, orderType: 'BTD' }).reason, 'untrusted_response');
  }
  const files = keptFiles(ctx.untrustedDir).sort();
  assert.equal(files.length, 20, 'only the newest 20 are kept');
  assert.match(files[0], /-BTD-Initialisation-structure_refused\.xml$/);
  assert.match(readFileSync(join(ctx.untrustedDir, files[19]), 'utf8'), /<!-- 22 -->/, 'the newest is the last one');
});
