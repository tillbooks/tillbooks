/**
 * US-A14.11 (D233 decision 16, row pay-advance): a customer prepayment recorded in the Werkbank books the receipt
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

test('two entry points, one filed figure: the bank line and the Werkbank post identical 1300 and 2200 legs and the same Q3 Ziffer 303', () => {
  const a = viaBankLine();
  const b = viaWerkbank();
  assert.deepEqual(vatLegs(b.t), vatLegs(a.t), 'the receipt VAT lines are the same lines');
  assert.equal(vatLegs(b.t).length, 3, 'debit 1300 gross, credit 1300 net, credit 2200 tax');
  for (const n of ['1300', '2200', '1100', '1020']) {
    assert.equal(balanceOf(b.t.store, b.t.workspaceId, n), balanceOf(a.t.store, a.t.workspaceId, n), n);
  }
  assert.equal(balanceOf(b.t.store, b.t.workspaceId, '2200'), -8100, 'the Umsatzsteuer is owed on receipt');
  assert.deepEqual(z303(b.t, '2026-07-01', '2026-09-30'), z303(a.t, '2026-07-01', '2026-09-30'));
  assert.deepEqual(z303(b.t, '2026-07-01', '2026-09-30'), { base: 100000, tax: 8100, reconciled: true });
});

test('the application in Q4 clears the receipt VAT on both paths alike; a replay clears nothing twice', () => {
  for (const make of [viaBankLine, viaWerkbank]) {
    const { t, paymentId } = make();
    const q4 = t.at('2026-10-05T09:00:00.000Z');
    const inv = issueInvoice(q4, { contactId: t.customerId, key: 'inv-q4' });
    const apply = { paymentId, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'apply' };
    must(allocatePayment(q4, apply), 'apply');
    const after = rowCounts(t.store, t.workspaceId);
    must(allocatePayment(q4, apply), 'replay');
    assert.deepEqual(rowCounts(t.store, t.workspaceId), after, 'a replayed application writes nothing');
    assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 0, `${make.name}: 1300 nets to zero`);
    assert.equal(balanceOf(t.store, t.workspaceId, '2200'), -8100, `${make.name}: the tax is owed once`);
    assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 0);
    assert.deepEqual(z303(t, '2026-10-01', '2026-12-31'), { base: 0, tax: 0, reconciled: true }, make.name);
  }
});

test('the Storno of an applied Werkbank Anzahlung reverses the payment, its receipt VAT and the clearing', () => {
  const { t, paymentId } = viaWerkbank();
  const q4 = t.at('2026-10-05T09:00:00.000Z');
  const inv = issueInvoice(q4, { contactId: t.customerId, key: 'inv-rev' });
  must(allocatePayment(q4, { paymentId, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'apply' }), 'apply');
  const rev = must(reversePayment(q4, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'r' }), 'reverse');
  assert.equal(typeof rev.reversalEntryId, 'string');
  assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 0);
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), -8100, 'only the invoice\'s own tax is left');
  assert.equal(balanceOf(t.store, t.workspaceId, '1020'), 0, 'the cash is reversed');
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 108100, 'the invoice is open again');
  const replay = must(reversePayment(q4, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'r' }), 'replay');
  assert.equal(replay.reversalEntryId, rev.reversalEntryId);
});

test('off (the default) or guthaben: no VAT on receipt, and the preview shows none', () => {
  const t = world();
  const pv = must(previewPayment(t.ctx, werkbank(t)), 'preview');
  assert.equal(pv.anzahlungVat, null);
  must(recordPayment(t.ctx, werkbank(t)), 'record');
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), 0);

  const u = world();
  on(u);
  must(recordPayment(u.ctx, werkbank(u, { onAccountKind: 'guthaben' })), 'guthaben');
  assert.equal(balanceOf(u.store, u.workspaceId, '2200'), 0, 'an overpayment is no prepayment: no VAT');
  assert.equal(balanceOf(u.store, u.workspaceId, '1300'), 0);
});

test('on: the preview shows the VAT legs and writes nothing; a replay posts once', () => {
  const t = world();
  on(t);
  const before = rowCounts(t.store, t.workspaceId);
  const pv = must(previewPayment(t.ctx, werkbank(t)), 'preview');
  assert.deepEqual(pv.anzahlungVat, { taxCode: 'UST81', grossMinor: 108100, taxMinor: 8100 });
  assert.ok(pv.legs.some((l) => l.accountNumber === '2200' && l.creditMinor === 8100));
  assert.equal(pv.balanced, true);
  assert.deepEqual(rowCounts(t.store, t.workspaceId), before);
  const first = must(recordPayment(t.ctx, werkbank(t)), 'record');
  const after = rowCounts(t.store, t.workspaceId);
  const again = must(recordPayment(t.ctx, werkbank(t)), 'replay');
  assert.equal(again.paymentId, first.paymentId);
  assert.deepEqual(rowCounts(t.store, t.workspaceId), after);
});

test('refusals: outgoing, a supplier, no counterparty, an allocation beside it, a bad kind', () => {
  const t = world();
  on(t);
  refused(recordPayment(t.ctx, werkbank(t, { direction: 'outgoing' })), 'invalid_input', 'outgoing');
  refused(recordPayment(t.ctx, werkbank(t, { counterpartyKind: 'supplier' })), 'invalid_input', 'supplier');
  refused(recordPayment(t.ctx, werkbank(t, { counterpartyId: undefined })), 'invalid_input', 'no counterparty');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'inv-mix' });
  refused(recordPayment(t.ctx, werkbank(t, { amountMinor: 216200, allocations: [{ documentId: inv.id, amountMinor: 108100 }] })), 'invalid_input', 'with allocation');
  refused(recordPayment(t.ctx, werkbank(t, { onAccountKind: 'vorschuss' })), 'invalid_input', 'bad kind');
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), -8100, 'only the invoice\'s own tax');
  assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 0, 'no receipt VAT was written');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').get(t.workspaceId).n, 0, 'no payment was written');
});

test('§H-TENANT: a neighbour workspace on the same store reads none of the receipt VAT and cannot apply the Anzahlung', () => {
  const { t, paymentId } = viaWerkbank();
  const other = secondWorkspace(t);
  assert.equal(balanceOf(t.store, other.workspaceId, '2200'), 0);
  assert.equal(balanceOf(t.store, other.workspaceId, '1300'), 0);
  const inv = issueInvoice(other.ctx, { contactId: other.customerId, key: 'inv-neighbour' });
  const res = allocatePayment(other.ctx, { paymentId, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'x' });
  assert.equal(res.ok, false, 'the payment does not exist in the neighbour workspace');
  assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 8100, 'the owner\'s receipt VAT is untouched');
});

test('a refund of a Werkbank Anzahlung corrects its receipt VAT back to the pre-Anzahlung Ziffer 303 (integration critic major)', () => {
  const { t, paymentId } = viaWerkbank();
  const q3 = ['2026-07-01', '2026-09-30'];
  assert.deepEqual(z303(t, ...q3), { base: 100000, tax: 8100, reconciled: true }, 'the receipt declares 1000.00 + 81.00');
  assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 8100, 'debit 108100 gross, credit 100000 net: the 81.00 paid ahead');
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), -8100);
  const line = importLines(t, {
    statementId: 'ref',
    from: '2026-09-01',
    to: '2026-09-30',
    entries: [{ ref: 'RF', amountMinor: 108100, cd: 'DBIT', date: '2026-09-25', name: 'Feldmann Kunde AG', ustrd: 'Rückzahlung Anzahlung' }],
  }).lines['RF'];
  const refund = must(bookBankLine(t.ctx, { bankTxnId: line, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'rf' }), 'refund');
  assert.ok(!(refund.warnings ?? []).includes('anzahlung_vat_refund_uncorrected'), 'the default `reverse` corrects it');
  const clearings = t.store.db
    .prepare('SELECT gross_minor AS g, applied_minor AS a, kind FROM bank_anzahlung_vat_clearing WHERE workspace_id = ? AND payment_id = ?')
    .all(t.workspaceId, paymentId);
  assert.deepEqual(clearings.map((c) => ({ ...c })), [{ g: 108100, a: 108100, kind: 'refund' }], 'one refund clearing for the whole gross');
  assert.deepEqual(z303(t, ...q3), { base: 0, tax: 0, reconciled: true }, 'back to the figure before the Anzahlung: 100000 - 100000 and 8100 - 8100');
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), 0, 'no Umsatzsteuer is owed on cash handed back');
  assert.equal(balanceOf(t.store, t.workspaceId, '1300'), 0, '8100 - 8100');
  assert.equal(balanceOf(t.store, t.workspaceId, '1020'), 0, '108100 in, 108100 out');
});
