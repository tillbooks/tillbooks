/**
 * W23 (US-A14.30, G21): writing off part of an invoice taken over from another program.
 *
 * MEASURED before: the write-off gave the VAT back by the method TILL runs today, without a question. A company that had
 * reported the invoice at a Saldo rate of 6.2 % and changed to the effective method with TILL got back 8.1 % of the net.
 * Every expected figure here is counted by hand from gross and rate. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { ALT, NONE, SALDO, SAME, line, start } from '../support/taken-over-book.mjs';
import { c } from '../support/year-end-book.mjs';

// 581.00 paid, 500.00 written off: 500.00 holds 500 x 8.1 / 108.1 = 37.47 VAT, and at a Saldo rate of 6.2 % it is 31.00.
const PAID = c(581);
const LOST = { writeOffMinor: c(500) };
const KEY = 'payments.taken_over_vat_reported';
const due = (s) => s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: '2027-06-30' }).totalTaxDueMinor;
const why = (answer) => [answer.ok, answer.error, ...(answer.why ?? [])];
const asked = (reason) => [false, 'write_off_vat_needs_decision', reason];
const preview = (s, allocation) =>
  s.b.must('preview_payment', { direction: 'incoming', date: '2027-01-06', currency: 'CHF', amountMinor: PAID, bankAccountId: s.b.acc('1020'), allocations: [{ documentId: s.id, amountMinor: PAID, ...LOST, ...allocation }] });

/** An invoice of 1081.00 that TILL itself posted, on 5 January 2027. */
function ownInvoice(s) {
  const { document } = s.b.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ description: 'Beratung', unitPriceMinor: c(1000), taxCode: 'UST81' }] });
  s.b.must('transition_document', { documentId: document.id, to: 'issued' });
  return document.id;
}

test('the write-off asks how the VAT was reported, before and at the booking, and books nothing', () => {
  const s = start();
  const before = s.b.journal();
  const answer = s.pay(PAID, {}, LOST);
  assert.deepEqual(why(answer), asked('vat_reported_needed'));
  assert.deepEqual([answer.field, answer.allowed, answer.settingKey], ['vatReported', ['as_invoiced', 'none', 'saldo'], KEY]);
  assert.doesNotMatch(answer.hint, /37|3747/, 'the question tells no amount');
  assert.deepEqual([preview(s).error.code, preview(s).error.why], ['write_off_vat_needs_decision', ['vat_reported_needed']]);
  assert.equal(preview(s, SAME).error, null);
  assert.equal(s.b.journal(), before, 'neither the question nor the trial leaves an entry');
});

test('effective method, reported as invoiced: the VAT of the loss goes back, and who said so is kept', () => {
  const s = start();
  const done = s.pay(PAID, {}, { ...LOST, ...SAME });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([s.b.net('1100'), s.b.net('2200'), s.b.net('3805'), due(s)], [0, 3747, c(500) - 3747, -3747]);
  const kept = s.b.db.prepare("SELECT action FROM audit_log WHERE entity_kind = 'payment' AND entity_id = ? AND action LIKE 'correction_of_taken_over%'").all(done.paymentId);
  assert.deepEqual(kept.map((r) => r.action), ['correction_of_taken_over: vat as_invoiced, gives back 3747']);
});

test('Saldo method: 6.2 % of the loss goes back when it was reported so, and no other answer passes', () => {
  const s = start({ method: 'saldo' });
  for (const other of [SAME, NONE, SALDO(530)]) assert.deepEqual(why(s.pay(PAID, {}, { ...LOST, ...other })), asked('vat_reported_differs'), JSON.stringify(other));
  assert.equal(s.pay(PAID, {}, { ...LOST, ...SALDO() }).ok, true);
  assert.equal(due(s), -c(31));
});

