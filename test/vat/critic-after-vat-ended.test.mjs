// @ts-nocheck
/**
 * Critic, twenty-first look (US-A05.12): what the end of the VAT duty does to what was booked before anyone recorded it. Until the
 * end is recorded the book is effektiv, so its rows are the rows an earlier version left behind. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { bookBankLine, listBankInbox } from '../../dist/core/banking/index.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { bookSettlementPayout, importSettlement, resolveSettlementEvent, setSettlementTemplate } from '../../dist/core/settlement/index.js';
import { planOpenEvents } from '../../dist/core/settlement/payoutBreakdown.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world, importLines, balanceOf } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, templateKinds, SYSTEM, PROCESSOR } from '../settlement/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
/** When a company was outside the duty: it left, or it joined a year before everything here. */
const LEFT = [[NONE, '2026-01-01']];
const JOINED_LONG_AGO = [[NONE, '2024-01-01'], [EFF, '2025-01-01']];
let n = 0;
const key = () => `cave-${(n += 1)}`;

function book(day = '2027-02-15') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = {};
  b.at = (d) => { b.day = d; deps.clock = fixedClock(`${d}T09:00:00.000Z`); };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => {
    const r = b.run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  b.must('vat_configure', EFF);
  b.must('vat_seed_defaults');
  b.acc = (number) => b.must('list_accounts').accounts.find((a) => a.number === number).id;
  b.customer = b.must('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof' }).contact.id;
  b.vendor = b.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  b.end = () => b.must('vat_configure', { ...NONE, methodChange: { validFrom: '2027-01-01' } });
  b.at(day);
  b.moved = (number) => deps.store.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted'").get(b.workspaceId, number).v;
  b.rows = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(b.workspaceId).n;
  b.bill = (more = {}) => b.must('record_expense', { vendorId: b.vendor, billDate: b.day, dueDate: b.day, amountMinor: 10810, amountIsGross: true, expenseAccountId: b.acc('4400'), description: 'Material', taxCode: 'VST-M', ...more }).vendorBillId;
  b.invoice = (line = {}) => {
    const d = b.must('create_document', { type: 'invoice', contactId: b.customer, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81', ...line }] });
    const id = d.document?.id ?? d.documentId;
    b.must('issue_invoice', { invoiceId: id });
    return id;
  };
  b.pay = (direction, amountMinor, allocation) => b.run('record_payment', {
    direction, date: b.day, bankAccountId: b.acc('1020'), intent: 'post_payment', amountMinor, allocations: [allocation],
    ...(direction === 'incoming' ? { counterpartyKind: 'customer', counterpartyId: b.customer } : { counterpartyKind: 'supplier', counterpartyId: b.vendor }),
  });
  return b;
}
const taxed = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return Object.fromEntries(r.lines.filter((l) => l.taxMinor).map((l) => [l.code, l.taxMinor]));
};

// --- the findings, repaired ----------------------------------------------------------------------------------------

test('U1: a return of before the end shows the input tax its entries booked, also for a supply of after it', () => {
  const b = book('2026-12-10');
  b.invoice();
  b.bill({ supplyDate: '2027-01-20' });
  b.at('2027-01-05');
  const quarter = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
  const before = taxed(b.run('vat_return', quarter));
  b.must('vat_mark_filed', { period: '2026-Q4', ...quarter });
  b.at('2027-02-10');
  b.end();
  assert.equal(b.moved('1170'), 810);
  assert.deepEqual(taxed(b.run('vat_return', quarter)), before);
});

test('U2: the code of a bill that deducted after the end can be corrected to none', () => {
  const b = book();
  const vendorBillId = b.bill();
  b.end();
  const r = b.run('correct_vendor_bill_vat', { vendorBillId, taxCode: 'none', reason: 'nicht mehr MWST-pflichtig' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([b.moved('1170'), b.moved('4400'), b.moved('2000')], [0, 10810, -10810]);
});

test('U2: a credit from the supplier takes back the input tax its bill deducted', () => {
  const b = book();
  const correctsBillId = b.bill();
  b.end();
  const c = b.must('create_vendor_credit', { correctsBillId, creditDate: b.day, amountMinor: 10810 });
  b.must('post_vendor_credit', { vendorCreditId: c.vendorCreditId });
  assert.deepEqual([b.moved('1170'), b.moved('4400'), b.moved('2000')], [0, 0, 0]);
});

test('U2: a Skonto takes back its share of the input tax its bill deducted', () => {
  const b = book();
  const vendorBillId = b.bill();
  b.end();
  const r = b.pay('outgoing', 10702, { vendorBillId, amountMinor: 10702, skontoMinor: 100, skontoReason: 'gewährt' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([b.moved('1170'), b.moved('2000')], [802, 0]);
});

test('U3: money that comes in on a written-off invoice with VAT is booked with the VAT the write-off took back', () => {
  const b = book();
  const documentId = b.invoice();
  b.end();
  assert.equal(b.pay('incoming', 5405, { documentId, amountMinor: 5405, writeOffMinor: 5405, writeOffReason: 'Konkurs' }).ok, true);
  assert.equal(b.moved('2200'), -405);
  b.at('2027-03-01');
  const r = b.pay('incoming', 2000, { documentId, amountMinor: 0, recoveryMinor: 2000 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(b.moved('2200'), -555);
});

function settlement(kinds = () => ({})) {
  const t = settlementWorld();
  assert.equal(configureVat(t.ctx, { ...NONE, methodChange: { validFrom: '2026-01-01' }, idempotencyKey: key() }).ok, true);
  assert.equal(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds({ acc: t.acc }), ...kinds(t) }, idempotencyKey: key() }).ok, true);
  t.feed = (...events) => importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events }, idempotencyKey: key() });
  return t;
}
const event = (id, kind, day, amount, net, vat) => ({ id, kind, day, date: `${day}T09:00:00.000Z`, currency: 'CHF', amount, net, vat: { code: 'P', rate: 8.1, amount: vat } });

