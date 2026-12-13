// The whole thing, wired the way production is: `createEbicsWire` with NO injected http port, so it
// falls back to its DEFAULT synchronous worker+Atomics HTTPS bridge, driving a full EBICS ceremony
// over a REAL TLS socket against the stateful mock bank (run in its own thread, https-bank.worker).
//
// The protocol unit tests inject the in-process HttpPort and prove the bytes; THIS test proves the
// two things only a real socket can: that the default bridge is wired when no port is injected, and
// that the full choreography (unsecured INI/HIA, the X002-signed HPB and BTD, the E002 crypto,
// multi-phase transactions) survives the sync-over-async transport end to end.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

import { loopbackTls } from './support/tls.mjs';
import { createEbicsTransport, createEbicsWire } from '../../dist/ebics-wire/index.js';
import { createTestKeystore } from './keystore/test-keystore.mjs';

const { certPath, keyPath, cert } = loopbackTls();
const bankWorkerUrl = new URL('./mock-bank/https-bank.worker.mjs', import.meta.url);

function startBank() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(bankWorkerUrl, { workerData: { certPath, keyPath } });
    worker.once('error', reject);
    worker.once('message', ({ port }) => resolve({ port, terminate: () => worker.terminate() }));
  });
}

test('a full ceremony runs over the DEFAULT sync bridge and a real TLS socket', async () => {
  const bank = await startBank();
  const keystore = createTestKeystore();
  const { keyRef } = keystore.generate({ keyLength: 2048 });
  // No `http` injected: this is the production default (the sync bridge). The self-signed bank CA is
  // pinned through `tls.ca` (never rejectUnauthorized:false).
  const wire = createEbicsWire({ keystore, tls: { ca: [cert] } });
  const connection = {
    hostUrl: `https://localhost:${bank.port}/ebicsweb`,
    hostId: 'ZKBKCHZZ',
    partnerId: 'PARTNER01',
    userIdEbics: 'USER01',
    protocolVersion: 'H005',
    keyRef,
  };

  try {
    // HEV, then the two unsecured legs, then HPB (X002-signed, E002-decrypted) over the socket.
    assert.equal(wire({ connection, orderType: 'HEV' }).ok, true, 'HEV lists H005');
    assert.equal(wire({ connection, orderType: 'INI' }).ok, true, 'INI');
    assert.equal(wire({ connection, orderType: 'HIA' }).ok, true, 'HIA');
    const fetched = createEbicsTransport({ wire }).fetchBankKeys({ connection });
    assert.equal(fetched.ok, true, `HPB over TLS: ${JSON.stringify(fetched)}`);
    const pinned = { ...connection, bankKeyHashes: { electronicSignature: '', ...fetched.bankKeyHashes } };

    // Download (BTD, every answer verified against the pinned X002 key), then the receipt, over the socket.
    const btd = wire({ connection: pinned, orderType: 'BTD' });
    assert.equal(btd.ok, true, `BTD over TLS: ${JSON.stringify(btd)}`);
    const container = Buffer.from(btd.responseBase64, 'base64');
    assert.ok(container.length > 0 && container[0] === 0x50 && container[1] === 0x4b, 'BTD returned the ZIP container');
    const ack = wire({ connection: pinned, orderType: 'BTD-ACK', transactionId: btd.transactionId, receiptCode: 0 });
    assert.equal(ack.ok, true, `BTD-ACK over TLS: ${JSON.stringify(ack)}`);
    // The bank has nothing left: the positive receipt closed the offer.
    const again = wire({ connection: pinned, orderType: 'BTD' });
    assert.deepEqual([again.reason, again.codes], ['bank_code', { technical: '000000', business: '090005' }]);
  } finally {
    await bank.terminate();
  }
});