test('reported at a Saldo rate before TILL, effective in TILL: refused without the amount, and booked without VAT it closes', () => {
  const s = start();
  const answer = s.pay(PAID, {}, { ...LOST, ...SALDO() });
  assert.deepEqual(why(answer), asked('vat_reported_differs'));
  assert.doesNotMatch(JSON.stringify(answer), /3747|3100/);
  assert.equal(s.pay(PAID, {}, { ...LOST, writeOffVat: 'none', writeOffReason: 'Im Altsystem mit Saldosteuersatz abgerechnet' }).ok, true);
  assert.deepEqual([s.b.net('1100'), s.b.net('2200'), s.b.net('3805'), due(s)], [0, 0, c(500), 0]);
});

test('the company can answer once for all, or not be asked; a stated answer goes before it', () => {
  const set = (s, value) => s.b.must('settings_set', { key: KEY, value, reason: 'Test' });
  const saldo = start({ method: 'saldo' });
  set(saldo, 'as_invoiced');
  assert.deepEqual(why(saldo.pay(PAID, {}, LOST)), asked('vat_reported_differs'), 'the one answer is measured too');
  assert.equal(saldo.pay(PAID, {}, { ...LOST, ...SALDO() }).ok, true);
  const same = start();
  set(same, 'as_invoiced');
  assert.equal(same.pay(PAID, {}, LOST).ok, true);
  const free = start({ method: 'saldo' });
  set(free, 'not_asked');
  assert.equal(free.pay(PAID, {}, LOST).ok, true);
  assert.deepEqual([due(same), due(free)], [-3747, -c(31)]);
});

test('a small difference asks nothing, up to the limit of the company', () => {
  const s = start();
  assert.equal(s.pay(c(1080), {}, { writeOffMinor: 100 }).ok, true);
  const over = start();
  assert.deepEqual(why(over.pay(c(1080) - 1, {}, { writeOffMinor: 101 })), asked('vat_reported_needed'));
});

test('no question where no VAT goes back: a company without VAT, an invoice without a code, an invoice of TILL itself', () => {
  const none = start({ method: 'none', lines: [line(c(1081), 0)] });
  assert.equal(none.pay(PAID, {}, LOST).ok, true);
  const plain = start({ lines: [line(c(1081), 0)] });
  assert.equal(plain.pay(PAID, {}, LOST).ok, true);
  const s = start();
  assert.equal(s.pay(PAID, {}, LOST, ownInvoice(s)).ok, true);
});

test('an answer nobody asked for is refused by its name', () => {
  const s = start();
  const reason = (allocation) => {
    const r = s.pay(PAID, {}, allocation);
    return [r.error, r.field, r.reason ?? null];
  };
  assert.deepEqual(reason(SAME), ['invalid_input', 'allocations[0].vatReported', 'only_on_a_correction_of_an_invoice_taken_over']);
  assert.deepEqual(reason({ ...LOST, vatReported: 'saldo' }), ['invalid_input', 'allocations[0].vatReportedSaldoRateBp', null]);
  assert.deepEqual(reason({ ...LOST, ...SAME, vatReportedSaldoRateBp: 620 }), ['invalid_input', 'allocations[0].vatReportedSaldoRateBp', null]);
  assert.deepEqual(reason({ ...LOST, ...SAME, writeOffVat: 'none', writeOffReason: 'x' }), ['invalid_input', 'allocations[0].vatReported', 'only_on_a_correction_of_an_invoice_taken_over']);
});

test('the VAT on the invoice does not fit its lines: refused with both figures', () => {
  const s = start({ lines: [{ ...ALT[0], taxMinor: c(26) }] });
  const answer = s.pay(c(526), {}, { ...LOST, ...SAME });
  assert.deepEqual(why(answer), asked('vat_not_clear'));
  assert.deepEqual([answer.invoiceVatMinor, answer.computedVatMinor], [c(26), c(81)]);
});

test('beside other invoices in one payment only the one taken over is measured', () => {
  const s = start({ method: 'saldo' });
  const own = ownInvoice(s);
  const both = (answer) =>
    s.pay(2 * PAID, { allocations: [{ documentId: own, amountMinor: PAID, ...LOST }, { documentId: s.id, amountMinor: PAID, ...LOST, ...answer }] });
  assert.deepEqual([why(both({})), both({}).documentId], [asked('vat_reported_needed'), s.id]);
  assert.equal(both(SALDO()).ok, true);
  // The own invoice was declared at 67.02 this half-year; each loss of 500.00 takes 31.00 off.
  assert.equal(due(s), 6702 - 2 * c(31));
});

