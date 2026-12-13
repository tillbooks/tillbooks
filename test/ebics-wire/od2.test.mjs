// OD-2 and "no upload of any kind" (A36 D-A36.9, D-A36.11): TILL keeps NO electronic-signature (A005)
// private key, and the wire never needs one. The ES key is used once, inside `generate`, to self-sign
// its certificate, and dropped. Over a whole life cycle (HEV, INI, HIA, HPB, download, both receipt
// polarities) the wire asks the keystore only for X002 signatures, and no request carries anything an
// order signature would need (SignatureFlag, OrderSignatureData, UserSignatureData, SignatureData).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createMockBank } from './mock-bank/mock-bank.mjs';
import { createTestKeystore } from './keystore/test-keystore.mjs';
import { activate, statementsZip } from './support/harness.mjs';

test('the keystore holds no A005 private key after generate, and cannot produce an ES signature', () => {
  const keystore = createTestKeystore({ freshKeys: true });
  const { keyRef, hashes } = keystore.generate({ keyLength: 2048 });
  assert.deepEqual(keystore.heldPrivateKeyPurposes(keyRef), ['authentication', 'encryption']);
  assert.equal(keystore.sign({ keyRef, purpose: 'electronicSignature', data: Buffer.from('an order') }), null);
  // The public half and its certificate remain, which is all INI and the letter need.
  assert.ok(keystore.publicKeyMaterial({ keyRef, purpose: 'electronicSignature' }).x509Der);
  assert.equal(typeof hashes.certificateHashes.electronicSignature, 'string');
});

test('over a whole life cycle the wire asks only for X002 signatures and sends no order signature', () => {
  const bank = createMockBank();
  const keystore = createTestKeystore();
  const { keyRef } = keystore.generate({ keyLength: 2048 });
  const wire = createEbicsWire({ keystore, http: bank.httpPort });
  const connection = activate(wire, keyRef);
  assert.equal(wire({ connection, orderType: 'HEV' }).ok, true);
  bank.offerStatements(statementsZip().bytes);
  const first = wire({ connection, orderType: 'BTD' });
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: first.transactionId, receiptCode: 1 }).ok, true);
  const second = wire({ connection, orderType: 'BTD' });
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: second.transactionId, receiptCode: 0 }).ok, true);

  assert.ok(keystore.signCalls.length > 0);
  assert.deepEqual([...new Set(keystore.signCalls)], ['authentication'], 'never electronicSignature');
  assert.deepEqual(keystore.heldPrivateKeyPurposes(keyRef), ['authentication', 'encryption'], 'still no A005 private key');
  for (const { kind, xml } of bank.state.requests) {
    assert.ok(!/SignatureFlag|OrderSignatureData|UserSignatureData|<SignatureData/.test(xml), `${kind} carries no order signature`);
    assert.ok(!/<AdminOrderType>(BTU|SPR|PUB|HCA|HCS)</.test(xml), `${kind} is no upload or key change`);
  }
});