test('U4: a fee with VAT in a settlement file after the end is cost with its VAT', () => {
  const t = settlement();
  t.feed(event('f1', 'service_fee', '2026-07-12', '-2.16', '-2.00', '-0.16'));
  assert.deepEqual(['6940', '1170', '1095'].map((a) => balanceOf(t.store, t.workspaceId, a)), [216, 0, -216]);
});

test('U5: a cash count with its surplus taken as a sale is recorded after the end, without VAT', () => {
  const b = book();
  b.must('settings_set', { key: 'cash.difference_vat', value: 'surplus_as_turnover' });
  b.end();
  const r = b.run('record_cash_count', { countedMinor: 5000, reason: 'Verkauf nicht erfasst' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(b.moved('2200'), 0);
});

// --- what holds -------------------------------------------------------------------------------------------

test('a Skonto and a write-off on an invoice that showed VAT take their share back after the end', () => {
  for (const [paid, more, left] of [[10702, { skontoMinor: 100 }, -802], [5405, { writeOffMinor: 5405, writeOffReason: 'Konkurs' }, -405]]) {
    const b = book();
    const documentId = b.invoice();
    b.end();
    const r = b.pay('incoming', paid, { documentId, amountMinor: paid, ...more });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(b.moved('2200'), left);
  }
});

test('the reversal of a sale with VAT, and the reversal of that reversal, are mirrored after the end', () => {
  const b = book();
  const { entryId } = b.must('post_entry', { date: b.day, source: 'manual', description: 'Verkauf', lines: [{ account: b.acc('1020'), debit: 10810 }, { account: b.acc('3200'), credit: 10000, taxCode: 'UST81' }, { account: b.acc('2200'), credit: 810 }] });
  b.end();
  const back = b.must('reverse_entry', { entryId });
  assert.equal(b.moved('2200'), 0);
  b.must('reverse_entry', { entryId: back.reversalId });
  assert.equal(b.moved('2200'), -810);
});

test('a refused invoice uses no number and its key is free: the same key issues it once the code is none', () => {
  const b = book();
  b.end();
  const d = b.must('create_document', { type: 'invoice', contactId: b.customer, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] });
  const invoiceId = d.document?.id ?? d.documentId;
  const idempotencyKey = key();
  assert.equal(b.run('issue_invoice', { invoiceId, idempotencyKey }).error, 'vat_outside_duty');
  assert.equal(b.rows('journal_entry'), 0);
  const upd = b.run('update_document', { documentId: invoiceId, patch: { lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] } });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  const r = b.must('issue_invoice', { invoiceId, idempotencyKey });
  assert.match(r.document.number, /0001$/);
});

test('partial credits whose last one claws back a Rappen of VAT pass after the end', () => {
  const b = book();
  const fromInvoiceId = b.invoice({ quantityMilli: 4000, unitPriceMinor: 7 });
  b.end();
  const shown = 0 - b.moved('2200');
  const left = [];
  for (let i = 0; i < 4; i += 1) {
    const c = b.must('create_credit_note', { fromInvoiceId, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], reason: 'Teil' });
    b.must('issue_credit_note', { creditNoteId: c.creditNoteId ?? c.document.id });
    left.push(0 - b.moved('2200'));
  }
  assert.deepEqual([shown, ...left], [2, 1, 0, -1, 0]);
});

test('a settlement file over the end books the sale of before it and refuses only the one of after it', () => {
  const t = settlement();
  const r = t.feed(event('s0', 'sale', '2025-12-28', '108.10', '100.00', '8.10'), event('s1', 'sale', '2026-07-10', '108.10', '100.00', '8.10'));
  assert.deepEqual(r.events.map((e) => [e.id ?? e.eventId, e.outcome, e.reason ?? e.code ?? null]), [['s0', 'booked', null], ['s1', 'refused', 'vat_outside_duty']]);
  assert.equal(balanceOf(t.store, t.workspaceId, '2200'), -810);
});

test('a bank line booked with a sales code after the end is refused and stays open, a purchase with an input code too, and without a code both are booked', () => {
  const t = world();
  assert.equal(configureVat(t.ctx, { ...NONE, methodChange: { validFrom: '2026-01-01' }, idempotencyKey: key() }).ok, true);
  const lines = importLines(t, { statementId: 'cave', entries: [{ ref: 'IN', amountMinor: 10810, cd: 'CRDT', name: 'Muster AG' }, { ref: 'OUT', amountMinor: 10810, cd: 'DBIT', name: 'Holz Muster AG' }] }).lines;
  const to = (bankTxnId, number, taxCode) => bookBankLine(t.ctx, { bankTxnId, target: { kind: 'accounts', legs: [{ accountId: t.acc(number), amountMinor: 10810, taxCode }] }, idempotencyKey: key() });
  assert.equal(to(lines.IN, '3400', 'UST81').error, 'vat_outside_duty');
  assert.equal(to(lines.IN, '3400', 'none').ok, true);
  assert.equal(to(lines.OUT, '4400', 'VST-M').error, 'vat_outside_duty');
  assert.equal(to(lines.OUT, '4400', 'none').ok, true);
  assert.deepEqual(['1170', '2200', '4400', '3400'].map((a) => balanceOf(t.store, t.workspaceId, a)), [0, 0, 10810, -10810]);
});

// --- twenty-second look: V1 to V3 repaired, V4 and V5 open ----------------------------------------------------------------------------

const typed = (b, source, side) => b.run('post_entry', { date: b.day, source, description: 'Kartenzahlung', lines: side === 'sale'
  ? [{ account: b.acc('1020'), debit: 10810 }, { account: b.acc('3200'), credit: 10000, taxCode: 'UST81' }, { account: b.acc('2200'), credit: 810 }]
  : [{ account: b.acc('4400'), debit: 10000, taxCode: 'VST-M' }, { account: b.acc('1170'), debit: 810 }, { account: b.acc('1020'), credit: 10810 }] });