test('paid after all: what was given back is owed again', () => {
  const s = start();
  s.pay(PAID, {}, { ...LOST, ...SAME });
  assert.equal(due(s), -3747);
  const back = s.pay(c(500), {}, { amountMinor: 0, recoveryMinor: c(500) });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(due(s), 0);
});

test('a retry under the same key answers the same, and a payment undone takes its loss with it', () => {
  const s = start();
  const more = { idempotencyKey: 'verlust-1' };
  const first = s.pay(PAID, more, { ...LOST, ...SAME });
  assert.equal(s.pay(PAID, more, { ...LOST, ...SAME }).paymentId, first.paymentId);
  assert.equal(due(s), -3747);
  s.b.must('reverse_payment', { paymentId: first.paymentId, intent: 'reverse_payment', reason: 'Test' });
  assert.deepEqual([due(s), s.b.net('1100')], [0, c(1081)]);
});

test('an invoice in euro: the VAT goes back in francs at the rate of the invoice', () => {
  const s = start({ row: { currency: 'EUR' } });
  s.b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9500', asOf: '2027-01-06', source: 'manual', method: 'daily' });
  const eur = { currency: 'EUR' };
  assert.deepEqual(why(s.pay(PAID, eur, LOST)), asked('vat_reported_needed'));
  const done = s.pay(PAID, eur, { ...LOST, ...SAME });
  assert.equal(done.ok, true, JSON.stringify(done));
  // 500.00 euro are 475.00 francs, and they hold 475 x 8.1 / 108.1 = 35.59.
  assert.equal(due(s), -3559);
});

test('one answer for all still leaves small differences alone, as the bank books them', () => {
  const s = start({ method: 'saldo' });
  s.b.must('settings_set', { key: KEY, value: 'as_invoiced', reason: 'Test' });
  assert.equal(s.pay(c(1080.5), {}, { writeOffMinor: 50 }).ok, true);
});

test('no account answers the question, and allocating money on account takes no answer', () => {
  const s = start();
  assert.deepEqual(s.pay(PAID, {}, LOST).acceptedAccountIds, []);
  assert.deepEqual(why(s.pay(PAID, {}, { ...LOST, writeOffNetAccountId: s.b.acc('3200'), writeOffReason: 'Test' })), asked('vat_reported_needed'));
  const parked = s.pay(PAID, { allocations: [] });
  const placed = s.b.call('allocate_payment', { paymentId: parked.paymentId, allocations: [{ documentId: s.id, amountMinor: PAID, ...SAME }], intent: 'allocate_payment' });
  assert.deepEqual([placed.error, placed.reason], ['unsupported', 'write_off_belongs_to_record_payment']);
});

test('an agent without the answer is asked at once; with it, its proposal waits for a person and books', () => {
  const s = start();
  let n = 0;
  const propose = (answer, what = { amountMinor: PAID, ...LOST }) =>
    handleRest('record_payment', { workspaceId: s.b.workspaceId, idempotencyKey: `probe-${++n}`, direction: 'incoming', date: '2027-01-06', currency: 'CHF', amountMinor: what.amountMinor, bankAccountId: s.b.acc('1020'), allocations: [{ documentId: s.id, ...what, ...answer }], intent: 'post_payment' }, { ...s.b.deps, actor: 'agent' }).body;
  assert.deepEqual(why(propose({})), asked('vat_reported_needed'));
  assert.deepEqual(why(propose(NONE)), asked('vat_reported_differs'));
  assert.deepEqual(why(propose({}, { amountMinor: c(1021), skontoMinor: 5550 })), asked('vat_reported_needed'), 'beside a Skonto too');
  const proposal = propose(SAME);
  assert.equal(proposal.drafted, true, JSON.stringify(proposal));
  // The list of what waits only reads: it posts no trial, which would need the write lock.
  const { store } = s.b.deps;
  const { discardingChanges } = store;
  store.discardingChanges = () => assert.fail('a list posted a trial');
  assert.equal(s.b.must('list_drafted_actions', {}).actions.length, 1);
  store.discardingChanges = discardingChanges;
  assert.equal(s.b.must('approve_drafted_action', { actionId: proposal.actionId }).ok, true);
  assert.equal(due(s), -3747);
});

