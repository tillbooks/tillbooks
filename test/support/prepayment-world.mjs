// @ts-nocheck
/**
 * A book for the Anzahlungsrechnung with input VAT (A47, US-A47.3) and the checks that hold after every step: 1190 equals
 * the open Anzahlungen in francs, 2000 its open list, for now and for every past day. Every name and amount is invented.
 */
import assert from 'node:assert/strict';

import { c, eurBook } from './fx-year-end.mjs';
import { prepaymentUsedMinor } from '../../dist/core/purchase/prepaymentFacts.js';

export { c };

/** Takes a use back by the verb that owns it: a set-off by its own, a refund or a loss by the other. */
export function releaseAny(b, useId, more = {}) {
  const setOff = b.must('list_supplier_prepayments').prepayments.some((p) => [...p.applications, ...p.releasedApplications].some((a) => a.id === useId));
  return setOff ? b.call('release_supplier_prepayment_application', { applicationId: useId, ...more }) : b.call('release_supplier_prepayment_use', { useId, ...more });
}

export function invoiceWorld({ at = '2026-12-01', beside, vat = 'on_prepayment_invoice' } = {}) {
  const b = eurBook({ at, ...(beside === undefined ? {} : { beside }) });
  b.must('create_bank_account', { name: 'CHF-Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: b.acc('1020') });
  b.must('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset' });
  if (vat !== 'on_final_bill') b.must('settings_set', { key: 'bills.prepayment_vat', value: vat });
  let n = 0;
  b.draftInvoice = (date, gross, more = {}) => {
    n += 1;
    return b.call('create_supplier_prepayment_invoice', { vendorId: b.vend, billDate: date, dueDate: date, vendorReference: `AZ-${n}`, ...(more.lines === undefined ? { amountMinor: c(gross), taxCode: 'VST-M' } : {}), ...more });
  };
  /** Recorded and posted: the Anzahlung's id, its bill and the entry. */
  b.invoiced = (date, gross, more = {}) => {
    const draft = b.draftInvoice(date, gross, more);
    assert.equal(draft.ok, true, JSON.stringify(draft));
    const posted = b.must('post_vendor_bill', { vendorBillId: draft.vendorBillId });
    return { id: posted.supplierPrepaymentId, bill: draft.vendorBillId, entryId: posted.entryId, posted };
  };
  b.final = (date, gross, more = {}) => {
    n += 1;
    const drafted = b.must('create_vendor_bill', { vendorId: b.vend, billDate: date, dueDate: date, vendorReference: `SR-${n}`, ...(more.lines === undefined ? { amountMinor: c(gross), taxCode: 'VST-M', expenseAccountId: b.acc('6500') } : { amountMinor: 0, expenseAccountId: b.acc('6500') }), ...more });
    const posted = b.must('post_vendor_bill', { vendorBillId: drafted.vendorBillId });
    return { bill: drafted.vendorBillId, posted };
  };
  b.setOff = (id, bill, amount, more = {}) => b.call('apply_supplier_prepayment', { supplierPrepaymentId: id, vendorBillId: bill, amountMinor: c(amount), ...more });
  b.payBill = (date, bill, amount, more = {}) =>
    b.must('record_payment', {
      direction: 'outgoing', date, currency: 'CHF', amountMinor: c(amount), bankAccountId: b.acc('1020'), counterpartyKind: 'supplier', counterpartyId: b.vend,
      allocations: [{ targetKind: 'vendor_bill', targetId: bill, amountMinor: c(amount) }], intent: 'post_payment', ...more,
    }).paymentId;
  b.release = (useId, date) => releaseAny(b, useId, date === undefined ? {} : { date });
  b.of = (id) => b.must('list_supplier_prepayments').prepayments.find((p) => p.id === id);
  b.billOf = (id) => b.must('get_vendor_bill', { vendorBillId: id }).vendorBill;
  /** The input VAT claimed up to a day, 1170 and 1171, in francs. */
  b.vat = (day) => b.net('1170', day) + b.net('1171', day);
  return b;
}

/** 1190 against the Anzahlungen and 2000 against the open list, on one day. */
export function tiesOn(b, day) {
  const rows = b.db.prepare('SELECT id, prepayment_date AS date, amount_minor AS amount, base_amount_minor AS base, void_date FROM supplier_prepayment WHERE workspace_id = ?').all(b.workspaceId);
  let open = 0;
  for (const r of rows) {
    if (r.date > day || (r.void_date !== null && r.void_date <= day)) continue;
    const face = r.amount - prepaymentUsedMinor(b.context(), r.id, day);
    // A refund keeps the day of the bank, also while a set-off taken back only later still counted; nothing else goes below zero.
    const refunded = b.db.prepare('SELECT COALESCE(SUM(amount_minor), 0) AS n FROM supplier_prepayment_refund WHERE prepayment_id = ? AND refund_date <= ?').get(r.id, day).n;
    assert.ok(face + refunded >= 0, `${r.id} is used past its amount on ${day}: ${face}`);
    open += (r.base ?? r.amount) - prepaymentUsedMinor(b.context(), r.id, day, 'base');
  }
  assert.equal(b.net('1190', day), open, `1190 on ${day}`);
  const bills = b.must('list_vendor_bills', { openAsOf: day });
  assert.deepEqual([bills.reconciled, bills.reconciliationDifferenceMinor], [true, 0], `2000 on ${day}`);
}

/** Now, and on every day something was booked. */
export function ties(b) {
  assert.equal(b.net('1190'), b.must('list_supplier_prepayments').openMinor, '1190 now');
  const days = b.db.prepare("SELECT DISTINCT date FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY date").all(b.workspaceId);
  for (const { date } of days) tiesOn(b, date);
}

export const legs = (b, entryId) =>
  b.db
    .prepare('SELECT a.number, l.debit_minor - l.credit_minor AS face, l.base_debit_minor - l.base_credit_minor AS base, l.tax_code AS code, l.tax_amount_minor AS tax FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
    .all(entryId)
    .map((l) => [l.number, l.face, ...(l.base !== l.face ? [`(${l.base})`] : []), ...(l.code === null ? [] : [l.code, l.tax])].join(' '));