test('V1: a typed entry is refused after the end whatever source the caller names', () => {
  for (const source of ['manual', 'invoice', 'import', 'agent', 'payment']) {
    for (const side of ['sale', 'purchase']) {
      const b = book();
      b.end();
      assert.deepEqual([source, side, typed(b, source, side).error, b.moved('2200'), b.moved('1170')], [source, side, 'vat_outside_duty', 0, 0]);
    }
  }
});

test('V2: a prepayment that owed its VAT before the end was recorded is used up in two steps', () => {
  const b = book();
  b.must('settings_set', { key: 'bank.anzahlung_vat', value: true, reason: 'Art. 40 MWSTG' });
  const { paymentId } = b.must('record_payment', { direction: 'incoming', date: b.day, bankAccountId: b.acc('1020'), intent: 'post_payment', amountMinor: 108100, allocations: [], counterpartyKind: 'customer', counterpartyId: b.customer, onAccountKind: 'anzahlung' });
  assert.equal(b.moved('2200'), -8100);
  b.end();
  b.at('2027-03-01');
  for (const amountMinor of [30000, 78100]) {
    const documentId = b.invoice({ unitPriceMinor: amountMinor, taxCode: 'none' });
    const r = b.run('allocate_payment', { paymentId, intent: 'allocate_payment', allocations: [{ documentId, amountMinor }] });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  assert.deepEqual([b.moved('2200'), b.moved('1300')], [0, 0]);
});

test('V3: money back on a purchase goes by that purchase: deducted, its input tax comes back; cost, all of it; unknown, a person books it', () => {
  const T = { refs: { transferId: 'tr_1' } };
  const bought = (day) => ({ ...event('p1', 'third_party_payout', day, '-108.10', '-100.00', '-8.10'), ...T });
  const back = { ...event('r1', 'third_party_payout_reversal', '2026-01-09', '54.05', '50.00', '4.05'), ...T };
  for (const [events, books] of [
    [[bought('2025-12-28'), back], [5000, 405, -5405]],
    [[bought('2026-01-05'), back], [5405, 0, -5405]],
    [[bought('2025-12-28'), { ...back, refs: {} }], [10000, 810, -10810]],
  ]) {
    const t = settlement();
    const last = t.feed(...events).events.at(-1);
    assert.deepEqual([last.outcome, last.code ?? null], books[0] === 10000 ? ['refused', 'vat_purchase_unknown'] : ['booked', null], JSON.stringify(last));
    assert.deepEqual(['4400', '1170', '1095'].map((a) => balanceOf(t.store, t.workspaceId, a)), books);
  }
});

test('a fee with VAT whose kind lost its tax code is cost after the end', () => {
  const t = settlement((w) => ({ service_fee: { action: 'book', accountId: w.acc('6940'), taxCode: null } }));
  t.feed(event('f2', 'service_fee', '2026-07-12', '-2.16', '-2.00', '-0.16'));
  assert.deepEqual(['6940', '1170', '1095'].map((a) => balanceOf(t.store, t.workspaceId, a)), [216, 0, -216]);
});

test('V4: a supplier credit without a bill takes no input tax back after the end', { todo: 'V4: nothing was deducted, yet 1170 goes to -8.10' }, () => {
  const b = book();
  b.end();
  const c = b.must('create_vendor_credit', { vendorId: b.vendor, expenseAccountId: b.acc('4400'), creditDate: b.day, amountMinor: 10810, taxCode: 'VST-M' });
  b.run('post_vendor_credit', { vendorCreditId: c.vendorCreditId });
  assert.equal(b.moved('1170'), 0);
});

test('V5: the dry run says that a waiting draft with VAT for a day outside the duty cannot be issued', { todo: 'V5: it says due' }, () => {
  const b = book('2027-01-05');
  b.must('create_recurring_schedule', { contactId: b.customer, interval: 'monthly', anchorDate: '2027-01-01', autoIssue: true, lines: [{ description: 'Wartung', unitPriceMinor: 10000, taxCode: 'UST81' }] });
  b.must('close_month', { period: '2027-01' });
  assert.equal(b.must('run_due_recurring').results[0].outcome, 'skipped_locked');
  b.end();
  b.must('reopen_month', { period: '2027-01' });
  const says = (input) => b.must('run_due_recurring', input).results.map((r) => [r.outcome, r.error ?? null]);
  assert.deepEqual(says({ dryRun: true }), says());
});

// --- twenty-second look: what holds -------------------------------------------------------------------------------

test('a bill that deducted after the end can be moved to another account, corrected to none, then credited or voided; back to a code is refused', () => {
  for (const undo of ['credit', 'void']) {
    const b = book();
    const vendorBillId = b.bill();
    b.end();
    // V12: no code deducts after the end, so the VAT step is refused, named before and after, and the move stands alone.
    assert.equal(b.must('vendor_bill_reclass_vat', { vendorBillId, expenseAccountId: b.acc('6500') }).vatCode.refusal.error, 'vat_outside_duty');
    const { vatCode } = b.must('reclassify_vendor_bill', { vendorBillId, expenseAccountId: b.acc('6500') });
    assert.deepEqual([vatCode.followed, vatCode.refusal.error], [false, 'vat_outside_duty']);
    assert.deepEqual([b.moved('1170'), b.moved('6500'), b.moved('4400')], [810, 10000, 0]);
    b.must('correct_vendor_bill_vat', { vendorBillId, taxCode: 'none', reason: 'nicht mehr MWST-pflichtig' });
    assert.deepEqual([b.moved('1170'), b.moved('6500')], [0, 10810]);
    for (const taxCode of ['VST-M', 'VST-I']) assert.equal(b.run('correct_vendor_bill_vat', { vendorBillId, taxCode, reason: 'zurück' }).error, 'vat_outside_duty');
    if (undo === 'void') b.must('void_vendor_bill', { vendorBillId, reason: 'falsch' });
    else b.must('post_vendor_credit', { vendorCreditId: b.must('create_vendor_credit', { correctsBillId: vendorBillId, creditDate: b.day, amountMinor: 10810 }).vendorCreditId });
    assert.deepEqual(['1170', '6500', '4400', '2000'].map(b.moved), [0, 0, 0, 0]);
  }
});

test('a write-off and its recovery on an invoice without VAT after the end move no VAT', () => {
  const b = book();
  b.end();
  const documentId = b.invoice({ taxCode: 'none' });
  for (const more of [{ writeOffMinor: 5000, writeOffReason: 'Konkurs', amountMinor: 5000 }, { recoveryMinor: 2000, amountMinor: 0 }]) {
    const r = b.pay('incoming', more.amountMinor || 2000, { documentId, ...more });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  assert.equal(b.moved('2200'), 0);
});

// --- twenty-third look ---------------------------------------------------------------------------------------------

const TR = { refs: { transferId: 'tr_1' } };
const paidOut = (day) => ({ ...event('p1', 'third_party_payout', day, '-108.10', '-100.00', '-8.10'), ...TR });
const cameBack = { ...event('r1', 'third_party_payout_reversal', '2026-01-09', '108.10', '100.00', '8.10'), ...TR };
const threeOf = (t) => ['4400', '1170', '1095'].map((a) => balanceOf(t.store, t.workspaceId, a));

test('W1: money back on a purchase that was booked with its payout, as TILL does by default, goes by that purchase', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    for (const day of ['2025-12-28', '2026-01-05']) {
      const t = settlement();
      assert.equal(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: mode, reason: 'Test', idempotencyKey: key() }).ok, true);
      const src = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase() };
      const bookThrough = (throughDay) => {
        const plan = planOpenEvents(t.ctx, { ...src, throughDay });
        assert.equal(plan.ok, true, `${mode} ${day} ${throughDay}: ${JSON.stringify(plan)}`);
        assert.equal(bookSettlementPayout(t.ctx, { ...src, throughDay, planSha256: plan.planSha256, idempotencyKey: key() }).ok, true);
      };
      t.feed(paidOut(day));
      bookThrough(day);
      assert.deepEqual(threeOf(t), day < '2026' ? [10000, 810, -10810] : [10810, 0, -10810]);
      t.feed(cameBack);
      bookThrough('2026-01-10');
      assert.deepEqual(threeOf(t), [0, 0, 0]);
    }
  }
});