// W25. 1021.00 paid with a Skonto of 55.50 net: 4.50 VAT (55.50 x 8.1 % = 4.4955), 60.00 in all; at 6.2 % the 60.00 hold 3.72.
const EARLY = c(1021);
const SKONTO = { skontoMinor: 5550 };

test('Skonto on an invoice taken over asks too, before and at the booking', () => {
  const s = start();
  const before = s.b.journal();
  const answer = s.pay(EARLY, {}, SKONTO);
  assert.deepEqual([...why(answer), answer.correction], [...asked('vat_reported_needed'), 'skonto']);
  assert.match(answer.hint, /the Skonto with its VAT as writeOffMinor/);
  assert.equal(s.b.journal(), before);
  assert.equal(s.pay(EARLY, {}, { ...SKONTO, ...SAME }).ok, true);
  assert.deepEqual([s.b.net('1100'), s.b.net('2200'), s.b.net('3800'), due(s)], [0, 450, 5550, -450]);
});

test('Skonto at a Saldo rate: only the rate it was reported at passes', () => {
  const s = start({ method: 'saldo' });
  for (const other of [SAME, NONE, SALDO(530)]) assert.deepEqual(why(s.pay(EARLY, {}, { ...SKONTO, ...other })), asked('vat_reported_differs'), JSON.stringify(other));
  assert.equal(s.pay(EARLY, {}, { ...SKONTO, ...SALDO() }).ok, true);
  assert.equal(due(s), -372);
});

test('Skonto on VAT reported at a Saldo rate before the effective method: refused, and written off without VAT it closes', () => {
  const s = start();
  const no = s.pay(EARLY, {}, { ...SKONTO, ...SALDO() });
  assert.deepEqual(why(no), asked('vat_reported_differs'));
  assert.doesNotMatch(no.hint, /450|372|4\.50|3\.72/);
  assert.equal(s.pay(EARLY, {}, { writeOffMinor: c(60), writeOffVat: 'none', writeOffReason: 'Skonto, MWST bei der ESTV korrigiert' }).ok, true);
  assert.deepEqual([s.b.net('1100'), s.b.net('2200'), due(s)], [0, 0, 0]);
});

test('Skonto and a loss in one payment are measured together', () => {
  const s = start();
  assert.equal(s.pay(c(521), {}, { ...SKONTO, ...LOST, ...SAME }).ok, true);
  assert.deepEqual([s.b.net('1100'), s.b.net('2200'), due(s)], [0, 3747 + 450, -(3747 + 450)]);
});

test('no question for a Skonto on an invoice of TILL, under received consideration, or where the company said not to ask', () => {
  const own = start();
  const paid = own.pay(EARLY, {}, SKONTO, ownInvoice(own));
  assert.equal(paid.ok, true, JSON.stringify(paid));
  const received = start({ vat: { timing: 'ist' } });
  assert.equal(received.pay(EARLY, {}, SKONTO).ok, true);
  const silent = start();
  silent.b.must('settings_set', { key: KEY, value: 'not_asked', reason: 'Test' });
  assert.equal(silent.pay(EARLY, {}, SKONTO).ok, true);
});

