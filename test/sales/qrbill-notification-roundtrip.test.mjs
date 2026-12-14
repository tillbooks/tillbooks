// @ts-check
/**
 * Critic F1 on 505bada8c: the builder and the decoders read ONE list of notification texts (IG v2.3 §4.4 Table 10,
 * v2.4 adds Romansh, in force 1.1.2026). A notification built in each of the five languages decodes as a
 * notification, never as amount_range, and the text-layer reader agrees. Synthetic data (SIX sample QR-IBAN-free
 * IBAN, invented names).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildQrBillPayload, QR_NOTIFICATION_TEXT, validateQrBill } from '../../dist/core/sales/index.js';
import { decodeSwissQrBill } from '../../dist/core/purchase/qrbill/decode.js';
import { NOTIFICATION_NOTICES } from '../../dist/core/purchase/qrbill/notification.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GUARD = { workspaceId: 'ws_qr_notification_roundtrip', store: new SqliteStore() };
/** @type {Omit<import('../../src/core/sales/qrbill.js').BuildQrBillInput, 'amountMinor'>} */
const BASE = {
  iban: 'CH5604835012345678009',
  creditor: { name: 'Atelier Beispiel GmbH', street: 'Musterweg', buildingNo: '7', postalCode: '3000', town: 'Bern', country: 'CH' },
  currency: 'CHF',
  debtor: null,
  referenceType: 'NON',
  reference: '',
  billingInfo: null,
  ebillIdentifier: null,
};

test('one list: the decoders read exactly the builder texts, Romansh included', () => {
  assert.deepEqual([...NOTIFICATION_NOTICES].sort(), Object.values(QR_NOTIFICATION_TEXT).sort());
  assert.ok(NOTIFICATION_NOTICES.has('BETG DUVRAR PER IL PAJAMENT'));
});

test('a notification built in each language decodes as a notification, never as amount_range', () => {
  for (const text of Object.values(QR_NOTIFICATION_TEXT)) {
    const input = { ...BASE, amountMinor: 0, unstructuredMessage: text };
    assert.deepEqual(validateQrBill(input), [], text);
    const decoded = decodeSwissQrBill(buildQrBillPayload(GUARD, input).swissQrPayload);
    assert.equal(decoded.ok, true, `${text}: ${JSON.stringify(decoded.ok ? [] : decoded.errors)}`);
    assert.ok(decoded.ok);
    assert.equal(decoded.bill.notification, true, text);
    assert.equal(decoded.bill.amountMinor, null, `${text}: 0.00 is no amount`);
  }
});

test('no other copy of the texts in the engine or the Studio', () => {
  const sources = [
    'src/core/sales/qrbill.ts',
    'src/core/purchase/qrbill/notification.ts',
    'src/core/purchase/qrbill/decode.ts',
    'src/core/purchase/captureParse.ts',
  ];
  const hits = sources.filter((f) => readFileSync(`${ROOT}${f}`, 'utf8').includes("'BETG DUVRAR PER IL PAJAMENT'"));
  assert.deepEqual(hits, ['src/core/sales/qrbill.ts']);
  assert.doesNotMatch(readFileSync(`${ROOT}src/core/purchase/qrbill/notification.ts`, 'utf8'), /'NICHT ZUR ZAHLUNG VERWENDEN'/);
});
