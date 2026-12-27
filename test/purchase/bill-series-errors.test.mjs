// @ts-nocheck
/**
 * D237, US-A17.20: the recurring supplier bill, errors wied-4 to wied-7. What waits is never drafted unasked, whatever
 * is paused next; a start years back asks; what a run could not make is told; the scheduler runs only when told to.
 * Fixture clock 2026-07-19, moved per step. Synthetic data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billCounts, secondWorkspace } from './support.mjs';
import { createBillSeries, pauseBillSeries, runDueBillSeries, resolveBillSeriesMissed, listBillSeries } from '../../dist/core/purchase/index.js';
import { billSeriesDue } from '../../dist/core/purchase/billSeries.js';
import { billSeriesProvider } from '../../dist/core/purchase/billSeriesAttention.js';
import { waitingAfterPause } from '../../dist/core/purchase/billSeries.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createScheduler } from '../../dist/api/scheduler.js';

let n = 0;
const key = () => `k${(n += 1)}`;
const on = (ctx, day) => ({ ...ctx, clock: { now: () => `${day}T09:00:00.000Z` } });

function world(start, over = {}) {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Vermieterin Synthetica AG', 'v-rent');
  const s = createBillSeries(t.ctx, { vendorId: vendor, title: 'Miete Büro', amountMinor: 250000, taxCode: 'none', expenseAccountId: t.acc('6000'), cadence: 'monthly', startDate: start, idempotencyKey: key(), ...over });
  assert.equal(s.ok, true, JSON.stringify(s));
  const at = (day) => on(t.ctx, day);
  return {
    t, vendor, id: s.billSeriesId, at,
    run: (day) => { const r = runDueBillSeries(at(day), { idempotencyKey: key() }); assert.equal(r.ok, true, JSON.stringify(r)); return r; },
    pause: (day, pause) => assert.equal(pauseBillSeries(at(day), { billSeriesId: s.billSeriesId, pause, idempotencyKey: key() }).ok, true),
    view: () => listBillSeries(t.ctx, {}).series[0],
    items: (day) => billSeriesProvider.list(at(day), { limit: 20 }),
    set: (k, value) => { const r = settingsSet(t.ctx, { key: k, value, idempotencyKey: key() }); assert.equal(r.ok, true, JSON.stringify(r)); },
  };
}
const made = (r) => r.made.map((m) => m.period);

test('wied-4: months that wait from a first pause still wait after a second one', () => {
  const w = world('2027-01-01');
  assert.deepEqual(made(w.run('2027-01-02')), ['2027-01']);
  w.pause('2027-01-15', true);
  w.pause('2027-03-15', false);
  assert.deepEqual(w.run('2027-03-16').missedWaiting[0].periods, ['2027-02', '2027-03']);
  w.pause('2027-03-20', true);
  assert.deepEqual(w.view().missedWaiting, ['2027-02', '2027-03'], 'they wait during the pause too');
  w.pause('2027-05-15', false);
  const r = w.run('2027-05-16');
  assert.deepEqual(made(r), [], 'nothing is drafted unasked');
  assert.deepEqual(r.missedWaiting[0].periods, ['2027-02', '2027-03', '2027-04', '2027-05']);
  const d = resolveBillSeriesMissed(w.at('2027-05-17'), { billSeriesId: w.id, decision: 'draft', idempotencyKey: key() });
  assert.deepEqual(d.periods.map((p) => p.period), ['2027-02', '2027-03', '2027-04', '2027-05']);
  assert.deepEqual(w.view().missedWaiting, []);
  assert.deepEqual(made(w.run('2027-05-18')), []);
});

test('wied-4: what was decided between two pauses does not come back', () => {
  const w = world('2027-01-01');
  w.run('2027-01-02');
  w.pause('2027-01-15', true);
  w.pause('2027-02-15', false);
  assert.equal(resolveBillSeriesMissed(w.at('2027-02-16'), { billSeriesId: w.id, decision: 'skip', idempotencyKey: key() }).ok, true);
  w.pause('2027-02-20', true);
  w.pause('2027-03-15', false);
  assert.deepEqual(w.view().missedWaiting, ['2027-03']);
});

test('wied-4: a restored book pauses the series and keeps what waits', () => {
  const row = { cadence: 'monthly', start_date: '2027-01-01', end_date: null, day_of_month: 1, paused_from: '2027-01-15', resumed_on: '2027-03-15', waiting_periods: null };
  assert.deepEqual(JSON.parse(waitingAfterPause(row)), { pause: ['2027-02', '2027-03'], backlog: [] });
  assert.equal(waitingAfterPause({ ...row, paused_from: null, resumed_on: null }), null);
});

test('wied-7: a start ten years back makes the newest bill and asks for the others', () => {
  const w = world('2016-01-01');
  const r = w.run('2026-12-15');
  assert.deepEqual(made(r), ['2026-12']);
  assert.equal(r.missedWaiting[0].periods.length, 131);
  assert.equal(r.missedWaiting[0].periods[0], '2016-01');
  assert.deepEqual(made(w.run('2027-01-02')), ['2027-01'], 'the next month comes as always');
  // Only a person decides them: the rule for a pause does not touch them.
  w.set('bills.recurring_catch_up', 'skip');
  w.run('2027-01-03');
  assert.equal(w.view().missedWaiting.length, 131);
  w.set('bills.recurring_catch_up', 'all');
  assert.deepEqual(made(w.run('2027-01-04')), []);
  const d = resolveBillSeriesMissed(w.at('2027-01-05'), { billSeriesId: w.id, decision: 'skip', idempotencyKey: key() });
  assert.equal(d.periods.length, 131);
  assert.deepEqual(w.view().missedWaiting, []);
});

test('wied-7: at the limit all are made, one above it asks, 0 is no limit', () => {
  assert.equal(made(world('2025-01-01').run('2026-12-15')).length, 24);
  assert.equal(made(world('2024-12-01').run('2026-12-15')).length, 1);
  const w = world('2016-01-01');
  w.set('bills.recurring_backlog_limit', 0);
  assert.equal(made(w.run('2026-12-15')).length, 132);
});

test('wied-6: a bill that could not be made is named on the series and in Pendenzen until a run makes it', () => {
  const w = world('2026-07-01');
  w.t.store.db.prepare('UPDATE contact SET archived = 1 WHERE id = ?').run(w.vendor);
  const r = w.run('2026-07-19');
  assert.equal(r.refused.length, 1, JSON.stringify(r));
  assert.deepEqual(w.view().refused, [{ period: '2026-07', error: r.refused[0].error, day: '2026-07-19' }]);
  const [item, ...more] = w.items('2026-07-20');
  assert.equal(more.length, 0);
  assert.deepEqual([item.titleKey, item.titleParams], ['attention.item.billSeriesRefused.needsVendor', { series: 'Miete Büro', period: '2026-07', code: r.refused[0].error }]);
  assert.equal(billSeriesProvider.count(w.at('2026-07-20')), 1);
  w.t.store.db.prepare('UPDATE contact SET archived = 0 WHERE id = ?').run(w.vendor);
  assert.deepEqual(made(w.run('2026-07-20')), ['2026-07']);
  assert.deepEqual(w.items('2026-07-20'), []);
  assert.deepEqual(w.view().refused, []);
});

test('wied-6: periods that wait are one Pendenz whose buttons decide them; no other book sees it (§H-TENANT)', () => {
  const w = world('2016-01-01');
  w.run('2026-12-15');
  const [item] = w.items('2026-12-15');
  assert.deepEqual(item.titleParams, { series: 'Miete Büro', count: 131, from: '2016-01', to: '2026-11' });
  assert.deepEqual(item.decisionOptions.map((o) => [o.verb, o.input.decision, o.capability]), [['resolve_bill_series_missed', 'draft', 'post'], ['resolve_bill_series_missed', 'skip', 'post']]);
  const bills = billCounts(w.t.store, w.t.workspaceId).bills;
  const d = resolveBillSeriesMissed(w.at('2026-12-16'), item.decisionOptions[1].input);
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(billCounts(w.t.store, w.t.workspaceId).bills, bills);
  assert.deepEqual(w.items('2026-12-16'), []);
  assert.deepEqual(billSeriesProvider.list(secondWorkspace(w.t).ctx, { limit: 20 }), []);
});

test('wied-5: a run has work while a period is due; what failed today is tried again tomorrow', () => {
  const w = world('2026-07-01');
  assert.equal(billSeriesDue(w.at('2026-06-30')), false);
  assert.equal(billSeriesDue(w.at('2026-07-19')), true);
  w.t.store.db.prepare('UPDATE contact SET archived = 1 WHERE id = ?').run(w.vendor);
  w.run('2026-07-19');
  assert.equal(billSeriesDue(w.at('2026-07-19')), false);
  assert.equal(billSeriesDue(w.at('2026-07-20')), true);
  w.t.store.db.prepare('UPDATE contact SET archived = 0 WHERE id = ?').run(w.vendor);
  w.run('2026-07-20');
  assert.equal(billSeriesDue(w.at('2026-07-20')), false);
});

test('wied-5: the scheduler makes nothing by default; turned on it makes each due period once, as drafts', () => {
  const w = world('2026-06-01');
  let day = '2026-07-19';
  const scheduler = createScheduler({ store: w.t.store, clock: { now: () => `${day}T09:00:00.000Z` }, ids: w.t.ids ?? w.t.ctx.ids }, {
    listWorkspaceIds: () => [w.t.workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false,
    autobook: false, dauerbuchungen: false, recurringInvoices: false, retainerInvoices: false, settlementPull: false,
  });
  const tick = () => scheduler.autopilotTickOnce(w.t.workspaceId);
  const counts = () => billCounts(w.t.store, w.t.workspaceId);
  const before = counts();
  tick();
  assert.deepEqual(counts(), before, 'off is today');
  w.set('bills.recurring_auto', 'on');
  tick();
  tick();
  assert.equal(counts().bills, before.bills + 2);
  assert.equal(counts().entries, before.entries, 'drafts only');
  day = '2026-08-01';
  tick();
  assert.equal(counts().bills, before.bills + 3);
});

test('wied-7: the limit holds for the periods of a pause under catch_up = all too', () => {
  const w = world('2023-01-01');
  w.set('bills.recurring_catch_up', 'all');
  assert.deepEqual(made(w.run('2023-01-02')), ['2023-01']);
  w.pause('2023-01-15', true);
  w.pause('2026-05-15', false);
  const r = w.run('2026-05-16');
  assert.deepEqual(made(r), ['2026-05']);
  assert.equal(r.missedWaiting[0].periods.length, 39);
  assert.equal(new Set(r.missedWaiting[0].periods).size, 39, 'each waits once');
  assert.deepEqual(made(w.run('2026-05-17')), [], 'and they stay for a person');
  const small = world('2026-01-01');
  small.set('bills.recurring_catch_up', 'all');
  small.run('2026-01-02');
  small.pause('2026-01-15', true);
  small.pause('2026-04-15', false);
  assert.deepEqual(made(small.run('2026-04-16')), ['2026-02', '2026-03', '2026-04'], 'under the limit all are made, as before');
});

test('wied-7: with lead days the newest is the one up to today, and what the lead brings is made beside it', () => {
  const w = world('2016-01-01');
  w.set('bills.recurring_lead_days', 60);
  const r = w.run('2026-12-15');
  assert.deepEqual(made(r), ['2026-12', '2027-01', '2027-02']);
  assert.equal(r.missedWaiting[0].periods.length, 131);
  assert.equal(r.missedWaiting[0].periods.at(-1), '2026-11');
});

test('wied-6: a press never gets the answer of an older decision, whatever keys were used before (K1)', () => {
  const w = world('2027-01-01');
  w.run('2027-01-02');
  w.pause('2027-01-15', true);
  w.pause('2027-03-15', false);
  w.run('2027-03-16');
  const [seen] = w.items('2027-03-16');
  const press = seen.decisionOptions[0].input;
  const guess = `attention:bill_series:${w.id}:draft:2027-04:2027-05:2`;
  assert.equal(resolveBillSeriesMissed(w.at('2027-03-17'), { billSeriesId: w.id, decision: 'draft', idempotencyKey: guess }).ok, true);
  assert.equal(resolveBillSeriesMissed(w.at('2027-03-17'), press).error, 'nothing_missed', 'decided meanwhile');
  w.pause('2027-03-20', true);
  w.pause('2027-05-15', false);
  w.run('2027-05-16');
  const [next] = w.items('2027-05-16');
  const [draft, skip] = next.decisionOptions.map((o) => o.input);
  assert.equal(new Set([press.idempotencyKey, draft.idempotencyKey, skip.idempotencyKey, guess]).size, 4);
  const r = resolveBillSeriesMissed(w.at('2027-05-17'), draft);
  assert.deepEqual(r.periods.map((p) => p.period), ['2027-04', '2027-05']);
  assert.deepEqual(resolveBillSeriesMissed(w.at('2027-05-17'), draft), r, 'the same press twice is one act');
});

test('what another book did with a series of the same id settles nothing here (§H-TENANT)', () => {
  const w = world('2026-07-01');
  const other = secondWorkspace(w.t).ctx;
  w.t.store.db.prepare("INSERT INTO bill_series_period (id, workspace_id, series_id, period, outcome, vendor_bill_id, actor, created_at) VALUES ('fremd', ?, ?, '2026-07', 'skipped', NULL, 'x', '2026-07-01T00:00:00.000Z')").run(other.workspaceId, w.id);
  assert.equal(billSeriesDue(w.at('2026-07-19')), true);
  assert.deepEqual(made(w.run('2026-07-19')), ['2026-07']);
});
