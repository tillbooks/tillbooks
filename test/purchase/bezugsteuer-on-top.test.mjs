// @ts-nocheck
/**
 * Bezugsteuer (MWSTG Art. 45) on a supplier bill: the supplier abroad charged no Swiss VAT, so the sum of the paper is what is owed
 * and the tax comes on top, whichever way the amount was typed.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, workspace } from '../automation/support.mjs';

function book() {
  const w = workspace('bezug');
  let n = 0;
  const must = (verb, input = {}, actor = 'studio') => {
    const r = call({ ...w.deps, actor }, verb, { workspaceId: w.workspaceId, idempotencyKey: `bz-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const count = (sql, ...args) => w.deps.store.db.prepare(sql).pluck().get(w.workspaceId, ...args);
  return { ...w, must, count };
}

const figures = (v) => [v.amountIsGross, v.netMinor, v.taxAmountMinor, v.grossMinor, v.payableMinor];
const PRICED = [false, 10000, 810, 10810, 10000];

function world() {
  const b = book();
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, uid: 'CHE-123.456.788 MWST' });
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Dienste Ausland' }).contact.id;
  const expenseAccountId = b.accId('6500');
  let n = 0;
  const draft = (more = {}) => b.must('create_vendor_bill', { vendorId, vendorReference: `A-${(n += 1)}`, billDate: '2026-03-05', amountMinor: 10000, taxCode: 'BEZUG', expenseAccountId, ...more });
  const booked = (entryId, number) => b.count('SELECT COALESCE(SUM(credit_minor - debit_minor), 0) FROM journal_line WHERE account_id IN (SELECT id FROM account WHERE workspace_id = ? AND number = ?) AND entry_id = ?', number, entryId);
  return { b, vendorId, expenseAccountId, draft, booked };
}

test('a bill of 100.00 owes 100.00, typed as gross, as net or as neither, on the draft and in the books', () => {
  const w = world();
  for (const more of [{}, { amountIsGross: true }, { amountIsGross: false }]) {
    const made = w.draft(more);
    assert.deepEqual(figures(made.vendorBill), PRICED, JSON.stringify(more));
    const posted = w.b.must('post_vendor_bill', { vendorBillId: made.vendorBillId });
    assert.deepEqual(figures(posted.vendorBill), PRICED);
    assert.deepEqual(['2000', '2200', '1170', '6500'].map((nr) => w.booked(posted.entryId, nr)), [10000, 810, -810, -10000]);
  }
});

test('from a code with the tax in its price to Bezugsteuer and back: the sum of the paper stays what is owed', () => {
  const w = world();
  const { vendorBillId } = w.draft({ taxCode: 'VST-M' });
  const to = (taxCode) => figures(w.b.must('update_vendor_bill_draft', { vendorBillId, taxCode }).vendorBill);
  assert.deepEqual(to('BEZUG'), PRICED);
  assert.deepEqual(to('VST-M'), [true, 9251, 749, 10000, 10000]);
  assert.deepEqual(to('BEZUG'), PRICED);
  // What is said wins over what is guessed.
  assert.deepEqual(figures(w.b.must('update_vendor_bill_draft', { vendorBillId, taxCode: 'VST-M', amountIsGross: false }).vendorBill), [false, 10000, 810, 10810, 10810]);
});

test('lines: each is priced by its own code, and an edit of something else moves none', () => {
  const w = world();
  const line = (amountMinor, taxCode) => ({ text: taxCode, amountMinor, taxCode, accountId: w.expenseAccountId });
  const made = w.draft({ amountMinor: undefined, taxCode: undefined, lines: [line(10000, 'BEZUG'), line(10810, 'VST-M')] });
  assert.deepEqual(figures(made.vendorBill), [true, 20000, 1620, 21620, 20810]);
  assert.deepEqual(figures(w.b.must('update_vendor_bill_draft', { vendorBillId: made.vendorBillId, note: 'geprüft' }).vendorBill), [true, 20000, 1620, 21620, 20810]);
  const { entryId } = w.b.must('post_vendor_bill', { vendorBillId: made.vendorBillId });
  assert.deepEqual([w.booked(entryId, '2000'), w.booked(entryId, '2200'), w.booked(entryId, '1170')], [20810, 810, -1620]);
});

test('a draft from before books right, and a posted bill of before stays as it was booked', () => {
  const w = world();
  const old = (id) => w.b.deps.store.db.prepare('UPDATE vendor_bill SET amount_is_gross = 1, net_minor = 9251, tax_amount_minor = 749, gross_minor = 10000, payable_minor = 9251 WHERE workspace_id = ? AND id = ?').run(w.b.workspaceId, id);
  const { vendorBillId } = w.draft();
  old(vendorBillId);
  assert.deepEqual(figures(w.b.must('update_vendor_bill_draft', { vendorBillId, note: 'geprüft' }).vendorBill), PRICED, 'saved again');
  old(vendorBillId);
  assert.deepEqual(figures(w.b.must('post_vendor_bill', { vendorBillId }).vendorBill), PRICED, 'booked');
});

test('an import and a series owe the sum they name', () => {
  const w = world();
  w.b.must('import_vendor_bills', { csv: 'supplier,invoice_number,bill_date,amount,tax_code,account\nBeispiel Dienste Ausland,I-1,2026-03-05,100.00,BEZUG,6500\n' });
  const bill = w.b.must('list_vendor_bills', {}).bills.find((x) => x.vendorReference === 'I-1');
  assert.deepEqual(figures(bill), PRICED);
  w.b.must('create_bill_series', { vendorId: w.vendorId, title: 'Abo Ausland', amountMinor: 10000, taxCode: 'BEZUG', expenseAccountId: w.expenseAccountId, cadence: 'yearly', startDate: '2026-03-05' });
  w.b.must('run_due_bill_series', {});
  const made = w.b.must('list_vendor_bills', {}).bills.find((x) => x.title === 'Abo Ausland');
  assert.deepEqual(figures(made), PRICED);
});

test('a retention by rate is a share of what the supplier is owed, never of the tax on top', () => {
  const w = world();
  w.b.must('create_account', { number: '2050', name: 'Rückbehalt', type: 'liability' });
  w.b.must('settings_set', { key: 'bills.retention_account', value: '2050', reason: 'Test' });
  for (const more of [{}, { amountIsGross: false }]) {
    const { vendorBillId } = w.draft({ retentionRateBp: 1000, ...more });
    w.b.must('update_vendor_bill_draft', { vendorBillId, note: 'geprüft' });
    const { entryId } = w.b.must('post_vendor_bill', { vendorBillId });
    assert.deepEqual(['2000', '2050', '2200', '6500'].map((nr) => w.booked(entryId, nr)), [9000, 1000, 810, -10000], JSON.stringify(more));
  }
  const tooMuch = call({ ...w.b.deps, actor: 'studio' }, 'create_vendor_bill', { workspaceId: w.b.workspaceId, idempotencyKey: 'too-much', vendorId: w.vendorId, vendorReference: 'Z', billDate: '2026-03-05', amountMinor: 10000, taxCode: 'BEZUG', expenseAccountId: w.expenseAccountId, retentionMinor: 10000 });
  assert.equal(tooMuch.ok, false, 'all of what is owed is no retention');
});