test('W2: money back after a company joined takes no input tax back for a purchase of before it, which was cost', () => {
  const t = settlementWorld();
  for (const [vat, validFrom] of [[NONE, '2025-01-01'], [EFF, '2026-01-01']]) assert.equal(configureVat(t.ctx, { ...vat, methodChange: { validFrom }, idempotencyKey: key() }).ok, true);
  assert.equal(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: templateKinds({ acc: t.acc }), idempotencyKey: key() }).ok, true);
  const feed = (e) => importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events: [e] }, idempotencyKey: key() });
  assert.equal(feed(paidOut('2025-12-28')).events[0].outcome, 'booked');
  assert.deepEqual(threeOf(t), [10810, 0, -10810]);
  assert.equal(feed(cameBack).events[0].outcome, 'booked');
  assert.deepEqual(threeOf(t), [0, 0, 0]);
});

test('W3: the import says in words why money back on an unknown purchase is refused', () => {
  const last = settlement().feed(cameBack).events[0];
  assert.equal(last.code, 'vat_purchase_unknown');
  assert.notEqual(last.sentence, last.code);
});

test('money back in two parts takes the input tax back in full, and another processor\'s purchase with the same key does not count', () => {
  const half = (id, day) => ({ ...event(id, 'third_party_payout_reversal', day, '54.05', '50.00', '4.05'), ...TR });
  const t = settlement();
  t.feed(paidOut('2025-12-28'), half('r1', '2026-01-09'), half('r2', '2026-02-09'));
  assert.deepEqual(threeOf(t), [0, 0, 0]);
  const u = settlement();
  u.feed(paidOut('2025-12-28'));
  assert.equal(setSettlementTemplate(u.ctx, { system: SYSTEM, processor: 'Anders', clearingAccountId: u.acc('1095'), kinds: templateKinds({ acc: u.acc }), idempotencyKey: key() }).ok, true);
  const r = importSettlement(u.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: 'Anders' }, currency: 'CHF', events: [cameBack] }, idempotencyKey: key() });
  assert.equal(r.events[0].code, 'vat_purchase_unknown');
  assert.deepEqual(threeOf(u), [10000, 810, -10810]);
});

// --- docs/planning/vat-outside-duty-design.md: the cases ------------------------------------------------------------

test('money back waits in the same payout as its purchase, or comes before it in the file: the rule of the purchase\'s day', () => {
  for (const day of ['2025-12-28', '2026-01-05']) {
    const t = settlement();
    t.feed(cameBack, paidOut(day));
    assert.deepEqual(threeOf(t), [0, 0, 0]);
    const u = settlement();
    assert.equal(settingsSet(u.ctx, { key: 'settlement.book_with_bank_line', value: 'breakdown', reason: 'Test', idempotencyKey: key() }).ok, true);
    u.feed(paidOut(day), cameBack);
    const src = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase(), throughDay: '2026-01-10' };
    const plan = planOpenEvents(u.ctx, src);
    assert.equal(bookSettlementPayout(u.ctx, { ...src, planSha256: plan.planSha256, idempotencyKey: key() }).ok, true);
    assert.deepEqual(threeOf(u), [0, 0, 0]);
  }
});

