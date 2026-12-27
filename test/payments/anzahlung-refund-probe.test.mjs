/**
 * The integration critic's r2 refund probe (23.11.2026), kept as a test: uneven refunds and applications of a
 * received Anzahlung's receipt VAT (Werkbank and bank line) reconcile to the Rappen, Ziffer 303 and the
 * 1300/2200/1020 balances asserted. Imports adjusted, the probe's logs became assertions.
 *
 * Original header: US-A14.11 (D233 decision 16, row pay-advance): a customer prepayment recorded in the Werkbank books the receipt
 * VAT exactly as the same prepayment booked on the bank line, so one prepayment never yields two VAT figures.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented customer, a hand-spelled statement, the canonical 1'000.00 + 8.1% =
 * 1'081.00 of the A14 suites. Two identical worlds: one books the CHF 1'081.00 on the bank line (`bookBankLine`,
 * the reference path), the other through `record_payment` with `onAccountKind: 'anzahlung'`. Held on ROWS and on
 * the MWST-Abrechnung (Ziffer 303 of both quarters), then through the application, a replay and the Storno.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, importLines, must, refused, rowCounts, balanceOf, issueInvoice, secondWorkspace } from '../banking/bank-inbox-support.mjs';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { recordPayment, previewPayment, allocatePayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';

const DATE = '2026-09-20';

function on(t) {
  must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40 MWSTG', idempotencyKey: 'vat-on' }), 'setting');
}

/** Ziffer 303 (8.1 %) base and tax of the return for one quarter. */
function z303(t, periodStart, periodEnd) {
  const ret = must(computeVatReturn(t.ctx, { periodStart, periodEnd }), 'return');
  const l = ret.lines.find((x) => x.code === '303');
  return { base: l?.baseMinor ?? 0, tax: l?.taxMinor ?? 0, reconciled: ret.reconciled };
}

/** The VAT legs (1300 and 2200) of every posted entry, as sorted [number, debit, credit, taxCode] tuples. */
function vatLegs(t) {
  return t.store.db
    .prepare(
      `SELECT a.number AS n, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS code
         FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number IN ('1300', '2200')
          AND e.source IN ('camt', 'payment')`,
    )
    .all(t.workspaceId)
    .map((r) => [r.n, r.d, r.c, r.code])
    .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
}

const werkbank = (t, extra = {}) => ({
  direction: 'incoming',
  date: DATE,
  amountMinor: 108100,
  bankAccountId: t.bankId,
  counterpartyId: t.customerId,
  onAccountKind: 'anzahlung',
  intent: PAYMENT_INTENTS.record,
  idempotencyKey: 'p-anz',
  ...extra,
});

function viaBankLine() {
  const t = world();
  on(t);
  const line = importLines(t, { statementId: 'anz', from: '2026-09-01', to: '2026-09-30', entries: [{ ref: 'AN', amountMinor: 108100, cd: 'CRDT', date: DATE, name: 'Feldmann Kunde AG', ustrd: 'Anzahlung Projekt' }] }).lines['AN'];
  const res = must(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'b' }), 'book');
  return { t, paymentId: res.paymentId };
}

function viaWerkbank() {
  const t = world();
  on(t);
  const res = must(recordPayment(t.ctx, werkbank(t)), 'record');
  return { t, paymentId: res.paymentId, entryId: res.entryId };
}

