// D342 point 8 (ERP error 17): an open bill says that its supplier's account is abroad, and nothing else changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, addVendor, billInput, secondWorkspace } from './support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { createVendorBill, getVendorBill, listVendorBills, recordExpense, voidVendorBill } from '../../dist/core/purchase/index.js';

// Published sample IBANs.
const AT = 'AT611904300234573201';
const LI = 'LI21088100002324013AA';

test('off by default; shown on open bills and drafts of a supplier abroad only', () => {
  const t = setup();
  const bill = (name, iban, ref) => {
    const vendorId = addVendor(t.ctx, name, ref);
    if (iban !== null) assert.equal(setCreditorBankProfile(t.ctx, { vendorId, iban, idempotencyKey: `p-${ref}` }).ok, true);
    return recordExpense(t.ctx, billInput(t, vendorId, { vendorReference: ref, idempotencyKey: ref })).vendorBillId;
  };
  const abroad = bill('Holzwerk Hinterau', AT, 'F-1');
  const home = bill('Seilerei Morgentau GmbH', LI, 'F-2');
  const none = bill('Druckerei Lindental', null, 'F-3');
  const said = (id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill.accountAbroad;
  const silent = JSON.stringify(listVendorBills(t.ctx, {}));
  assert.equal(silent.includes('accountAbroad'), false);

  assert.equal(settingsSet(t.ctx, { key: 'creditor_payments.foreign_account_note', value: 'show', idempotencyKey: 's' }).ok, true);
  assert.deepEqual([said(abroad), said(home), said(none)], ['AT', undefined, undefined]);
  const vendorId = getVendorBill(t.ctx, { vendorBillId: abroad }).vendorBill.vendorId;
  const draft = createVendorBill(t.ctx, billInput(t, vendorId, { vendorReference: 'F-4', idempotencyKey: 'F-4' })).vendorBillId;
  assert.equal(said(draft), 'AT');
  assert.equal(voidVendorBill(t.ctx, { vendorBillId: abroad, idempotencyKey: 'v' }).ok, true);
  assert.equal(said(abroad), undefined, 'nothing is paid any more');
  assert.equal(listVendorBills(secondWorkspace(t).ctx, {}).bills.length, 0);
});