test('W4: two purchases on one card payment, one deducted and one cost: the transfer names the one that comes back', () => {
  const of = (id, day, transferId) => ({ ...event(id, 'third_party_payout', day, '-108.10', '-100.00', '-8.10'), refs: { chargeId: 'ch_1', transferId } });
  for (const [transferId, books] of [['tr_a', [10810, 0, -10810]], ['tr_b', [10000, 810, -10810]]]) {
    const t = settlement();
    t.feed(of('a', '2025-12-28', 'tr_a'), of('b', '2026-01-05', 'tr_b'), { ...cameBack, refs: { chargeId: 'ch_1', transferId } });
    assert.deepEqual(threeOf(t), books);
  }
});

test('a purchase booked with VAT before anyone recorded the end gives its input tax back', () => {
  const t = settlementWorld();
  assert.equal(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: templateKinds({ acc: t.acc }), idempotencyKey: key() }).ok, true);
  const feed = (e) => importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events: [e] }, idempotencyKey: key() });
  feed(paidOut('2026-01-05'));
  assert.deepEqual(threeOf(t), [10000, 810, -10810]);
  assert.equal(configureVat(t.ctx, { ...NONE, methodChange: { validFrom: '2026-01-01' }, idempotencyKey: key() }).ok, true);
  feed(cameBack);
  assert.deepEqual(threeOf(t), [0, 0, 0]);
});

test('money back on a purchase nobody knows, after a company joined, goes by its code', () => {
  const t = settlementWorld();
  for (const [vat, validFrom] of [[NONE, '2025-01-01'], [EFF, '2026-01-01']]) assert.equal(configureVat(t.ctx, { ...vat, methodChange: { validFrom }, idempotencyKey: key() }).ok, true);
  assert.equal(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: templateKinds({ acc: t.acc }), idempotencyKey: key() }).ok, true);
  const r = importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events: [cameBack] }, idempotencyKey: key() });
  assert.equal(r.events[0].outcome, 'booked');
  assert.deepEqual(threeOf(t), [-10000, -810, 10810]);
});

// --- twenty-fourth look ---------------------------------------------------------------------------------------------

/** A source with its own changes of method, whose payouts book by `mode`; `through` books its open events. */
function source(mode, eras, kinds = () => ({})) {
  const t = settlementWorld({ payoutBooking: mode });
  t.change = (vat, validFrom) => assert.equal(configureVat(t.ctx, { ...vat, methodChange: { validFrom }, idempotencyKey: key() }).ok, true);
  for (const [vat, validFrom] of eras) t.change(vat, validFrom);
  t.template = (more = {}) => assert.equal(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds({ acc: t.acc }), ...more }, idempotencyKey: key() }).ok, true);
  t.template(kinds(t));
  t.feed = (...events) => importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events }, idempotencyKey: key() });
  t.through = (throughDay) => {
    if (mode === 'transfer_only') return null;
    const at = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase(), throughDay };
    const plan = planOpenEvents(t.ctx, at);
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(planOpenEvents(t.ctx, at).planSha256, plan.planSha256);
    const r = bookSettlementPayout(t.ctx, { ...at, planSha256: plan.planSha256, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  return t;
}
const twice = (e) => ({ ...e, amount: (2 * Number(e.amount)).toFixed(2), net: (2 * Number(e.net)).toFixed(2), vat: { ...e.vat, amount: (2 * Number(e.vat.amount)).toFixed(2) } });

for (const [name, mode, eras] of [['breakdown', 'breakdown', LEFT], ['members_via_clearing', 'members_via_clearing', LEFT], ['transfer_only', 'transfer_only', LEFT], ['a company that joined a year before both', 'breakdown', JOINED_LONG_AGO]]) {
  test(`X1: money back on a purchase the source restated before it was booked takes the booked input tax back (${name})`, () => {
    const t = source(mode, eras, () => ({ third_party_payout: { action: 'skip' } }));
    t.feed(paidOut('2025-12-28'));
    t.template();
    t.feed(twice(paidOut('2025-12-28')));
    t.through('2025-12-30');
    assert.deepEqual(threeOf(t), [20000, 1620, -21620]);
    t.feed(twice(cameBack));
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  });
}

test('X1: a purchase whose day the source moved over the change goes by the day it is booked on', () => {
  const t = source('breakdown', LEFT);
  for (const e of [paidOut('2025-12-31'), paidOut('2026-01-01'), cameBack]) t.feed(e);
  t.through('2026-01-10');
  assert.deepEqual(threeOf(t), [0, 0, 0]);
});

for (const together of [true, false]) {
  test(`X2: a payout booked with VAT, reversed and booked again after the end is recorded leaves nothing (refund ${together ? 'in the first booking too' : 'only in the second'})`, () => {
    const t = source('breakdown', []);
    t.feed(paidOut('2026-01-05'), ...(together ? [cameBack] : []));
    for (const entryId of t.through('2026-01-10').entryIds) assert.equal(reverseEntry(t.ctx, { entryId, reason: 'neu buchen', date: '2026-01-10', idempotencyKey: key() }).ok, true);
    t.change(NONE, '2026-01-01');
    if (!together) t.feed(cameBack);
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  });
}

test('X3: a refund whose own kind has no code does not make a cost of a purchase that deducts', () => {
  const t = source('breakdown', LEFT, (w) => ({ third_party_payout_reversal: { action: 'book', accountId: w.acc('4400'), taxCode: null } }));
  t.feed(paidOut('2025-12-20'), { ...cameBack, day: '2025-12-28', date: '2025-12-28T09:00:00.000Z' });
  t.through('2025-12-30');
  assert.equal(balanceOf(t.store, t.workspaceId, '4400') < 0, false);
});

test('a purchase restated after it was booked still gives back what its entry holds', () => {
  for (const mode of ['transfer_only', 'breakdown']) {
    const t = source(mode, LEFT);
    t.feed(paidOut('2025-12-28'));
    t.through('2025-12-30');
    t.feed(twice(paidOut('2025-12-28')));
    t.feed(cameBack);
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  }
});

test('two purchases of equal VAT, one on each side of the change and booked in one step: each refund goes by its own', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    const t = source(mode, LEFT);
    const as = (e, id, transferId) => ({ ...e, id, refs: { transferId } });
    t.feed(as(paidOut('2025-12-28'), 'p1', 'tr_a'), as(paidOut('2026-01-02'), 'p2', 'tr_b'));
    t.through('2026-01-05');
    assert.deepEqual(threeOf(t), [20810, 810, -21620]);
    t.feed(as(cameBack, 'r2', 'tr_b'));
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [10000, 810, -10810]);
    t.feed(as(cameBack, 'r1', 'tr_a'));
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  }
});

