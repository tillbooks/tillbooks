// @ts-check
/**
 * The QR-bill engine, two additions for the free website tool (owner pick 13.12.2026, all 34 stories):
 *
 * 1. Swico S1 billing information with every tag of the syntax definition v1.2 (23.11.2018, fetched 13.12.2026
 *    from swico.ch, the same table as SIX IG v2.3 Annex D): /10/ invoice number, /11/ document date, /20/ customer
 *    reference, /30/ UID, /31/ VAT date (one date or start and end), /32/ VAT details, /33/ import VAT, /40/
 *    conditions. A tag without data may be omitted and equals an omitted tag, so /10/ is written only when an
 *    invoice number is given. The four Swico examples are the oracle.
 * 2. The "DO NOT USE FOR PAYMENT" notification (IG v2.3 §4.4 Table 10; v2.4 adds Romansh, in force 1.1.2026):
 *    amount 0.00 is valid ONLY with the prescribed capitals in the unstructured message; every other 0.00 is
 *    refused as before, and an empty amount stays the debtor-fills-in case.
 *
 * Existing callers (the invoice's buildQrBillFromLiveRows) pass an invoice number and a date and no 0.00: their
 * output is unchanged, which test/sales/swico-s1.test.mjs and test/sales/qrbill.test.mjs keep proving.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSwicoS1,
  validateQrBill,
  buildQrBillPayload,
  QR_NOTIFICATION_TEXT,
  isQrNotification,
} from '../../dist/core/sales/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

const GUARD = { workspaceId: 'ws_qr_notification', store: new SqliteStore() };

test('Swico example 1: every tag of the first example, in ascending order', () => {
  assert.equal(
    buildSwicoS1({
      invoiceNumber: '10201409',
      invoiceDate: '2019-05-12',
      customerReference: '1400.000-53',
      vatNumber: 'CHE-106.017.086 MWST',
      vatDate: '2018-05-08',
      vatRatePercent: '7.7',
      paymentConditions: '2:10;0:30',
    }),
    '//S1/10/10201409/11/190512/20/1400.000-53/30/106017086/31/180508/32/7.7/40/2:10;0:30',
  );
});

test('Swico example 2: /31/ as start and end date, /32/ as a rate:net list', () => {
  assert.equal(
    buildSwicoS1({
      invoiceNumber: '10104',
      invoiceDate: '2018-02-28',
      vatNumber: 'CHE-395.856.455 MWST',
      vatDate: { start: '2018-02-26', end: '2018-02-27' },
      vatRatePercent: '3.7:400.19;7.7:553.39;0:14',
      paymentConditions: '0:30',
    }),
    '//S1/10/10104/11/180228/30/395856455/31/180226180227/32/3.7:400.19;7.7:553.39;0:14/40/0:30',
  );
});

test('Swico example 3: /33/ import VAT between /32/ and /40/', () => {
  assert.equal(
    buildSwicoS1({
      invoiceNumber: '4031202511',
      invoiceDate: '2018-01-07',
      customerReference: '61257233.4',
      vatNumber: 'CHE-105.493.567 MWST',
      vatRatePercent: '8:49.82',
      vatImport: '2.5:14.85',
      paymentConditions: '0:30',
    }),
    '//S1/10/4031202511/11/180107/20/61257233.4/30/105493567/32/8:49.82/33/2.5:14.85/40/0:30',
  );
});

test('Swico example 4: escaped slash in /10/, a customer reference, a list of conditions', () => {
  assert.equal(
    buildSwicoS1({
      invoiceNumber: 'X.66711/8824',
      invoiceDate: '2020-07-12',
      customerReference: 'MW-2020-04',
      vatNumber: 'CHE-107.978.798 MWST',
      vatRatePercent: '2.5:117.22',
      paymentConditions: '3:5;1.5:20;1:40;0:60',
    }),
    '//S1/10/X.66711\\/8824/11/200712/20/MW-2020-04/30/107978798/32/2.5:117.22/40/3:5;1.5:20;1:40;0:60',
  );
});

test('a tag without data is omitted: /10/ only with an invoice number; nothing at all gives no S1', () => {
  assert.equal(buildSwicoS1({ vatNumber: 'CHE-106.017.086 MWST' }), '//S1/30/106017086');
  assert.equal(buildSwicoS1({ invoiceNumber: '', invoiceDate: '2026-12-13' }), '//S1/11/261213');
  assert.equal(buildSwicoS1({ invoiceNumber: '  ', customerReference: '' }), '');
  assert.equal(buildSwicoS1({}), '');
  // A customer reference with a slash cannot forge a tag boundary.
  assert.equal(buildSwicoS1({ customerReference: 'PO/7' }), '//S1/20/PO\\/7');
  // A malformed VAT date is refused (critic F2), never omitted and never written half.
  assert.throws(() => buildSwicoS1({ invoiceNumber: '1', vatDate: { start: '2026-01-01', end: 'soon' } }), { name: 'SwicoS1InputError' });
});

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

test('IG §4.4: 0.00 with the prescribed text in each language is a valid notification', () => {
  assert.deepEqual(Object.keys(QR_NOTIFICATION_TEXT).sort(), ['de', 'en', 'fr', 'it', 'rm']);
  assert.equal(QR_NOTIFICATION_TEXT.de, 'NICHT ZUR ZAHLUNG VERWENDEN');
  assert.equal(QR_NOTIFICATION_TEXT.fr, 'NE PAS UTILISER POUR LE PAIEMENT');
  assert.equal(QR_NOTIFICATION_TEXT.it, 'NON UTILIZZARE PER IL PAGAMENTO');
  assert.equal(QR_NOTIFICATION_TEXT.en, 'DO NOT USE FOR PAYMENT');
  assert.equal(QR_NOTIFICATION_TEXT.rm, 'BETG DUVRAR PER IL PAJAMENT');
  for (const text of Object.values(QR_NOTIFICATION_TEXT)) {
    const input = { ...BASE, amountMinor: 0, unstructuredMessage: text };
    assert.ok(isQrNotification(input), text);
    assert.deepEqual(validateQrBill(input), [], text);
    const lines = buildQrBillPayload(GUARD, input).swissQrPayload.split('\r\n');
    assert.equal(lines[18], '0.00', 'Amt is 0.00, never empty');
    assert.equal(lines[29], text, 'Ustrd carries the text exactly');
  }
});

test('IG §4.4: 0.00 without the exact capitals, or a notification text with an amount, is no notification', () => {
  for (const message of [null, '', 'nicht zur zahlung verwenden', 'NICHT ZUR ZAHLUNG VERWENDEN.', 'Rechnung 12']) {
    const input = { ...BASE, amountMinor: 0, unstructuredMessage: message };
    assert.equal(isQrNotification(input), false, String(message));
    assert.deepEqual(validateQrBill(input).map((i) => i.reason), ['out_of_range'], String(message));
  }
  assert.equal(isQrNotification({ ...BASE, amountMinor: 100, unstructuredMessage: 'DO NOT USE FOR PAYMENT' }), false);
  assert.equal(isQrNotification({ ...BASE, amountMinor: null, unstructuredMessage: 'DO NOT USE FOR PAYMENT' }), false);
  // Negative amounts stay refused, notification text or not.
  assert.deepEqual(validateQrBill({ ...BASE, amountMinor: -1, unstructuredMessage: 'DO NOT USE FOR PAYMENT' }).map((i) => i.reason), ['out_of_range']);
});