import { reopenBankLine } from '../../dist/core/banking/index.js';
const q3 = ['2026-07-01', '2026-09-30'];
const q4 = ['2026-10-01', '2026-12-31'];
function refundLine(t, ref, amountMinor, date) {
  return importLines(t, { statementId: `s-${ref}`, from: date.slice(0, 8) + '01', to: date.slice(0, 8) + '28', entries: [{ ref, amountMinor, cd: 'DBIT', date, name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung' }] }).lines[ref];
}
const bal = (t) => ({ b1300: balanceOf(t.store, t.workspaceId, '1300'), b2200: balanceOf(t.store, t.workspaceId, '2200'), b1020: balanceOf(t.store, t.workspaceId, '1020') });

test('A: two-step refund of a Werkbank Anzahlung', () => {
  const { t } = viaWerkbank();
  const ls = importLines(t, { statementId: 's-A', from: '2026-09-21', to: '2026-09-28', entries: [
    { ref: 'R1', amountMinor: 50000, cd: 'DBIT', date: '2026-09-25', name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung 1' },
    { ref: 'R2', amountMinor: 58100, cd: 'DBIT', date: '2026-09-26', name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung 2' },
    { ref: 'R3', amountMinor: 100, cd: 'DBIT', date: '2026-09-27', name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung 3' }] }).lines;
  const l1 = ls.R1;
  const r1 = bookBankLine(t.ctx, { bankTxnId: l1, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'r1' });
  console.log('A r1', r1.ok, r1.error ?? '', JSON.stringify(r1.warnings ?? []), JSON.stringify(bal(t)));
  const l2 = ls.R2;
  const r2 = bookBankLine(t.ctx, { bankTxnId: l2, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'r2' });
  console.log('A r2', r2.ok, r2.error ?? '', JSON.stringify(bal(t)), JSON.stringify(z303(t, ...q3)));
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r2.ok, true, `the uneven second refund books: ${JSON.stringify(r2)}`);
  assert.deepEqual(bal(t), { b1300: 0, b2200: 0, b1020: 0 }, '108100 in, 50000 + 58100 out, the receipt VAT fully corrected');
  assert.deepEqual(z303(t, ...q3), { base: 0, tax: 0, reconciled: true });
  const l3 = ls.R3;
  const r3 = bookBankLine(t.ctx, { bankTxnId: l3, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'r3' });
  console.log('A r3 beyond', r3.ok, r3.error ?? '');
  assert.equal(r3.ok, false, 'nothing is left of the Guthaben');
  assert.equal(r3.error, 'refund_exceeds_guthaben');
  const clr = t.store.db.prepare('SELECT kind, gross_minor, applied_minor FROM bank_anzahlung_vat_clearing WHERE workspace_id = ?').all(t.workspaceId);
  console.log('A clearings', JSON.stringify(clr));
  // reopen the first refund, then rebook
  const ro = reopenBankLine(t.ctx, { bankTxnId: l1, reason: 'falsch', idempotencyKey: 'ro1' });
  console.log('A reopen r1', ro.ok, ro.error ?? '', JSON.stringify(bal(t)), JSON.stringify(z303(t, ...q3)));
  const r1b = bookBankLine(t.ctx, { bankTxnId: l1, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'r1b' });
  console.log('A rebook r1', r1b.ok, r1b.error ?? '', JSON.stringify(bal(t)), JSON.stringify(z303(t, ...q3)));
  assert.equal(ro.ok, true, JSON.stringify(ro));
  assert.equal(r1b.ok, true, JSON.stringify(r1b));
  assert.deepEqual(bal(t), { b1300: 0, b2200: 0, b1020: 0 }, 'reopened and booked again: still exact');
  assert.deepEqual(z303(t, ...q3), { base: 0, tax: 0, reconciled: true });
});

test('B: partial application then refund the rest (Q4)', () => {
  const { t, paymentId } = viaWerkbank();
  const c4 = t.at('2026-10-05T09:00:00.000Z');
  const inv = issueInvoice(c4, { contactId: t.customerId, netMinor: 50000, key: 'inv-half' });
  const ap = allocatePayment(c4, { paymentId, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'ap' });
  console.log('B apply', ap.ok, ap.error ?? '', inv.totalMinor, JSON.stringify(bal(t)));
  const l = refundLine(t, 'RB', 108100 - inv.totalMinor, '2026-10-10');
  const r = bookBankLine(t.ctx, { bankTxnId: l, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'rb' });
  console.log('B refund', r.ok, r.error ?? '', JSON.stringify(bal(t)), 'q3', JSON.stringify(z303(t, ...q3)), 'q4', JSON.stringify(z303(t, ...q4)));
  assert.equal(ap.ok, true);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(bal(t), { b1300: 0, b2200: -4050, b1020: 54050 }, 'only the invoice\'s own 40.50 is owed');
  assert.deepEqual(z303(t, ...q3), { base: 100000, tax: 8100, reconciled: true });
  assert.deepEqual(z303(t, ...q4), { base: -50000, tax: -4050, reconciled: true }, 'invoice +500.00, clearing -500.00, refund -500.00');
});

test('C: full refund then Storno of the Werkbank payment, then reopen the refund line', () => {
  const { t, paymentId } = viaWerkbank();
  const l = refundLine(t, 'RC', 108100, '2026-09-25');
  const r = must(bookBankLine(t.ctx, { bankTxnId: l, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'rc' }), 'refund');
  console.log('C refunded', JSON.stringify(bal(t)), JSON.stringify(z303(t, ...q3)));
  const rev = reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv' });
  console.log('C storno', rev.ok, rev.error ?? '', JSON.stringify(rev).slice(0, 300), JSON.stringify(bal(t)), JSON.stringify(z303(t, ...q3)));
  // Integration critic r2 (d): the refunded Guthaben cannot be reversed while its refund stands.
  assert.equal(rev.ok, false, 'the reversal of a refunded Anzahlung is refused');
  assert.equal(rev.error, 'payment_refunded');
  assert.match(rev.hint, /reverse the refund first/);
  assert.deepEqual(bal(t), { b1300: 0, b2200: 0, b1020: 0 }, 'the refusal wrote nothing');
  const ro = reopenBankLine(t.ctx, { bankTxnId: l, reason: 'x', idempotencyKey: 'roc' });
  console.log('C reopen', ro.ok, ro.error ?? '', JSON.stringify(bal(t)), JSON.stringify(z303(t, ...q3)));
  assert.equal(ro.ok, true, JSON.stringify(ro));
  assert.deepEqual(bal(t), { b1300: 8100, b2200: -8100, b1020: 108100 }, 'the refund undone: the Anzahlung and its receipt VAT stand again');
  const rev2 = reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv2' });
  assert.equal(rev2.ok, true, `once the refund is reversed the payment reverses: ${JSON.stringify(rev2)}`);
  assert.deepEqual(bal(t), { b1300: 0, b2200: 0, b1020: 0 }, 'everything back to 0');
  const clr = t.store.db.prepare('SELECT entry_id, kind, gross_minor, applied_minor, (SELECT status FROM journal_entry WHERE id = entry_id) AS st FROM bank_anzahlung_vat_clearing WHERE workspace_id = ?').all(t.workspaceId);
  console.log('C clearings', JSON.stringify(clr));
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), 0);
  assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 0);
  assert.deepEqual(z303(t, ...q3), { base: 0, tax: 0, reconciled: true });
});

test('D: two-step refund on a BANK-LINE Anzahlung (control)', () => {
  const { t } = viaBankLine();
  const ls = importLines(t, { statementId: 's-D', from: '2026-10-01', to: '2026-10-28', entries: [
    { ref: 'D1', amountMinor: 50000, cd: 'DBIT', date: '2026-10-05', name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung 1' },
    { ref: 'D2', amountMinor: 58100, cd: 'DBIT', date: '2026-10-06', name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung 2' }] }).lines;
  const r1 = bookBankLine(t.ctx, { bankTxnId: ls.D1, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'd1' });
  const r2 = bookBankLine(t.ctx, { bankTxnId: ls.D2, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'd2' });
  console.log('D', r1.ok, r1.error ?? '', r2.ok, r2.error ?? '', JSON.stringify(r2).slice(0, 400), JSON.stringify(bal(t)));
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r2.ok, true, `the uneven second refund of a bank-line Anzahlung books: ${JSON.stringify(r2).slice(0, 300)}`);
  assert.deepEqual(bal(t), { b1300: 0, b2200: 0, b1020: 0 });
  assert.deepEqual(z303(t, ...q3), { base: 100000, tax: 8100, reconciled: true }, 'the receipt quarter declares it');
  assert.deepEqual(z303(t, ...q4), { base: -100000, tax: -8100, reconciled: true }, 'the refund quarter corrects it, 46.25 + 34.75 style splits summing to 81.00');
});

test('E: Werkbank, uneven application then refund the rest', () => {
  const { t, paymentId } = viaWerkbank();
  const c4 = t.at('2026-10-05T09:00:00.000Z');
  const inv = issueInvoice(c4, { contactId: t.customerId, netMinor: 30000, key: 'inv-30' });
  const ap = allocatePayment(c4, { paymentId, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'ap' });
  const l = refundLine(t, 'RE', 108100 - inv.totalMinor, '2026-10-10');
  const r = bookBankLine(t.ctx, { bankTxnId: l, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 're' });
  console.log('E', ap.ok, inv.totalMinor, r.ok, r.error ?? '', JSON.stringify(bal(t)));
  assert.equal(ap.ok, true);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(bal(t), { b1300: 0, b2200: -2430, b1020: 32430 }, 'only the 300.00 invoice\'s 24.30 is owed');
});

test('F: Werkbank, application of 500.00 (uneven) then two applications to the rest', () => {
  const { t, paymentId } = viaWerkbank();
  const c4 = t.at('2026-10-05T09:00:00.000Z');
  const inv = issueInvoice(c4, { contactId: t.customerId, netMinor: 100000, key: 'inv-big' });
  const a1 = allocatePayment(c4, { paymentId, allocations: [{ documentId: inv.id, amountMinor: 50000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'a1' });
  const a2 = allocatePayment(c4, { paymentId, allocations: [{ documentId: inv.id, amountMinor: 58100 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'a2' });
  console.log('F', a1.ok, a1.error ?? '', a2.ok, a2.error ?? '', JSON.stringify(bal(t)));
  assert.equal(a1.ok, true, JSON.stringify(a1));
  assert.equal(a2.ok, true, `the uneven second application books: ${JSON.stringify(a2)}`);
  assert.deepEqual(bal(t), { b1300: 0, b2200: -8100, b1020: 108100 }, 'the tax is owed once, by the invoice');
  assert.deepEqual(z303(t, ...q4), { base: 0, tax: 0, reconciled: true }, 'invoice +1000.00 / 81.00, clearings -1000.00 / -81.00');
});