test('a fee and its refund are of one kind: each refund goes by the fee on its card payment, in every booking mode', () => {
  for (const mode of ['transfer_only', 'breakdown', 'members_via_clearing']) {
    const t = source(mode, LEFT);
    const fee = (id, day, sign, chargeId) => ({ ...event(id, 'processing_fee', day, `${sign}10.81`, `${sign}10.00`, `${sign}0.81`), refs: { chargeId } });
    t.feed(fee('f1', '2025-12-28', '-', 'ch_1'), fee('f2', '2026-01-05', '-', 'ch_2'), fee('b1', '2026-01-08', '', 'ch_1'), fee('b2', '2026-01-08', '', 'ch_2'));
    t.through('2026-01-10');
    assert.deepEqual(['6940', '1170', '1095'].map((a) => balanceOf(t.store, t.workspaceId, a)), [0, 0, 0]);
  }
});

// --- twenty-fifth look ----------------------------------------------------------------------------------------------

const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620, activity: 'Beratung' }] };
const EVERY_MODE = ['transfer_only', 'breakdown', 'members_via_clearing'];

/** A person books the purchase `p1` as cost, 108.10, and says so with a link to the entry. */
function byHand(t, day) {
  const made = postEntry(t.ctx, { date: day, source: 'manual', description: 'Einkauf von Hand', idempotencyKey: key(), lines: [{ account: t.acc('4400'), debit: 10810 }, { account: t.acc('1095'), credit: 10810 }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  const linked = resolveSettlementEvent(t.ctx, { system: SYSTEM, processor: PROCESSOR, eventId: 'p1', resolution: 'handled_outside', entryId: made.entryId, idempotencyKey: key() });
  assert.equal(linked.ok, true, JSON.stringify(linked));
}

for (const [name, late] of [['left', [[NONE, '2026-01-01']]], ['joined', [[NONE, '2025-01-01'], [EFF, '2026-01-01']]]]) {
  test(`Y1: an imported purchase a person reversed, booked again as cost and linked gives back cost (a company that ${name})`, () => {
    const t = source('transfer_only', []);
    const day = name === 'left' ? '2026-01-05' : '2025-12-28';
    const { entryId } = t.feed(paidOut(day)).events[0];
    assert.equal(reverseEntry(t.ctx, { entryId, reason: 'ohne Vorsteuer', date: '2026-01-06', idempotencyKey: key() }).ok, true);
    for (const [vat, validFrom] of late) t.change(vat, validFrom);
    byHand(t, day);
    assert.deepEqual(threeOf(t), [10810, 0, -10810]);
    t.feed(cameBack);
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  });
}

test('Y2: money back on a purchase whose kind the template skips is not taken for cost inside the duty', () => {
  const t = source('breakdown', JOINED_LONG_AGO, () => ({ third_party_payout: { action: 'skip' } }));
  t.feed(paidOut('2025-12-28'), cameBack);
  t.through('2026-01-10');
  assert.deepEqual(threeOf(t), [-10000, -810, 10810]);
});

test('an imported purchase whose reversal was reversed stands: its input tax comes back', () => {
  const t = source('transfer_only', LEFT);
  const { entryId } = t.feed(paidOut('2025-12-28')).events[0];
  const back = reverseEntry(t.ctx, { entryId, reason: 'falsch', date: '2025-12-30', idempotencyKey: key() });
  assert.equal(reverseEntry(t.ctx, { entryId: back.reversalId, reason: 'doch richtig', date: '2025-12-31', idempotencyKey: key() }).ok, true);
  t.feed(cameBack);
  assert.deepEqual(threeOf(t), [0, 0, 0]);
});

test('Saldo: a purchase of a time without VAT, and one a person booked in the Saldo time, give back cost, in every booking mode', () => {
  for (const mode of EVERY_MODE) {
    for (const [eras, day] of [[[[SALDO, '2025-01-01'], [NONE, '2026-01-01']], '2026-01-05'], [[[NONE, '2024-01-01'], [SALDO, '2026-01-01']], '2025-12-28']]) {
      const t = source(mode, eras);
      t.feed(paidOut(day));
      t.through('2026-01-06');
      assert.deepEqual(threeOf(t), [10810, 0, -10810]);
      t.feed(cameBack);
      t.through('2026-01-10');
      assert.deepEqual(threeOf(t), [0, 0, 0]);
    }
    const t = source(mode, [[SALDO, '2025-01-01'], [NONE, '2026-01-01']]);
    assert.deepEqual(t.feed(paidOut('2025-12-28')).events.map((e) => e.code), ['vat_not_bookable']);
    byHand(t, '2025-12-28');
    t.feed(cameBack);
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  }
});

test('Saldo: an invoice and a bill on both sides of the change, and the credit of each', () => {
  for (const leaves of [true, false]) {
    const b = book('2026-12-05');
    b.must('vat_configure', { ...(leaves ? SALDO : NONE), methodChange: { validFrom: '2026-01-01' } });
    const [before, after] = leaves ? ['UST81', 'none'] : ['none', 'UST81'];
    const refused = () => {
      const d = b.must('create_document', { type: 'invoice', contactId: b.customer, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] });
      assert.equal(b.run('issue_invoice', { invoiceId: d.document?.id ?? d.documentId }).error, 'vat_outside_duty');
      assert.equal(b.run('record_expense', { vendorId: b.vendor, billDate: b.day, dueDate: b.day, amountMinor: 10810, amountIsGross: true, expenseAccountId: b.acc('4400'), description: 'Material', taxCode: 'VST-M' }).error, 'vat_outside_duty');
    };
    if (!leaves) refused();
    const fromInvoiceId = b.invoice({ taxCode: before });
    const correctsBillId = b.bill({ taxCode: leaves ? 'VST-M' : 'none' });
    b.at('2027-02-15');
    b.must('vat_configure', { ...(leaves ? NONE : SALDO), methodChange: { validFrom: '2027-01-01' } });
    if (leaves) refused();
    b.invoice({ taxCode: after });
    b.bill({ taxCode: leaves ? 'none' : 'VST-M' });
    assert.deepEqual(['2200', '1170', '4400'].map(b.moved), [-810, 0, 21620]);
    const c = b.must('create_credit_note', { fromInvoiceId, mode: 'full', reason: 'storniert' });
    b.must('issue_credit_note', { creditNoteId: c.creditNoteId ?? c.document.id });
    b.must('post_vendor_credit', { vendorCreditId: b.must('create_vendor_credit', { correctsBillId, creditDate: b.day, amountMinor: 10810 }).vendorCreditId });
    assert.deepEqual(['2200', '1170', '4400'].map(b.moved), [leaves ? 0 : -810, 0, 10810]);
  }
});

test('a payout entry that holds a purchase, a part of it back and a purchase without VAT: what comes back later goes by each', () => {
  for (const mode of EVERY_MODE) {
    const t = source(mode, LEFT);
    const half = (id, day) => ({ ...event(id, 'third_party_payout_reversal', day, '54.05', '50.00', '4.05'), ...TR });
    const plain = (id, kind, day, sign) => ({ ...event(id, kind, day, `${sign}50.00`, `${sign}50.00`, '0'), vat: null, refs: { transferId: 'tr_n' } });
    t.feed(paidOut('2025-12-20'), half('h1', '2025-12-28'), plain('n1', 'third_party_payout', '2025-12-21', '-'));
    t.through('2025-12-30');
    assert.deepEqual(threeOf(t), [10000, 405, -10405]);
    t.feed(half('h2', '2026-01-09'), plain('n2', 'third_party_payout_reversal', '2026-01-08', ''));
    t.through('2026-01-10');
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  }
});

test('payouts booked with their bank lines on both sides of the change: the entry of the first line, bank and sale beside it, answers for the purchase', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    const t = source(mode, LEFT);
    // A42 section 19: a line is proposed with its payout only when its payer is known to be the provider's.
    const named = settingsSet(t.ctx, { key: 'settlement.payout_payers', value: 'Zahlfix po1; Zahlfix po2', reason: 'Test', idempotencyKey: key() });
    assert.equal(named.ok, true, JSON.stringify(named));
    const of = (e, payoutId) => ({ ...e, refs: { ...e.refs, payoutId } });
    const payout = (id, day, amount) => ({ ...event(id, 'bank_payout', day, amount, amount, '0'), vat: null, refs: { payoutId: id } });
    const bank = (id, month, date, amountMinor) => {
      const bankTxnId = importLines(t, { statementId: id, from: `${month}-01`, to: `${month}-31`, entries: [{ ref: id, amountMinor, cd: 'CRDT', name: `Zahlfix ${id}`, ustrd: `Auszahlung ${id}`, date }] }).lines[id];
      const { proposal } = listBankInbox(t.ctx, { status: 'all' }).lines.find((l) => l.bankTxnId === bankTxnId);
      const r = bookBankLine(t.ctx, { bankTxnId, target: proposal.target, idempotencyKey: key() });
      assert.equal(r.ok, true, JSON.stringify(r));
    };
    t.feed(of(event('s1', 'sale', '2025-12-20', '281.06', '260.00', '21.06'), 'po1'), of(paidOut('2025-12-21'), 'po1'), payout('po1', '2025-12-22', '-172.96'));
    bank('po1', '2025-12', '2025-12-23', 17296);
    assert.deepEqual(threeOf(t), [10000, 810, 0]);
    t.feed(of(cameBack, 'po2'), of({ ...event('f9', 'service_fee', '2026-01-09', '-2.45', '-2.45', '0'), vat: null }, 'po2'), payout('po2', '2026-01-10', '-105.65'));
    bank('po2', '2026-01', '2026-01-11', 10565);
    assert.deepEqual(threeOf(t), [0, 0, 0]);
  }
});

