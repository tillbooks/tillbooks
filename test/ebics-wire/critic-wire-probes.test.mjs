// Critic probes (non-author, wire/btu-critic, findings 2 and 3), kept as permanent tests and moved to
// the A36 contract. The BTU probes (1 and 4) went with the upload path (A36 D-A36.11).
//
// Finding 3 (transaction-key length): Node's PKCS#1 v1.5 privateDecrypt uses implicit rejection since
// OpenSSL 3.2 (CVE-2023-46809): a bad ciphertext yields random bytes, not an error. So the length check
// (exactly 16 bytes for AES-128) and the integrity checks after it (unpad, inflate, ZIP CRC) are what
// refuse garbage. On a download that is `untrusted_response` (A36 D-A36.4); on HPB, whose answer is
// unsigned by design, a `protocol_error`. Never success.
// Finding 2 (a crashed receipt): the transaction survives a transport failure, so a retry completes it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { activate, statementsZip } from './support/harness.mjs';

/** A keystore whose decrypt can be switched to return garbage, the way implicit rejection does. */
function switchableKeystore() {
  const inner = createTestKeystore();
  let garbage = null;
  const ks = {
    generate: (req) => inner.generate(req),
    publicHashes: (ref) => inner.publicHashes(ref),
    destroy: (ref) => inner.destroy(ref),
    sign: (req) => inner.sign(req),
    publicKeyMaterial: (req) => inner.publicKeyMaterial(req),
    decrypt: (req) => {
      if (garbage === 'throw') throw new Error('RSA: data too large for modulus');
      return garbage === null ? inner.decrypt(req) : Buffer.from(garbage);
    },
  };
  return { ks, setGarbage: (bytes) => (garbage = bytes) };
}

function readyChannel() {
  const bank = createMockBank();
  const { ks, setGarbage } = switchableKeystore();
  const { keyRef } = ks.generate({ keyLength: 2048 });
  const wire = createEbicsWire({ keystore: ks, http: bank.httpPort });
  const connection = activate(wire, keyRef);
  bank.offerStatements(statementsZip().bytes);
  return { bank, wire, connection, setGarbage };
}

test('CRITIC F3: a 24-byte transaction key (implicit rejection) is refused, never passed on', () => {
  const { bank, wire, connection, setGarbage } = readyChannel();
  setGarbage(Buffer.alloc(24, 0xab));
  const btd = wire({ connection, orderType: 'BTD' });
  assert.deepEqual([btd.ok, btd.reason, btd.detail], [false, 'untrusted_response', 'transaction_key_invalid']);
  assert.equal(btd.responseBase64, undefined, 'no container');
  assert.equal(bank.state.receipts.length, 0, 'no receipt');
  const hpb = wire({ connection, orderType: 'HPB' });
  assert.deepEqual([hpb.ok, hpb.reason, hpb.detail], [false, 'protocol_error', 'transaction_key_invalid']);
});

test('CRITIC F3a: an RSA layer that throws on the bank-supplied key is transaction_key_invalid, not a crash', () => {
  const { bank, wire, connection, setGarbage } = readyChannel();
  setGarbage('throw');
  const btd = wire({ connection, orderType: 'BTD' });
  assert.deepEqual([btd.ok, btd.reason, btd.detail], [false, 'untrusted_response', 'transaction_key_invalid']);
  assert.equal(bank.state.receipts.length, 0);
});

test('CRITIC F3b: a garbage 16-byte transaction key never yields ok:true (unpad/inflate/ZIP refuse it)', () => {
  const { bank, wire, connection, setGarbage } = readyChannel();
  for (let k = 0; k < 8; k += 1) {
    setGarbage(Buffer.alloc(16, 0x11 * (k + 1)));
    const res = wire({ connection, orderType: 'BTD' });
    assert.equal(res.ok, false, 'wrong-key AES garbage must never parse into ok:true');
    assert.equal(res.reason, 'untrusted_response');
    assert.equal(res.detail, 'order_data_integrity');
  }
  assert.equal(bank.state.receipts.length, 0);
});

test('CRITIC F2: a transport crash during the receipt is RETRYABLE; the TransactionID survives', () => {
  const bank = createMockBank();
  const keystore = createTestKeystore();
  const { keyRef } = keystore.generate({ keyLength: 2048 });
  let crashReceipt = false;
  const http = {
    post: (_url, body) => {
      if (crashReceipt && new TextDecoder().decode(body).includes('<TransactionPhase>Receipt</TransactionPhase>')) {
        throw new Error('simulated transport crash on the receipt');
      }
      return bank.handle(body);
    },
  };
  const wire = createEbicsWire({ keystore, http });
  const connection = activate(wire, keyRef);
  bank.offerStatements(statementsZip().bytes);
  const btd = wire({ connection, orderType: 'BTD' });
  assert.equal(btd.ok, true);
  const ack = { connection, orderType: 'BTD-ACK', transactionId: btd.transactionId, receiptCode: 0 };

  crashReceipt = true;
  const crashed = wire(ack);
  assert.deepEqual([crashed.ok, crashed.reason], [false, 'transport_error'], 'the crashed receipt fails cleanly');
  assert.equal(bank.state.receipts.length, 0, 'the crash happened before the bank saw it');

  crashReceipt = false;
  assert.equal(wire(ack).ok, true, 'the retry finds the preserved transaction and completes the receipt');
  assert.equal(bank.state.receipts.length, 1, 'exactly one receipt');
});
