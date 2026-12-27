// @ts-nocheck
/**
 * erf-V10 (US-A05.11): a code got its start day after it was used. A new use before that day is refused; every correction
 * of what stands keeps its code and is booked. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import * as S from '../purchase/support.mjs';
import * as P from '../payments/support.mjs';
import * as B from '../banking/bank-inbox-support.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import { recordExpense, correctVendorBill, correctVendorBillVat, createVendorCredit, postVendorBill, postVendorCredit, updateVendorBillDraft } from '../../dist/core/purchase/index.js';
import { recordPayment, allocatePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { upsertTaxCode } from '../../dist/core/vat/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';

const good = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const starts = (store, workspaceId, code, day) => store.db.prepare('UPDATE tax_code SET valid_from = ? WHERE workspace_id = ? AND code = ?').run(day, workspaceId, code);
const EARLY = 'tax_code_not_valid_yet';

function billed() {
  const t = S.setup();
  const vendor = S.addVendor(t.ctx, 'Beispiel Lieferant AG', 'v1');
  const bill = good(recordExpense(t.ctx, S.billInput(t, vendor, { vendorReference: 'B-1', idempotencyKey: 'b1' })));
  starts(t.ctx.store, t.ctx.workspaceId, 'VST-M', '2026-12-01');
  const again = recordExpense(t.ctx, S.billInput(t, vendor, { vendorReference: 'B-2', idempotencyKey: 'b2' }));
  assert.equal(again.error, EARLY, 'a new bill with the code is refused');
  return { t, vendorBillId: bill.vendorBillId };
}

test('a bill with a code used too early is corrected to no VAT, but not to another code that is too early', () => {
  const { t, vendorBillId } = billed();
  good(upsertTaxCode(t.ctx, { code: 'VST-NEU', kind: 'input', rateBp: 260, formLine: '400', validFrom: '2026-12-01' }));
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId, taxCode: 'VST-NEU', date: '2026-07-10', idempotencyKey: 'c0' }).error, EARLY);
  good(correctVendorBillVat(t.ctx, { vendorBillId, taxCode: 'none', date: '2026-07-10', idempotencyKey: 'c1' }));
});

test('a booked bill taken back and opened again keeps its code; another code on the new draft is judged', () => {
  for (const lined of [false, true]) {
    const { t, vendorBillId } = lined ? billedInLines() : billed();
    if (!lined) good(upsertTaxCode(t.ctx, { code: 'VST-NEU', kind: 'input', rateBp: 260, formLine: '400', validFrom: '2026-12-01' }));
    good(settingsSet(t.ctx, { key: 'bills.correct_booked', value: 'today', reason: 'x', idempotencyKey: 'cb' }));
    const again = good(correctVendorBill(t.ctx, { vendorBillId, reason: 'Betrag falsch', idempotencyKey: 'fix' }));
    const change = lined ? { lines: [{ amountMinor: 1026, taxCode: 'VST-NEU', accountId: t.acc('6500') }] } : { taxCode: 'VST-NEU' };
    const db = t.ctx.store.db;
    db.exec('SAVEPOINT other');
    good(updateVendorBillDraft(t.ctx, { vendorBillId: again.vendorBillId, ...change, idempotencyKey: 'up' }));
    assert.equal(postVendorBill(t.ctx, { vendorBillId: again.vendorBillId, idempotencyKey: 'pn' }).error, EARLY);
    db.exec('ROLLBACK TO other'); db.exec('RELEASE other');
    good(postVendorBill(t.ctx, { vendorBillId: again.vendorBillId, idempotencyKey: 'po' }));
  }
});

test('a booked bill opened again and moved to a day before the start of its code is judged like a new one', () => {
  for (const lined of [false, true]) {
    for (const [name, move, ok] of [['bill date', { billDate: '2026-06-01', supplyDate: '2026-06-01', dueDate: '2026-07-01' }, false], ['supply date', { supplyDate: '2026-06-01' }, false], ['a later day', { supplyDate: '2026-07-02' }, true]]) {
      const { t, vendorBillId } = lined ? billedInLines() : billed();
      starts(t.ctx.store, t.ctx.workspaceId, 'VST-M', '2026-06-15'); // the bill was booked lawfully
      good(settingsSet(t.ctx, { key: 'bills.correct_booked', value: 'today', reason: 'x', idempotencyKey: 'cb' }));
      const { vendorBillId: draft } = good(correctVendorBill(t.ctx, { vendorBillId, reason: 'falscher Tag', idempotencyKey: 'fix' }));
      good(updateVendorBillDraft(t.ctx, { vendorBillId: draft, ...move, idempotencyKey: 'up' }));
      const entries = t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
      const posted = postVendorBill(t.ctx, { vendorBillId: draft, idempotencyKey: 'po' });
      assert.equal(ok ? posted.ok : posted.error, ok ? true : EARLY, `${name}, lines ${lined}: ${JSON.stringify(posted)}`);
      if (!ok) assert.equal(t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, entries);
    }
  }
});

test('a supplier credit on such a bill posts', () => {
  const { t, vendorBillId } = billed();
  const credit = good(createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 21620, correctsBillId: vendorBillId, idempotencyKey: 'cr' }));
  good(postVendorCredit(t.ctx, { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'crp' }));
});

test('Skonto on a supplier payment is booked', () => {
  const { t, vendorBillId } = billed();
  good(recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-05', amountMinor: 105938, bankAccountId: t.bankId, allocations: [{ vendorBillId, amountMinor: 105938, skontoMinor: 2000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'sk' }));
});

test('Skonto, a write-off with VAT and its recovery on a customer invoice are booked', () => {
  const t = P.setup();
  const first = P.issueInvoice(t.ctx, { contactId: t.customerId, key: 'i1' });
  const second = P.issueInvoice(t.ctx, { contactId: t.customerId, key: 'i2' });
  starts(t.ctx.store, t.ctx.workspaceId, 'UST81', '2026-12-01');
  const pay = (key, allocation, amountMinor) => good(recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, allocations: [allocation], intent: PAYMENT_INTENTS.record, idempotencyKey: key }));
  pay('p1', { documentId: first.id, amountMinor: 105938, skontoMinor: 2000 }, 105938);
  pay('p2', { documentId: second.id, amountMinor: 90000, writeOffMinor: 18100 }, 90000);
  pay('p3', { documentId: second.id, amountMinor: 0, recoveryMinor: 5000 }, 5000);
});

test('an Anzahlung received before the start day is applied in parts, the last part books the earlier ones again', () => {
  const t = B.world();
  B.must(settingsSet(t.ctx, { key: 'bank.anzahlung_vat', value: true, reason: 'x', idempotencyKey: 'on' }), 's');
  const paid = B.must(recordPayment(t.ctx, { direction: 'incoming', date: '2026-09-20', amountMinor: 108100, bankAccountId: t.bankId, counterpartyId: t.customerId, onAccountKind: 'anzahlung', intent: PAYMENT_INTENTS.record, idempotencyKey: 'pa' }), 'p');
  const later = t.at('2026-10-05T09:00:00.000Z');
  const invoice = B.issueInvoice(later, { contactId: t.customerId, key: 'i1' });
  starts(t.store, t.workspaceId, 'UST81', '2026-10-01');
  const apply = (key, amountMinor) => good(allocatePayment(later, { paymentId: paid.paymentId, allocations: [{ documentId: invoice.id, amountMinor }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: key }));
  apply('a1', 40000);
  apply('a2', invoice.totalMinor - 40000);
  const left = t.store.db
    .prepare("SELECT SUM(l.debit_minor - l.credit_minor) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = '1300'")
    .get(t.workspaceId).n;
  assert.equal(left, 0, 'nothing of the tax paid ahead is left behind');
});

test('a sale at the till is given back, a new one is refused', () => {
  const t = posWorld();
  const sell = (key) => t.c('pos_sale_post', { lines: [{ description: 'Kaffee', quantity: 1, unitPriceMinor: 4500 }], tenders: [{ tender: 'cash', amountMinor: 4500 }], idempotencyKey: key });
  const sale = good(sell('s1')).sale;
  starts(t.deps.store, t.workspaceId, sale.lines[0].taxCode, '2026-12-01');
  assert.equal(sell('s2').error, EARLY);
  good(t.c('pos_refund_post', { saleId: sale.saleId, idempotencyKey: 'r1' }));
});

test('a payload cannot claim the engine’s mark', () => {
  const { t } = billed();
  const post = t.ctx;
  const line = JSON.parse(JSON.stringify({ taxCodeCarried: true, 'till.carriedTaxCode': true }));
  const id = (n) => post.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(post.workspaceId, n).id;
  const no = postEntry(post, { date: '2026-07-10', source: 'manual', idempotencyKey: 'pl', lines: [{ ...line, account: id('6500'), debit: 10000, taxCode: 'VST-M' }, { account: id('1170'), debit: 810 }, { account: id('2000'), credit: 10810 }] });
  assert.equal(no.ok, false);
  assert.equal(no.error, EARLY);
});

test('a supplier credit without its bill and a refund without its sale choose their code anew, so they are judged', () => {
  const { t } = billed();
  const credit = (key, creditDate) => createVendorCredit(t.ctx, { vendorId: S.addVendor(t.ctx, `Lieferant ${key}`, key), creditDate, amountMinor: 10810, expenseAccountId: t.ctx.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(t.ctx.workspaceId).id, taxCode: 'VST-M', idempotencyKey: key });
  assert.equal(credit('free', '2026-07-10').error, EARLY);
  // A draft written before the code got a later start day is judged when it is posted.
  starts(t.ctx.store, t.ctx.workspaceId, 'VST-M', null);
  const draft = good(credit('draft', '2026-07-10'));
  starts(t.ctx.store, t.ctx.workspaceId, 'VST-M', '2026-12-01');
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'dp' }).error, EARLY);

  const w = posWorld();
  const back = (key) => w.c('pos_refund_post', { reason: 'ohne Beleg', lines: [{ description: 'Kaffee', amountMinor: 450, taxCode: 'UST81' }], idempotencyKey: key });
  good(back('f1'));
  starts(w.deps.store, w.workspaceId, 'UST81', '2099-01-01');
  const no = back('f2');
  assert.deepEqual([no.error, no.field], [EARLY, 'lines[0].taxCode']);
});

test('a credit on a bill keeps the codes of that bill, and a code the bill never had is a new choice', () => {
  const { t, vendorBillId } = billed();
  good(upsertTaxCode(t.ctx, { code: 'VST-NEU', kind: 'input', rateBp: 260, formLine: '400', validFrom: '2026-12-01' }));
  const credit = (key, taxCode) => createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 1000, correctsBillId: vendorBillId, taxCode, idempotencyKey: key });
  assert.equal(credit('new', 'VST-NEU').error, EARLY);
  good(postVendorCredit(t.ctx, { vendorCreditId: good(credit('own', 'VST-M')).vendorCreditId, idempotencyKey: 'ownp' }));
  starts(t.ctx.store, t.ctx.workspaceId, 'VST-NEU', null);
  // Valid that day, the code is still none of this bill's: D341 lets a credit take back only what the bill carries on it.
  assert.equal(credit('draft', 'VST-NEU').error, 'over_credit');
});

/** The join with D341: a supplier credit of several lines, with a discount line, whose input tax goes up again. */
function billedInLines(discountOn = '6500') {
  const t = S.setup();
  const vendor = S.addVendor(t.ctx, 'Seilerei Morgentau GmbH', 'v1');
  const id = (n) => t.ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.ctx.workspaceId, n).id;
  const bill = good(recordExpense(t.ctx, S.billInput(t, vendor, {
    amountMinor: undefined, expenseAccountId: undefined, taxCode: undefined, vendorReference: 'L-1', idempotencyKey: 'l1',
    lines: [
      { text: 'Seil', amountMinor: 108103, taxCode: 'VST-M', accountId: id('6500') },
      { text: 'Rabatt', kind: 'discount', amountMinor: 10810, taxCode: 'VST-M', accountId: id(discountOn) },
    ],
  })));
  good(upsertTaxCode(t.ctx, { code: 'VST-NEU', kind: 'input', rateBp: 260, formLine: '400', validFrom: '2026-12-01' }));
  starts(t.ctx.store, t.ctx.workspaceId, 'VST-M', '2026-12-01');
  const line = (taxCode, amountMinor, extra = {}) => ({ amountMinor, taxCode, accountId: id('6500'), ...extra });
  const credit = (key, lines, extra = {}) => createVendorCredit(t.ctx, { creditDate: '2026-07-10', idempotencyKey: key, correctsBillId: bill.vendorBillId, lines, ...extra });
  const post = (r) => postVendorCredit(t.ctx, { vendorCreditId: r.vendorCreditId, idempotencyKey: `p-${r.vendorCreditId}` });
  const drafts = () => t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_credit').get().n;
  return { t, vendor, vendorBillId: bill.vendorBillId, line, credit, post, drafts };
}