// --- twenty-sixth look: the join with develop ----------------------------------------------------------------------

/** Goods whose VAT the paper states 0.30 off the rate, a discount line and an investment: 1075.50, VAT 80.89 over 1170 and 1171. */
function severalCodes() {
  const b = book();
  b.must('settings_set', { key: 'bills.vat_change_max_rappen', value: 100, reason: 'Test' });
  const line = (amountMinor, taxCode, account, more = {}) => ({ text: 'Position', amountMinor, taxCode, accountId: b.acc(account), ...more });
  b.lines = (goods, investment) => [line(108100, goods, '4400', goods === 'none' ? {} : { taxAmountMinor: 8130 }), line(10810, goods, '4000', { kind: 'discount' }), line(10260, investment, '4000')];
  b.record = () => b.run('record_expense', { vendorId: b.vendor, billDate: b.day, dueDate: b.day, lines: b.lines('VST-M', 'VST-I') });
  b.input = () => [b.moved('1170'), b.moved('1171')];
  return b;
}

test('a bill of several codes with a stated VAT and a discount line that deducted before the end was recorded stays correctable', () => {
  const credit = (b, id, more) => b.must('post_vendor_credit', { vendorCreditId: b.must('create_vendor_credit', { correctsBillId: id, creditDate: b.day, ...more }).vendorCreditId });
  const ways = {
    credit: [(b, id) => credit(b, id, { amountMinor: 107550 }), [0, 0]],
    'credit of a half, with its own discount line': [(b, id) => credit(b, id, { lines: [
      { amountMinor: 54050, taxCode: 'VST-M', accountId: b.acc('4400') }, { kind: 'discount', amountMinor: 5405, taxCode: 'VST-M', accountId: b.acc('4000') },
    ] }), [3675, 769]],
    void: [(b, id) => b.must('void_vendor_bill', { vendorBillId: id, reason: 'falsch' }), [0, 0]],
    'taken back and opened again without a code': [(b, id) => {
      b.must('settings_set', { key: 'bills.correct_booked', value: 'today', reason: 'Test' });
      const { vendorBillId } = b.must('correct_vendor_bill', { vendorBillId: id, reason: 'falsch' });
      assert.equal(b.run('post_vendor_bill', { vendorBillId }).error, 'vat_outside_duty');
      b.must('update_vendor_bill_draft', { vendorBillId, lines: b.lines('none', 'none') });
      b.must('post_vendor_bill', { vendorBillId });
      assert.equal(b.moved('2000'), -107550);
    }, [0, 0]],
  };
  for (const [name, [act, left]] of Object.entries(ways)) {
    const b = severalCodes();
    const { vendorBillId } = b.record();
    assert.deepEqual(b.input(), [7320, 769]);
    b.end();
    act(b, vendorBillId);
    assert.deepEqual(b.input(), left, name);
  }
});

