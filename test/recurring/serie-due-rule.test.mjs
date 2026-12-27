/**
 * US-A12.40: how the days of a Serie's Zahlungsfrist are counted (`dueDaysRule`). The due days are written out by hand,
 * never computed with the function under test. Invented data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, on, tick, settled, scheduleRow } from './w2-support.mjs';
import { mintWorkspace } from '../api/support.mjs';
import { wiredContext } from '../../dist/api/registry.js';
import { comingInvoices } from '../../dist/core/recurring/recurring.js';

let serial = 0;
const key = () => `sdr-${(serial += 1)}`;
const send = (w, verb, input, deps = w.deps) => call(deps, verb, { workspaceId: w.workspaceId, ...input });
const must = (w, verb, input, deps = w.deps) => {
  const res = send(w, verb, input, deps);
  assert.equal(res.ok, true, `${verb} ${JSON.stringify(res)}`);
  return res;
};
const patch = (w, s, p, more = {}) => must(w, 'update_recurring_schedule', { scheduleId: s.id, patch: p, ...more });
const read = (w, s) => must(w, 'get_recurring_schedule', { scheduleId: s.id }).schedule;
const invoice = (w, s, period) =>
  must(w, 'get_document', { documentId: settled(w, s.id).find((r) => r.period_key === period).document_id }).document;

test('thirty days, by each rule: the draft of 2 July is due on 1, 30 and 31 August', () => {
  const w = world('rules');
  const make = (more) => serie(w, { dueDays: 30, ...more });
  const plain = make({});
  const said = make({ dueDaysRule: 'days' });
  const end = make({ dueDaysRule: 'month_end_days' });
  const reach = make({ dueDaysRule: 'days_month_end' });
  assert.deepEqual([plain, said, end, reach].map((s) => s.dueDaysRule), [undefined, undefined, 'month_end_days', 'days_month_end'], 'plain days are not named');
  assert.equal(scheduleRow(w, said.id).due_days_rule, null);
  tick(w, '2026-07-02');
  assert.deepEqual([plain, said, end, reach].map((s) => invoice(w, s, '2026-07-01').dueDate), ['2026-08-01', '2026-08-01', '2026-08-30', '2026-08-31']);
});

test('the end of the month itself, a short month and a leap day', () => {
  const w = world('ends');
  const s = serie(w, { anchorDate: '2028-01-31', dueDays: 0, dueDaysRule: 'month_end_days', monthlyRule: 'last_day' });
  const r = serie(w, { anchorDate: '2028-01-31', dueDays: 15, dueDaysRule: 'days_month_end', monthlyRule: 'last_day' });
  tick(w, '2028-01-31');
  tick(w, '2028-02-29');
  assert.deepEqual(['2028-01-31', '2028-02-29'].map((p) => invoice(w, s, p).dueDate), ['2028-01-31', '2028-02-29']);
  assert.deepEqual(['2028-01-31', '2028-02-29'].map((p) => invoice(w, r, p).dueDate), ['2028-02-29', '2028-03-31']);
});

test('a rule needs days, a rule nobody knows is refused, and days taken off take the rule along', () => {
  const w = world('refuse');
  const create = (more) => send(w, 'create_recurring_schedule', { contactId: w.contactId, lines: [{ description: 'Pflege', unitPriceMinor: 42000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-01', idempotencyKey: key(), ...more });
  const none = create({ dueDaysRule: 'month_end_days' });
  assert.deepEqual([none.error, none.field, none.reason], ['invalid_payment_terms_rule', 'dueDaysRule', 'needs_days']);
  assert.equal(create({ dueDays: 366 }).field, 'dueDays');
  assert.equal(create({ dueDays: 365 }).ok, true);
  const s = serie(w, { dueDays: 30, dueDaysRule: 'month_end_days' });
  assert.equal(send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: { dueDaysRule: 'whenever' } }).ok, false);
  assert.equal(send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: { dueDays: 100000 } }).field, 'dueDays');
  patch(w, s, { dueDays: 10 });
  assert.deepEqual([read(w, s).dueDays, read(w, s).dueDaysRule], [10, 'month_end_days'], 'the Studio sends the days alone: the rule stays');
  patch(w, s, { dueDays: null });
  assert.deepEqual([scheduleRow(w, s.id).due_days, scheduleRow(w, s.id).due_days_rule], [null, null]);
  patch(w, s, { dueDays: 20, dueDaysRule: 'days_month_end' });
  patch(w, s, { dueDaysRule: 'days' });
  assert.deepEqual([scheduleRow(w, s.id).due_days, scheduleRow(w, s.id).due_days_rule], [20, null]);
});

test('a longer term stored before the bound can still be saved as it stands, and copied', () => {
  const w = world('long');
  const s = serie(w, { dueDays: 30 });
  w.deps.store.db.prepare('UPDATE recurring_schedule SET due_days = 400 WHERE id = ?').run(s.id);
  patch(w, s, { dueDays: 400, notes: 'Neu' });
  assert.deepEqual([read(w, s).dueDays, read(w, s).notes], [400, 'Neu']);
  assert.equal(must(w, 'duplicate_recurring_schedule', { scheduleId: s.id, idempotencyKey: key() }).schedule.dueDays, 400);
});

test('a rule from a date on: the invoices before keep plain days, and the preview says the day of its own run', () => {
  const w = world('from');
  const s = serie(w, { dueDays: 30 });
  patch(w, s, { dueDaysRule: 'month_end_days', dueDays: 10 }, { effectiveFrom: '2026-08-01' });
  assert.equal(read(w, s).pendingChange.dueDaysRule, 'month_end_days');
  tick(w, '2026-07-02');
  assert.equal(must(w, 'preview_recurring_invoice', { scheduleId: s.id }, on(w, '2026-07-20')).dueDate, '2026-09-10', 'the planned change, not the terms of today');
  tick(w, '2026-08-02');
  assert.deepEqual(['2026-07-01', '2026-08-01'].map((p) => invoice(w, s, p).dueDate), ['2026-08-01', '2026-09-10']);
  assert.equal(read(w, s).dueDaysRule, 'month_end_days');
});

test('a planned rule finds no days when its day comes: none is written, and the customer\'s terms count', () => {
  const w = world('gone');
  const s = serie(w, { dueDays: 30 });
  patch(w, s, { dueDaysRule: 'month_end_days' }, { effectiveFrom: '2026-08-01' });
  patch(w, s, { dueDays: null });
  tick(w, '2026-07-02');
  tick(w, '2026-08-02');
  assert.deepEqual([scheduleRow(w, s.id).due_days, scheduleRow(w, s.id).due_days_rule], [null, null]);
  assert.equal(invoice(w, s, '2026-08-01').dueDate, null);
});

test('a copy counts as its source does', () => {
  const w = world('copy');
  const s = serie(w, { dueDays: 30, dueDaysRule: 'days_month_end' });
  const copy = must(w, 'duplicate_recurring_schedule', { scheduleId: s.id, idempotencyKey: key() }).schedule;
  assert.deepEqual([copy.dueDays, copy.dueDaysRule], [30, 'days_month_end']);
});

test('issued at once: the invoice stands with the day of the rule, and a second run changes nothing', () => {
  const w = world('auto');
  const s = serie(w, { dueDays: 30, dueDaysRule: 'month_end_days', autoIssue: true });
  tick(w, '2026-07-02');
  const doc = invoice(w, s, '2026-07-01');
  assert.deepEqual([settled(w, s.id)[0].outcome, doc.dueDate], ['issued', '2026-08-30'], JSON.stringify(settled(w, s.id)));
  const entries = () => w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const before = entries();
  tick(w, '2026-07-02');
  assert.deepEqual([entries(), settled(w, s.id).length], [before, 1]);
});

test('the cash plan counts the days as the invoice will', () => {
  const w = world('plan');
  const s = serie(w, { dueDays: 30, dueDaysRule: 'month_end_days', maxOccurrences: 1 });
  const deps = on(w, '2026-07-01');
  const [run] = comingInvoices(wiredContext(deps, w.workspaceId), '2026-07-31');
  assert.deepEqual([run.scheduleId, run.dueDays, run.dueDaysRule], [s.id, 30, 'month_end_days']);
  must(w, 'create_bank_account', { name: 'Hauptkonto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id, idempotencyKey: key() }, deps);
  const flows = must(w, 'liquidity_forecast', { horizonDays: 90 }, deps).flows.filter((f) => f.kind === 'recurring');
  assert.deepEqual(flows.map((f) => f.date), ['2026-08-31'], 'the 30th is a Sunday');
});

/** An issuing Serie whose July is locked: the draft waits, and is issued in August on its new day. */
const waiting = (seed, extra) => {
  const w = world(seed);
  const s = serie(w, { autoIssue: true, dueDays: 30, ...extra });
  must(w, 'lock_period', { period: '2026-07', kind: 'soft', idempotencyKey: key() }, { ...w.deps, actor: 'studio' });
  tick(w, '2026-07-20');
  const doc = () => w.deps.store.db.prepare("SELECT id, status, due_date FROM document WHERE workspace_id = ? AND type = 'invoice' ORDER BY rowid LIMIT 1").get(w.workspaceId);
  assert.equal(doc().status, 'draft');
  return { w, s, doc };
};
const planned = (w, day) => comingInvoices(wiredContext(on(w, day), w.workspaceId), day).filter((r) => r.waiting).map((r) => [r.dueDate, r.dueDays, r.dueDaysRule]);