test('a credit of several lines: every line is judged, and the refusal names the one that chose anew', () => {
  const w = billedInLines();
  const no = w.credit('two', [w.line('VST-M', 5405), w.line('VST-NEU', 1026)]);
  assert.deepEqual([no.error, no.field, no.taxCode, w.drafts()], [EARLY, 'lines[1].taxCode', 'VST-NEU', 0]);
  const free = w.credit('free', [w.line('none', 500), w.line('VST-M', 5405)], { correctsBillId: undefined, vendorId: w.vendor });
  assert.deepEqual([free.error, free.field], [EARLY, 'lines[1].taxCode'], 'without the bill the old code is a new choice too');
});

test('a credit of several lines: the bill’s own codes post, a discount line and the whole bill included', () => {
  const w = billedInLines();
  good(w.post(good(w.credit('part', [w.line('VST-M', 21620), w.line('VST-M', 2162, { kind: 'discount' }), w.line('none', 100)]))));
  const whole = billedInLines();
  good(whole.post(good(createVendorCredit(whole.t.ctx, { creditDate: '2026-07-10', amountMinor: 97293, correctsBillId: whole.vendorBillId, idempotencyKey: 'all' }))));
  const left = whole.t.ctx.store.db.prepare("SELECT SUM(l.debit_minor - l.credit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '1170'").get(whole.t.ctx.workspaceId).n;
  assert.equal(left, 0);
});

