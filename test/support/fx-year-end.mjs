/**
 * Books with EUR money in them, for the revaluation at the year end (D330, A22 §4a). Every figure is invented.
 *
 * The EUR bank is a registered Bankkonto on 1025, so its currency is on file. Rates are set by the test.
 */

import { book, c } from './year-end-book.mjs';

export { book, c };

/** The balance date of every test here. */
export const DAY = '2026-12-31';

export function eurBook({ at = '2027-02-15', beside, bank = true } = {}) {
  const b = book({ at, ...(beside === undefined ? {} : { beside }) });
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test' });
  if (bank) {
    b.must('create_account', { number: '1025', name: 'Bank EUR', type: 'asset' });
    b.must('create_bank_account', { name: 'EUR-Konto', iban: 'CH5604835012345678009', currency: 'EUR', ledgerAccountId: b.acc('1025') });
  }
  b.cust = b.must('create_contact', { partyRole: 'customer', name: 'Kunde Muster AG' }).contact.id;
  b.vend = b.must('create_contact', { partyRole: 'vendor', name: 'Lieferant Muster GmbH' }).contact.id;

  /** An issued invoice over `euro` net plus 8.1 percent, at the rate of its day. */
  b.invoice = (date, euro, currency = 'EUR') => {
    b.goTo(date);
    const id = b.must('create_document', {
      type: 'invoice',
      contactId: b.cust,
      currency,
      dueDate: date,
      lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: c(euro), taxCode: 'UST81', supplyDate: date }],
    }).document.id;
    b.must('issue_invoice', { invoiceId: id });
    return id;
  };
  let bills = 0;
  b.bill = (date, euro, fxRate, account = '6500', currency = 'EUR') => {
    bills += 1;
    const drafted = b.must('create_vendor_bill', {
      vendorId: b.vend,
      billDate: date,
      dueDate: date,
      vendorReference: `R-${bills}`,
      currency,
      fxRate,
      amountMinor: c(euro),
      amountIsGross: true,
      expenseAccountId: b.acc(account),
    });
    const id = drafted.vendorBillId ?? drafted.bill?.id ?? drafted.id;
    b.must('post_vendor_bill', { vendorBillId: id });
    return id;
  };
  const pay = (direction, counterpartyKind) => (date, euro, allocations, more = {}) =>
    b.must('record_payment', {
      direction,
      date,
      currency: 'EUR',
      amountMinor: c(euro),
      bankAccountId: b.acc('1025'),
      counterpartyKind,
      counterpartyId: counterpartyKind === 'customer' ? b.cust : b.vend,
      ...(allocations === undefined ? {} : { allocations }),
      intent: 'post_payment',
      ...more,
    }).paymentId;
  /** Money from a customer, money to a supplier, and each of them back. */
  b.payIn = pay('incoming', 'customer');
  b.payBack = pay('outgoing', 'customer');
  b.payOut = pay('outgoing', 'supplier');
  b.allocate = (paymentId, allocations) => b.must('allocate_payment', { paymentId, allocations, intent: 'allocate_payment' });
  b.reval = (periodEnd = DAY) => b.must('fx_revaluation', { periodEnd });
  b.book = (periodEnd = DAY) => b.must('post_fx_revaluation', { periodEnd });
  b.mode = (number, fxRevaluation) => b.must('update_account', { accountId: b.acc(number), fxRevaluation });

  /** An open EUR invoice of EUR `euro` taken over from the old system on 01.01.2026 at 0.95, its opening on 1100 beside it. */
  b.migratedInvoice = (euro, { openingInEuro }) => {
    b.goTo('2026-01-05');
    b.rate('0.9500', '2025-12-20');
    const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
    if (openingInEuro) b.post('2026-01-01', '1100', '2800', euro, { currency: 'EUR', fxRate: '0.9500' });
    else b.post('2026-01-01', '1100', '2800', euro * 0.95);
    return b.must('import_open_items', {
      planId,
      side: 'ar',
      rows: [{ contactId: b.cust, number: 'ALT-1', issueDate: '2025-12-20', dueDate: '2026-01-20', currency: 'EUR', lines: [{ description: 'Alt', netMinor: c(euro), taxMinor: 0 }] }],
    }).imported[0].documentId;
  };
  return b;
}

/** `account currency foreign francs worth`, one string per position: what a person reads off the page. */
export const lines = (view) => view.positions.map((p) => `${p.accountNumber} ${p.currency} ${p.fcAmountMinor} ${p.bookChfMinor} ${p.revaluedChfMinor}`);
export const named = (view) => view.unvaluedPositions.map((p) => `${p.accountNumber} ${p.currency} ${p.reason}`);
export const leftOut = (view) => view.leftOut.map((p) => `${p.accountNumber} ${p.reason}`);