test('a bill that states its VAT is refused after the end like any other', () => {
  const b = severalCodes();
  b.end();
  assert.equal(b.record().error, 'vat_outside_duty');
  assert.deepEqual([b.input(), b.rows('journal_entry')], [[0, 0], 0]);
});

test('a bill of December taken back after the end is booked again with its VAT, moved to January it is refused', () => {
  for (const [move, says] of [[null, 810], ['2027-01-10', 'vat_outside_duty']]) {
    const b = book('2026-12-20');
    const id = b.bill();
    b.at('2027-02-15');
    b.end();
    b.must('settings_set', { key: 'bills.correct_booked', value: 'today', reason: 'Test' });
    const { vendorBillId } = b.must('correct_vendor_bill', { vendorBillId: id, reason: 'falsch' });
    if (move !== null) b.must('update_vendor_bill_draft', { vendorBillId, supplyDate: move });
    const r = b.run('post_vendor_bill', { vendorBillId });
    assert.equal(r.ok ? b.moved('1170') : r.error, says);
  }
});

test('a credit takes no input tax back that its bill, booked as cost, never deducted, and none above the bill', () => {
  const b = book();
  b.end();
  const correctsBillId = b.bill({ taxCode: 'none' });
  const ask = (more) => b.run('create_vendor_credit', { correctsBillId, creditDate: b.day, ...more }).error;
  assert.deepEqual([ask({ amountMinor: 10810, taxCode: 'VST-M' }), ask({ amountMinor: 20000 })], ['over_credit', 'invalid_input']);
});

test('a recurring supplier bill after the end is cost, as a draft and booked at once', () => {
  for (const mode of ['draft', 'post']) {
    const b = book('2026-12-15');
    b.must('settings_set', { key: 'bills.recurring_mode', value: mode, reason: 'Test' });
    b.must('create_bill_series', { vendorId: b.vendor, title: 'Miete', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: b.acc('4400'), startDate: '2027-01-15', cadence: 'monthly', dueDays: 30 });
    b.end();
    b.at('2027-01-15');
    const { made } = b.must('run_due_bill_series');
    if (mode === 'draft') b.must('post_vendor_bill', { vendorBillId: made[0].vendorBillId });
    assert.deepEqual([b.moved('1170'), b.moved('4400')], [0, 10810], mode);
  }
});

/** The purchase `p1` of December, imported with its VAT and reversed by a person; then the end, and its money back. */
function reversedPurchase() {
  const t = source('transfer_only', []);
  const { entryId } = t.feed(paidOut('2025-12-28')).events[0];
  assert.equal(reverseEntry(t.ctx, { entryId, reason: 'falsch', date: '2025-12-30', idempotencyKey: key() }).ok, true);
  t.change(NONE, '2026-01-01');
  return { t, back: t.feed(cameBack).events[0] };
}

test('money back on a purchase a person reversed waits, and goes by the entry they book and link', () => {
  const { t, back } = reversedPurchase();
  assert.deepEqual([back.code, threeOf(t)], ['vat_purchase_unknown', [0, 0, 0]]);
  const made = postEntry(t.ctx, { date: '2025-12-28', source: 'manual', description: 'Einkauf von Hand', idempotencyKey: key(), lines: [{ account: t.acc('4400'), debit: 10000, taxCode: 'VST-M' }, { account: t.acc('1170'), debit: 810 }, { account: t.acc('1095'), credit: 10810 }] });
  assert.equal(resolveSettlementEvent(t.ctx, { system: SYSTEM, processor: PROCESSOR, eventId: 'p1', resolution: 'handled_outside', entryId: made.entryId, idempotencyKey: key() }).ok, true);
  assert.equal(t.feed(cameBack).events[0].outcome, 'booked');
  assert.deepEqual(threeOf(t), [0, 0, 0]);
});

test('Z1: the refusal of money back on a reversed purchase does not say that no purchase shares its key', { todo: 'Z1: it says so, although p1 does' }, () => {
  assert.doesNotMatch(reversedPurchase().back.sentence, /no purchase of this source shares/);
});