test('a credit of several lines drafted before the start day moved is judged line by line at the posting, and books nothing', () => {
  const w = billedInLines();
  const db = w.t.ctx.store.db;
  starts(w.t.ctx.store, w.t.ctx.workspaceId, 'VST-NEU', null);
  const draft = good(w.credit('late', [w.line('none', 500), w.line('VST-NEU', 1026)], { correctsBillId: undefined, vendorId: w.vendor }));
  starts(w.t.ctx.store, w.t.ctx.workspaceId, 'VST-NEU', '2026-12-01');
  const entries = db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const no = w.post(draft);
  assert.deepEqual([no.error, no.field], [EARLY, 'lines[1].taxCode']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, entries);
  good(settingsSet(w.t.ctx, { key: 'vat.code_start_day', value: 'off', reason: 'x', idempotencyKey: 'off' }));
  good(postVendorCredit(w.t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'again' }));
});

test('a bill of several lines takes another code although its old one starts later, a discount on its own account included', () => {
  const w = billedInLines('4000');
  good(correctVendorBillVat(w.t.ctx, { vendorBillId: w.vendorBillId, taxCode: 'none', date: '2026-07-10', idempotencyKey: 'c1' }));
});

test('the start day of another company’s code judges nothing here', () => {
  const t = S.setup();
  const db = t.ctx.store.db;
  db.exec('PRAGMA foreign_keys = OFF');
  const row = { ...db.prepare("SELECT * FROM tax_code WHERE workspace_id = ? AND code = 'VST-M'").get(t.ctx.workspaceId), workspace_id: 'ws-aaa', valid_from: '2099-01-01' };
  if ('id' in row) row.id = 'x-code';
  const cols = Object.keys(row);
  // The foreign row stands first in the table, so a read without the company would find it.
  const mine = db.prepare("SELECT * FROM tax_code WHERE workspace_id = ? AND code = 'VST-M'").get(t.ctx.workspaceId);
  const put = db.prepare(`INSERT INTO tax_code (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  db.prepare("DELETE FROM tax_code WHERE workspace_id = ? AND code = 'VST-M'").run(t.ctx.workspaceId);
  put.run(...cols.map((c) => row[c]));
  put.run(...cols.map((c) => mine[c]));
  const expenseAccountId = db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(t.ctx.workspaceId).id;
  good(createVendorCredit(t.ctx, { vendorId: S.addVendor(t.ctx, 'Lieferant', 'v'), creditDate: '2026-07-10', amountMinor: 10810, expenseAccountId, taxCode: 'VST-M', idempotencyKey: 'c' }));
});

test('a mixed bill and a corrected bill lend a credit every code they still carry', () => {
  const t = S.setup();
  const vendor = S.addVendor(t.ctx, 'Beispiel Lieferant AG', 'v1');
  for (const code of ['VST-A', 'VST-B', 'VST-C']) good(upsertTaxCode(t.ctx, { code, kind: 'input', rateBp: 260, formLine: '400' }));
  const mixed = good(recordExpense(t.ctx, { vendorId: vendor, billDate: S.BILL_DATE, dueDate: S.DUE_DATE, vendorReference: 'M-1', idempotencyKey: 'm1', amountIsGross: true, lines: [
    { description: 'Papier', amountMinor: 10260, taxCode: 'VST-A', accountId: t.acc('6500') },
    { description: 'Porto', amountMinor: 10260, taxCode: 'VST-B', accountId: t.acc('6500') },
  ] })).vendorBillId;
  const corrected = good(recordExpense(t.ctx, S.billInput(t, vendor, { vendorReference: 'M-2', idempotencyKey: 'm2', taxCode: 'VST-A' }))).vendorBillId;
  good(correctVendorBillVat(t.ctx, { vendorBillId: corrected, taxCode: 'VST-B', date: '2026-07-10', idempotencyKey: 'mc' }));
  for (const code of ['VST-A', 'VST-B', 'VST-C']) starts(t.ctx.store, t.ctx.workspaceId, code, '2026-12-01');
  for (const bill of [mixed, corrected]) {
    const credit = (taxCode) => createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 1026, correctsBillId: bill, expenseAccountId: t.acc('6500'), taxCode, idempotencyKey: `${bill}-${taxCode}` });
    // The corrected bill carries nothing on its first code any more (D341), so a credit cannot take anything back there.
    if (bill === corrected) assert.equal(credit('VST-A').error, 'over_credit');
    for (const own of bill === corrected ? ['VST-B'] : ['VST-A', 'VST-B']) good(postVendorCredit(t.ctx, { vendorCreditId: good(credit(own)).vendorCreditId, idempotencyKey: `${bill}-${own}-p` }));
    assert.equal(credit('VST-C').error, EARLY);
  }
});