test('a draft that waited is issued with the day the rule gives then, and the plan says so before', () => {
  const { w, doc } = waiting('wait', { dueDaysRule: 'month_end_days' });
  assert.equal(doc().due_date, '2026-08-30');
  assert.deepEqual(planned(w, '2026-08-01'), [[null, 30, 'month_end_days']]);
  tick(w, '2026-08-01');
  assert.deepEqual([doc().status, doc().due_date], ['issued', '2026-09-30']);
});

test('the rule changes while a draft waits: the new rule counts, but a day a person wrote stays', () => {
  const a = waiting('wait-rule', {});
  assert.equal(a.doc().due_date, '2026-08-19');
  patch(a.w, a.s, { dueDaysRule: 'days_month_end' });
  tick(a.w, '2026-08-01');
  assert.equal(a.doc().due_date, '2026-08-31');
  const b = waiting('wait-own', { dueDaysRule: 'month_end_days' });
  must(b.w, 'update_document', { documentId: b.doc().id, patch: { dueDate: '2026-09-15' } });
  tick(b.w, '2026-07-21');
  assert.equal(b.doc().due_date, '2026-09-15');
  patch(b.w, b.s, { dueDays: 0 });
  assert.deepEqual(planned(b.w, '2026-07-22').map(([day]) => day), ['2026-09-15']);
});