test('a loss written off without VAT comes in after all: declaring its VAT again takes the same answer', () => {
  // W26. Reported at 6.2 % and corrected with the ESTV: TILL's 37.47 would be more than was ever taken back.
  const s = start();
  s.b.must('record_payment', { direction: 'incoming', date: '2027-01-06', currency: 'CHF', amountMinor: PAID, bankAccountId: s.b.acc('1020'), allocations: [{ documentId: s.id, amountMinor: PAID, ...LOST, writeOffVat: 'none', writeOffReason: 'bei der ESTV korrigiert' }], intent: 'post_payment' });
  const back = { amountMinor: 0, recoveryMinor: c(500), writeOffVat: 'declare', writeOffReason: 'doch bezahlt' };
  const asks = s.pay(c(500), {}, back);
  assert.deepEqual([...why(asks), asks.correction], [...asked('vat_reported_needed'), 'recovery']);
  assert.deepEqual(why(s.pay(c(500), {}, { ...back, ...SALDO() })), asked('vat_reported_differs'));
  assert.equal(due(s), 0);
  const twin = start();
  twin.pay(PAID, {}, { ...LOST, writeOffVat: 'none', writeOffReason: 'noch offen' });
  assert.equal(twin.pay(c(500), {}, { ...back, ...SAME }).ok, true);
  assert.deepEqual([twin.b.net('1100'), twin.b.net('2200'), due(twin)], [0, -3747, 3747]);
  // Without the word the money comes in without VAT, as before.
  assert.equal(s.pay(c(500), {}, { amountMinor: 0, recoveryMinor: c(500) }).ok, true);
  assert.deepEqual([s.b.net('1100'), due(s)], [0, 0]);
});

test('beside a loss without VAT the Skonto is still the one that is asked about', () => {
  const s = start();
  const both = { ...SKONTO, writeOffMinor: c(500), writeOffReason: 'x' };
  for (const how of [{}, { writeOffVat: 'none' }]) assert.equal(s.pay(c(521), {}, { ...both, ...how }).correction, 'skonto');
});

test('one answer for all does not hold up a loss within the limit, whatever the return gives back', () => {
  // 15.00 at a Saldo rate of 6.2 % is 0.93, and the invoice carries 1.12 on it: above the limit this is refused.
  for (const [limit, ok] of [[c(20), true], [c(10), false]]) {
    const s = start({ method: 'saldo' });
    s.b.must('settings_set', { key: KEY, value: 'as_invoiced', reason: 'Test' });
    s.b.must('set_write_off_threshold', { thresholdMinor: limit });
    assert.equal(s.pay(c(1066), {}, { writeOffMinor: c(15) }).ok, ok);
  }
});

test('a Skonto on the account of its own activity is measured there, not on 3800 (US-A14.30)', () => {
  const activities = (onHandel) => [
    { activityId: 'rep', name: 'Reparatur', activityCode: '00123', rateBp: 530, accounts: ['3400'] },
    { activityId: 'handel', name: 'Handel', activityCode: '00456', rateBp: 210, accounts: ['3200', ...onHandel] },
  ];
  // Paid 1021.00, Skonto 60.00 with VAT: 5.3 % of it is 3.18, and 2.1 % would be 1.26.
  for (const onHandel of [['3800'], []]) {
    const s = start({ method: 'saldo', vat: { saldoCorrection: true, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }], saldoActivities: activities(onHandel) } });
    const pay = (answer) => s.pay(c(1021), {}, { skontoMinor: 5550, skontoAccountId: s.b.acc('3400'), skontoReason: 'Reparatur', ...answer });
    assert.deepEqual(why(pay(SALDO(210))), asked('vat_reported_differs'), `3800 at ${onHandel.length === 0 ? 'no activity' : 'Handel'}`);
    const done = pay(SALDO(530));
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual([s.b.net('3400'), due(s)], [5550, -318]);
  }
});

test('a Skonto over two rates gives back each rate by its share, as it books', () => {
  const s = start({
    lines: [line(c(1000), c(77), 'UST81', { supplyDate: '2023-12-20' }), line(c(1000), c(81), 'UST81', { supplyDate: '2024-01-15' })],
  });
  // 20.00 net, half at 7.7 % (0.77) and half at 8.1 % (0.81).
  const done = s.pay(c(2158) - 2158, {}, { skontoMinor: 2000, ...SAME });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([s.b.net('2200'), due(s)], [158, -158]);
});
