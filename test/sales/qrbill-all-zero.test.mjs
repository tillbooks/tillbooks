// The all-zero QR reference (13.12.2026). SIX forbids a QR reference that consists exclusively of
// zeros (Implementation Guidelines QR-bill v2.3, delta guide), yet 26 zeros give the mod-10 check
// digit 0, so "000...0" passed `isValidQrrReference` and every caller that trusts it: the issuing
// paths (validateQrBill), the supplier-bill decoder, the vendor-bill reference check, the payments
// classifier and the pain.001 validator. Found by the critic of the website QR-bill generator.
// Tests 1, 2 and 4 fail if the all-zero line in `isValidQrrReference` is removed (checked 13.12.2026);
// 3 and 5 hold because validateQrBill and the decoder name the case in their own branch first.
//
// Statutory conformance, not a behaviour choice: it adds no setting (D172 note).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isValidQrrReference,
  isAllZeroQrrReference,
  buildQrrReference,
  validateQrBill,
} from '../../dist/core/sales/index.js';
import { classifyReference } from '../../dist/core/payments/reference.js';
import { decodeSwissQrBill } from '../../dist/core/purchase/qrbill/decode.js';

const ZEROS = '0'.repeat(27);
// The SIX worked example (Table 4): a QR-IBAN, a real QR reference.
const VALID_QRR = '210000000003139471430009017';
const INPUT = {
  iban: 'CH4431999123000889012',
  creditor: { name: 'Max Muster & Söhne', street: 'Musterstrasse', buildingNo: '123', postalCode: '8000', town: 'Seldwyla', country: 'CH' },
  amountMinor: 194975,
  currency: 'CHF',
  debtor: null,
  referenceType: 'QRR',
  reference: VALID_QRR,
  unstructuredMessage: null,
  billingInfo: null,
  ebillIdentifier: null,
};

test('the all-zero QR reference is invalid, though its mod-10 check digit is right', () => {
  assert.equal(isAllZeroQrrReference(ZEROS), true);
  assert.equal(isValidQrrReference(ZEROS), false);
  // Its neighbours stay as they were: a real reference passes, one with a single non-zero digit is judged by its check digit only.
  assert.equal(isValidQrrReference(VALID_QRR), true);
  assert.equal(isAllZeroQrrReference(VALID_QRR), false);
  assert.equal(isValidQrrReference(buildQrrReference('1')), true);
});

test('a seed with no digit other than zero builds the forbidden reference, and the validator catches it', () => {
  for (const seed of ['RE-000', '0', 'ABC', '']) {
    const ref = buildQrrReference(seed);
    assert.equal(ref, ZEROS, `seed ${JSON.stringify(seed)}`);
    assert.equal(isValidQrrReference(ref), false, `seed ${JSON.stringify(seed)}`);
  }
});

test('validateQrBill names the all-zero reference apart from a check-digit miss', () => {
  assert.deepEqual(validateQrBill(INPUT), []);
  const issues = validateQrBill({ ...INPUT, reference: ZEROS });
  assert.deepEqual(issues.filter((i) => i.field === 'reference'), [{ field: 'reference', reason: 'qrr_all_zeros' }]);
  const badDigit = validateQrBill({ ...INPUT, reference: '210000000003139471430009010' });
  assert.deepEqual(badDigit.filter((i) => i.field === 'reference'), [{ field: 'reference', reason: 'invalid_qrr_check_digit' }]);
});

test('the payments classifier marks an incoming all-zero reference as invalid', () => {
  const c = classifyReference(ZEROS);
  assert.equal(c.kind, 'qrr');
  assert.equal(c.valid, false);
  assert.equal(c.error, 'qrr_all_zeros');
  assert.equal(classifyReference(VALID_QRR).valid, true);
});

test("a supplier's QR-bill carrying the all-zero reference decodes with its own error, not a check-digit one", () => {
  const payload = [
    'SPC', '0200', '1', 'CH4431999123000889012',
    'S', 'Max Muster & Söhne', 'Musterstrasse', '123', '8000', 'Seldwyla', 'CH',
    '', '', '', '', '', '', '',
    '1949.75', 'CHF',
    'S', 'Simon Muster', 'Musterstrasse', '1', '8000', 'Seldwyla', 'CH',
    'QRR', ZEROS,
    '', 'EPD',
  ].join('\r\n');
  const res = decodeSwissQrBill(payload);
  const codes = JSON.stringify(res);
  assert.match(codes, /qrr_all_zeros/);
  assert.doesNotMatch(codes, /qrr_check_digit/);
  // The same bill with the real reference decodes without a reference error.
  const good = JSON.stringify(decodeSwissQrBill(payload.replace(ZEROS, VALID_QRR)));
  assert.doesNotMatch(good, /qrr_all_zeros|qrr_check_digit/);
});
