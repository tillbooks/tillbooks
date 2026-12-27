/** A book that starts with one open invoice taken over from another program (W9, W23). Invented figures. */
import assert from 'node:assert/strict';

import { book, c } from './year-end-book.mjs';

export const VAT = { timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' };
export const line = (net, tax, taxCode, more = {}) => ({ description: 'Ware', netMinor: net, taxMinor: tax, ...(taxCode === undefined ? {} : { taxCode }), ...more });
export const ALT = [line(c(1000), c(81), 'UST81')];
export const SAME = { vatReported: 'as_invoiced' };
export const NONE = { vatReported: 'none' };
export const SALDO = (rateBp = 620) => ({ vatReported: 'saldo', vatReportedSaldoRateBp: rateBp });

/** A book that starts on 1 January 2027 with one open invoice of 10 December 2026, its amount in the opening entry. */
export function start({ method = 'effektiv', lines = ALT, vat = {}, row = {}, beside } = {}) {
  const b = book({ at: '2027-01-05', ...(beside === undefined ? {} : { beside }) });
  b.must('vat_seed_defaults');
  if (method !== 'none') b.must('vat_configure', { method, ...VAT, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}), ...vat });
  b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test' });
  const customer = b.must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact.id;
  if (row.currency === 'EUR') b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9500', asOf: '2026-12-10', source: 'manual', method: 'daily' });
  const gross = lines.reduce((n, l) => n + l.netMinor + l.taxMinor, 0);
  if (row.settled !== true) b.must('set_opening_balances', { asOf: '2027-01-01', lines: [{ account: '1100', debitMinor: gross }, { account: '2800', creditMinor: gross }] });
  const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2027-01-01' });
  const taken = b.must('import_open_items', { planId, side: 'ar', ...(row.settled === true ? { priorYearDetail: 'live' } : {}), rows: [{ contactId: customer, number: 'ALT-1', issueDate: '2026-12-10', dueDate: '2027-01-10', currency: 'CHF', lines, ...row }] });
  const id = taken.imported[0].documentId;
  const draft = (more = {}) => b.call('create_credit_note', { fromInvoiceId: id, mode: 'full', ...more });
  const issue = (made) => b.call('issue_credit_note', { creditNoteId: made.document.id });
  const credit = (more) => {
    const made = draft(more);
    assert.equal(made.ok, true, JSON.stringify(made));
    const issued = issue(made);
    assert.equal(issued.ok, true, JSON.stringify(issued));
    return issued.document;
  };
  const legs = (documentId) =>
    b.db
      .prepare(
        `SELECT a.number AS account, l.debit_minor - l.credit_minor AS amount, l.tax_code AS code, l.tax_base_minor AS base, l.tax_amount_minor AS tax
           FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? ORDER BY l.rowid`,
      )
      .all(documentId)
      .map((r) => ({ ...r }));
  const open = () => b.must('list_open_items', { asOf: '2027-01-31' });
  const pay = (amount, more = {}, allocation = {}, target = id) =>
    b.call('record_payment', {
      direction: 'incoming', date: '2027-01-06', currency: 'CHF', amountMinor: amount, bankAccountId: b.acc('1020'), counterpartyKind: 'customer', counterpartyId: customer,
      allocations: [{ documentId: target, amountMinor: amount, ...allocation }], intent: 'post_payment', ...more,
    });
  return { b, id, customer, draft, issue, credit, legs, open, pay };
}
