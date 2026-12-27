// @ts-nocheck
/**
 * US-A12.37 beside US-A12.10: a one-off line is earned with the period whose invoice carries it, once. It is free, on a
 * waiting draft or billed; the year-end read asks the same function as the run, so no line is accrued twice or lost.
 * Invented figures: 420.00 a month, 80.00 once.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, settled } from './w2-support.mjs';

const must = (w, day, verb, input) => {
  const res = call(on(w, day), verb, { workspaceId: w.workspaceId, idempotencyKey: `${verb}-${day}-${JSON.stringify(input).length}-${w.n = (w.n ?? 0) + 1}`, ...input });
  assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res)}`);
  return res;
};
const shown = (w, day = '2027-01-05') => must(w, day, 'recurring_year_end_accruals', { closingDate: '2026-12-31', idempotencyKey: undefined }).proposals.map((p) => [p.kind, p.periodKey, p.amountMinor]);
const drafts = (w) => w.deps.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' ORDER BY rowid").pluck().all(w.workspaceId);

function late(seed, anchorDate) {
  const w = world(seed);
  must(w, '2026-11-01', 'set_creditor_profile', { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Seestrasse', buildingNo: '12', zip: '8002', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const s = serie(w, { anchorDate, billingTiming: 'arrears' });
  must(w, '2026-12-20', 'update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ description: 'Zusatz', unitPriceMinor: 8000 }] });
  return { w, s };
}

test('the free line is earned with the first period still to bill, and not with the next one', () => {
  const { w } = late('yo1', '2026-11-01');
  assert.deepEqual(shown(w), [['accrued_income', '2026-11-01', 50000], ['accrued_income', '2026-12-01', 42000]]);
});

test('on the draft, booked, and billed by the next run: the same amount each time', () => {
  const { w, s } = late('yo2', '2026-12-01');
  const want = [['accrued_income', '2026-12-01', 50000]];
  assert.deepEqual(shown(w), want, 'before the run');
  tick(w, '2027-01-01');
  assert.deepEqual(shown(w), want, 'on the draft');
  const [doc] = drafts(w);
  must(w, '2027-01-04', 'issue_invoice', { invoiceId: doc });
  assert.deepEqual(shown(w), want, 'booked');
  tick(w, '2027-02-01');
  assert.deepEqual(shown(w, '2027-02-02'), want, 'after the January run');
  assert.equal(settled(w, s.id).length >= 1, true);
});

test('the draft cancelled: its month is not billed again, and the line waits for the next one', () => {
  const { w } = late('yo3', '2026-12-01');
  tick(w, '2027-01-01');
  const [doc] = drafts(w);
  must(w, '2027-01-04', 'transition_document', { documentId: doc, to: 'cancelled' });
  assert.deepEqual(shown(w), []);
  tick(w, '2027-02-01');
  const [next] = drafts(w);
  const net = w.deps.store.db.prepare('SELECT subtotal_minor AS n FROM document WHERE id = ?').get(next).n;
  assert.equal(net, 50000);
  assert.deepEqual(shown(w, '2027-02-02'), [], 'January carries the line now, December earned nothing');
});

test('two months to bill, the first is on a draft with the line: the second is proposed without it', () => {
  const { w } = late('yo4', '2026-11-01');
  // The run of 20 December makes November's draft; December has not ended.
  tick(w, '2026-12-20');
  assert.equal(drafts(w).length, 1);
  assert.deepEqual(shown(w), [['accrued_income', '2026-11-01', 50000], ['accrued_income', '2026-12-01', 42000]]);
});

test('a run cut off after the draft and before its row: the line is counted with its draft, once', () => {
  const { w, s } = late('yo5', '2026-11-01');
  tick(w, '2026-12-20');
  const { db } = w.deps.store;
  const row = db.prepare('SELECT period_key AS p FROM recurring_run_log WHERE schedule_id = ?').get(s.id);
  db.prepare('DELETE FROM recurring_run_log WHERE schedule_id = ?').run(s.id);
  db.prepare('UPDATE recurring_schedule SET next_run_date = ?, occurrences_done = 0 WHERE id = ?').run(row.p, s.id);
  assert.deepEqual(shown(w), [['accrued_income', '2026-11-01', 50000], ['accrued_income', '2026-12-01', 42000]]);
  // Issued by hand in December, November is booked in its year.
  must(w, '2026-12-28', 'issue_invoice', { invoiceId: drafts(w)[0] });
  assert.deepEqual(shown(w), [['accrued_income', '2026-12-01', 42000]]);
});

/** A December or November period whose draft waits: the run held it because the month was locked. */
function held(seed, more, month) {
  const w = world(seed);
  must(w, '2026-10-01', 'set_creditor_profile', { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Seestrasse', buildingNo: '12', zip: '8002', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: `${month}-01`, billingTiming: 'advance', autoIssue: true, ...more });
  must(w, '2026-10-20', 'update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ description: 'Zusatz', unitPriceMinor: 8000 }] });
  must(w, `${month}-02`, 'lock_period', { period: month, kind: 'soft' });
  tick(w, `${month}-02`);
  must(w, `${month}-10`, 'unlock_period', { period: month, reason: 'offen' });
  const [doc] = drafts(w);
  assert.equal(settled(w, s.id).length, 0, 'the draft waits');
  return { w, s, doc };
}
const unsupported = (w, day) => (must(w, day, 'recurring_year_end_accruals', { closingDate: '2026-12-31', idempotencyKey: undefined }).unsupported ?? []).map((u) => u.reason);

test('a waiting draft cancelled before the next run, for one month or three: nothing is earned, before that run and after it', () => {
  for (const [seed, more] of [['yo6', {}], ['yo7', { prebillPeriods: 3 }]]) {
    const month = more.prebillPeriods === undefined ? '2026-12' : '2026-11';
    const { w, doc } = held(seed, more, month);
    const before = must(w, '2027-01-04', 'recurring_year_end_accruals', { closingDate: '2026-12-31', idempotencyKey: undefined }).proposals;
    assert.equal(before.reduce((n, p) => n + p.amountMinor, 0), more.prebillPeriods === undefined ? 50000 : 92000);
    for (const p of before) must(w, '2027-01-04', 'accrual_create', { ...p.accrualCreate });
    must(w, '2027-01-05', 'transition_document', { documentId: doc, to: 'cancelled' });
    assert.deepEqual(shown(w), [], seed);
    const named = unsupported(w, '2027-01-05');
    assert.deepEqual(named, before.map(() => 'not_billed_here'), 'the accruals already made are named at once, not only after the run');
    tick(w, '2027-02-02');
    assert.deepEqual(shown(w, '2027-02-03'), [], `${seed} after the run`);
    assert.deepEqual(unsupported(w, '2027-02-03'), named);
  }
});

test('a waiting draft issued by hand and cancelled before the next run: its months are not proposed again', () => {
  const { w, doc } = held('yo8', {}, '2026-12');
  must(w, '2027-01-04', 'issue_invoice', { invoiceId: doc });
  must(w, '2027-01-05', 'transition_document', { documentId: doc, to: 'cancelled' });
  const now = shown(w);
  tick(w, '2027-02-02');
  assert.deepEqual([now, shown(w, '2027-02-03')], [[], []]);
});

const amounts = (w, day) => shown(w, day).map((p) => [p[1], p[2]]);

test('the draft for three months cancelled: its months went with it (US-A12.38), so none is accrued, and an accrual made before is named', () => {
  const { w, s, doc } = held('yo9', { prebillPeriods: 3 }, '2026-11');
  must(w, '2027-01-02', 'accrual_create', { ...must(w, '2027-01-02', 'recurring_year_end_accruals', { closingDate: '2026-12-31', idempotencyKey: undefined }).proposals.find((p) => p.periodKey === '2026-12-01').accrualCreate });
  must(w, '2027-01-03', 'transition_document', { documentId: doc, to: 'cancelled' });
  must(w, '2027-01-04', 'skip_recurring_period', { scheduleId: s.id, period: '2026-11-01', reason: 'Ferien' });
  assert.deepEqual([amounts(w, '2027-01-05'), unsupported(w, '2027-01-05')], [[], ['not_billed_here']]);
  tick(w, '2027-01-06');
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM document_line WHERE workspace_id = ? AND supply_date BETWEEN '2026-11-01' AND '2026-12-31'").get(w.workspaceId).n, 0, 'the run bills neither month');
  assert.deepEqual([amounts(w, '2027-01-07'), unsupported(w, '2027-01-07')], [[], ['not_billed_here']]);
});

test('a planned change moves no month off a draft that is made, and the last occurrence ends the list, as in the run', () => {
  const planned = held('yo10', { prebillPeriods: 3 }, '2026-11');
  must(planned.w, '2026-11-20', 'update_recurring_schedule', { scheduleId: planned.s.id, patch: { lines: [{ description: 'Gartenpflege', unitPriceMinor: 60000 }] }, effectiveFrom: '2026-12-01' });
  must(planned.w, '2027-01-03', 'transition_document', { documentId: planned.doc, to: 'cancelled' });
  assert.deepEqual(amounts(planned.w, '2027-01-05'), [], 'December was on the draft that was discarded');
  tick(planned.w, '2027-01-06');
  assert.deepEqual(amounts(planned.w, '2027-01-07'), []);
  const last = late('yo11', '2026-10-01');
  must(last.w, '2026-12-21', 'update_recurring_schedule', { scheduleId: last.s.id, patch: { maxOccurrences: 2 } });
  assert.deepEqual(amounts(last.w), [['2026-10-01', 50000], ['2026-11-01', 42000]]);
});
