// The all-zero QR reference (SIX IG v2.3 ch. 2.12.1: "must not consist exclusively of zeros") on the creditor
// side: a bill stored with it before 13.12.2026 is refused when the payment run is DRAFTED, not after release;
// a person cannot store it again; the pain.001 validator refuses a file that carries it. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, postedBill, must } from './bank-inbox-support.mjs';
import { setCreditorBankProfile, createPaymentBatch, generatePain001, validatePain001, listPayableOpenItems } from '../../dist/core/banking/index.js';
import { updateVendorBillReference } from '../../dist/core/purchase/index.js';
import { classifyReference } from '../../dist/core/payments/reference.js';

const QR_IBAN = 'CH4431999123000889012';
const ZEROS = '0'.repeat(27);
const GOOD_QRR = '210000000003139471430009017';
const xmlOf = (gen) => Buffer.from(gen.xmlBase64, 'base64').toString('utf8');

function qrBill(seed) {
  const t = world();
  const bill = postedBill(t, { grossMinor: 100000, seed });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: QR_IBAN, idempotencyKey: `${seed}-cbp` }));
  return { t, bill };
}

test('a stored all-zero QRR is refused at draft time, with its own reason; corrected, the run goes through', () => {
  const { t, bill } = qrBill('qz');
  // Written around the verb, as a capture before the engine fix could have stored it.
  t.store.db
    .prepare("UPDATE vendor_bill SET payment_reference_kind = 'qrr', payment_reference = ? WHERE id = ? AND workspace_id = ?")
    .run(ZEROS, bill.vendorBillId, t.workspaceId);
  // The open-items view predicts the draft by the same rule: the stated reference, checked again (D237).
  const listed = must(listPayableOpenItems(t.ctx, {})).items.find((i) => i.billId === bill.vendorBillId);
  assert.equal(listed.referenceKind, 'qrr');
  assert.equal(listed.referenceValid, false);
  const refused = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'qz-1' });
  assert.equal(refused.error, 'needs_qrr_reference');
  assert.equal(refused.reason, 'qrr_all_zeros');
  must(updateVendorBillReference(t.ctx, { vendorBillId: bill.vendorBillId, paymentReferenceKind: 'qrr', paymentReference: GOOD_QRR, idempotencyKey: 'qz-fix' }));
  const relisted = must(listPayableOpenItems(t.ctx, {})).items.find((i) => i.billId === bill.vendorBillId);
  assert.equal(relisted.referenceValid, true, 'the stated QRR, not the invoice number, decides');
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'qz-2' }));
  const xml = xmlOf(must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'qz-g' })));
  assert.match(xml, new RegExp(`<Ref>${GOOD_QRR}</Ref>`));
  assert.ok(validatePain001(xml).ok);
  // The validator, given the same file with the all-zero reference, refuses it.
  const bad = validatePain001(xml.replace(`<Ref>${GOOD_QRR}</Ref>`, `<Ref>${ZEROS}</Ref>`));
  assert.equal(bad.ok, false);
  assert.ok(JSON.stringify(bad).includes('invalid_reference'), JSON.stringify(bad));
});

test('a person cannot store the all-zero QRR: invalid_payment_reference with reason qrr_all_zeros', () => {
  const { t, bill } = qrBill('qp');
  const refused = updateVendorBillReference(t.ctx, { vendorBillId: bill.vendorBillId, paymentReferenceKind: 'qrr', paymentReference: '00 00000 00000 00000 00000 00000', idempotencyKey: 'qp-1' });
  assert.equal(refused.error, 'invalid_payment_reference');
  assert.equal(refused.reason, 'qrr_all_zeros');
  assert.match(refused.hint, /zeros only/);
  // A wrong check digit keeps its own reason.
  const typo = updateVendorBillReference(t.ctx, { vendorBillId: bill.vendorBillId, paymentReferenceKind: 'qrr', paymentReference: '210000000003139471430009018', idempotencyKey: 'qp-2' });
  assert.equal(typo.reason, 'qrr_check_digit');
});

test('the payments classifier names the all-zero QRR apart from a check-digit miss', () => {
  assert.deepEqual(classifyReference(ZEROS), { kind: 'qrr', value: ZEROS, valid: false, error: 'qrr_all_zeros' });
  assert.equal(classifyReference('210000000003139471430009018').error, 'reference_check_digit');
  assert.equal(classifyReference(GOOD_QRR).error, null);
});

const PLAIN_IBAN = 'CH9300762011623852957';
function plainBill(seed) {
  const t = world();
  const bill = postedBill(t, { grossMinor: 100000, seed });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: PLAIN_IBAN, idempotencyKey: `${seed}-cbp` }));
  return { t, bill };
}

test('a stated RF reference that fails its check digits is refused by name, never sent as free text (critic F2)', () => {
  const { t, bill } = plainBill('sf');
  // Written around the verb, as an import or a row older than the write check could carry it.
  t.store.db
    .prepare("UPDATE vendor_bill SET payment_reference_kind = 'scor', payment_reference = 'RF00ABC' WHERE id = ? AND workspace_id = ?")
    .run(bill.vendorBillId, t.workspaceId);
  const listed = must(listPayableOpenItems(t.ctx, {})).items.find((i) => i.billId === bill.vendorBillId);
  assert.equal(listed.referenceValid, false);
  const refused = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'sf-1' });
  assert.equal(refused.error, 'invalid_scor_reference', JSON.stringify(refused));
});

test('a stated "none" decides over a QRR-shaped invoice number: free text on a plain IBAN, refused on a QR-IBAN (critic F3)', () => {
  for (const [label, make] of [['plain', plainBill], ['qr', qrBill]]) {
    const { t, bill } = make(`sn-${label}`);
    t.store.db
      .prepare("UPDATE vendor_bill SET vendor_reference = ?, payment_reference_kind = 'none', payment_reference = NULL WHERE id = ? AND workspace_id = ?")
      .run(GOOD_QRR, bill.vendorBillId, t.workspaceId);
    const listed = must(listPayableOpenItems(t.ctx, {})).items.find((i) => i.billId === bill.vendorBillId);
    assert.equal(listed.referenceKind, 'none', label);
    assert.equal(listed.referenceValid, true, label);
    const run = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: `sn-${label}-1` });
    if (label === 'plain') {
      assert.equal(run.ok, true, JSON.stringify(run));
      const xml = xmlOf(must(generatePain001(t.ctx, { batchId: run.batchId, idempotencyKey: 'sn-g' })));
      assert.doesNotMatch(xml, /<CdtrRefInf>/, 'a stated none sends no structured reference');
      assert.match(xml, new RegExp(`<Ustrd>${GOOD_QRR}</Ustrd>`));
    } else {
      assert.equal(run.error, 'needs_qrr_reference', JSON.stringify(run));
    }
  }
});