test('a lost stamp is worked out again with the rule: the draft is not taken for one a person dated', () => {
  const { w, doc } = waiting('stamp', { dueDaysRule: 'month_end_days' });
  w.deps.store.db.prepare('UPDATE recurring_run_log SET due_stamped = NULL').run();
  assert.deepEqual(planned(w, '2026-08-01'), [[null, 30, 'month_end_days']]);
  tick(w, '2026-08-01');
  assert.deepEqual([doc().status, doc().due_date], ['issued', '2026-09-30']);
});

test('two people save at once: days and rule stay one pair', () => {
  const terms = (w, s) => [scheduleRow(w, s.id).due_days, scheduleRow(w, s.id).due_days_rule];
  const race = (seed, from, theirs, mine) => {
    const w = world(seed);
    const s = serie(w, from);
    const { store } = w.deps;
    const tx = store.tx;
    let done = false;
    // The other save lands after this one has read the Serie and before its transaction.
    store.tx = function other(run) {
      if (!done) {
        done = true;
        patch(w, s, theirs);
      }
      return tx.call(store, run);
    };
    const res = send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: mine });
    delete store.tx;
    assert.equal(done, true);
    return [res.ok, res.error, ...terms(w, s)];
  };
  const end = { dueDays: 30, dueDaysRule: 'month_end_days' };
  assert.deepEqual(race('torn-1', end, { dueDays: null }, { notes: 'Neu' }), [true, undefined, null, null]);
  assert.deepEqual(race('torn-2', { dueDays: 30 }, { dueDays: 0, dueDaysRule: 'month_end_days' }, { notes: 'Neu' }), [true, undefined, 0, 'month_end_days']);
  assert.deepEqual(race('torn-3', { dueDays: 30 }, { dueDays: null }, { dueDaysRule: 'month_end_days' }), [false, 'invalid_payment_terms_rule', null, null]);
});

test('another workspace neither reads nor changes the rule', () => {
  const w = world('tenant');
  const s = serie(w, { dueDays: 30, dueDaysRule: 'month_end_days' });
  const other = { ...w, workspaceId: mintWorkspace(w.deps, 'Schreinerei Beispiel', 'sdr-other').workspaceId };
  assert.equal(send(other, 'update_recurring_schedule', { scheduleId: s.id, patch: { dueDaysRule: 'days' } }).error, 'not_found');
  assert.equal(read(w, s).dueDaysRule, 'month_end_days');
});
