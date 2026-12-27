/**
 * A22 US-A22.6 to US-A22.8 (rows ku-en-hist, ku-en-range, ku-en-window): who changed a rate, one rate for several days, how
 * old a rate may be. What must BITE: a book without a setting keeps seven days on both edges; a period end never takes an
 * older rate; a range is all or none; another company's changes stay unseen. Invented rates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `k-${(n += 1)}`;
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
function book(deps = { ...freshDeps(), actor: 'studio' }) {
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', key());
  const run = (name, input = {}, who = deps) => getAction(name).run(who, { workspaceId, ...input });
  const rate = (asOf, value, more = {}) => run('record_exchange_rate', { baseCurrency: 'EUR', rate: value, asOf, method: 'daily', idempotencyKey: key(), ...more });
  const ask = (date) => run('get_exchange_rate', { currency: 'EUR', date });
  const days = (value) => ok(run('settings_set', { key: 'fx.rate_max_age_days', value, idempotencyKey: key() }));
  const rows = () => deps.store.db.prepare('SELECT as_of, rate FROM exchange_rate WHERE workspace_id = ? ORDER BY as_of').all(workspaceId).map((r) => [r.as_of, r.rate]);
  return { deps, workspaceId, accId, run, rate, ask, days, rows };
}

test('US-A22.8: seven days as before while nobody sets anything, and the set number after', () => {
  const b = book();
  ok(b.rate('2026-03-01', '0.94'));
  assert.equal(ok(b.ask('2026-03-08')).rateAsOf, '2026-03-01');
  const late = b.ask('2026-03-09');
  assert.deepEqual([late.error, late.ageDays, late.maxAgeDays], ['needs_fx_rate', 8, 7]);
  b.days(10);
  assert.equal(ok(b.ask('2026-03-11')).rate, '0.94');
  assert.deepEqual([b.ask('2026-03-12').ageDays, b.ask('2026-03-12').maxAgeDays], [11, 10]);
  b.days(0);
  assert.equal(ok(b.ask('2026-03-01')).rate, '0.94');
  assert.equal(b.ask('2026-03-02').error, 'needs_fx_rate');
  for (const bad of [-1, 32, 2.5]) assert.equal(b.run('settings_set', { key: 'fx.rate_max_age_days', value: bad, idempotencyKey: key() }).ok, false, String(bad));
});

test('US-A22.8: a booking uses the window, and a monthly rate keeps its month', () => {
  const b = book();
  ok(b.rate('2026-03-01', '0.94'));
  const post = (date) =>
    b.run('post_entry', {
      date,
      description: 'Beispiel',
      source: 'manual',
      currency: 'EUR',
      lines: [
        { account: b.accId('1100'), debit: 10_000 },
        { account: b.accId('3000'), credit: 10_000 },
      ],
      idempotencyKey: key(),
    });
  assert.equal(post('2026-03-15').error, 'needs_fx_rate');
  b.days(20);
  const entry = ok(post('2026-03-15'));
  const line = b.deps.store.db.prepare('SELECT fx_rate, base_debit_minor AS debit FROM journal_line WHERE entry_id = ? AND base_debit_minor > 0').get(entry.entryId);
  assert.deepEqual([line.fx_rate, line.debit], ['0.94', 9_400]);

  const monthly = book();
  ok(monthly.run('set_fx_method', { method: 'monthly_avg', taxPeriod: '2026' }));
  ok(monthly.rate('2026-03-01', '0.95', { method: 'monthly_avg' }));
  monthly.days(0);
  assert.equal(ok(monthly.ask('2026-03-31')).rate, '0.95');
  assert.equal(monthly.ask('2026-04-01').error, 'needs_fx_rate');
  monthly.days(31);
  for (const day of ['2026-04-01', '2026-04-10']) assert.equal(monthly.ask(day).error, 'needs_fx_rate', `${day}: a wide window is for daily rates`);
});

test('US-A22.8: the rate at a period end is never older than seven days, whatever is set', () => {
  const b = book();
  ok(b.rate('2026-06-20', '0.94'));
  ok(
    b.run('post_entry', {
      date: '2026-06-21',
      description: 'Beispiel',
      source: 'manual',
      currency: 'EUR',
      lines: [
        { account: b.accId('1020'), debit: 100_000 },
        { account: b.accId('3000'), credit: 100_000 },
      ],
      idempotencyKey: key(),
    }),
  );
  b.days(31);
  assert.equal(ok(b.ask('2026-06-30')).rate, '0.94', 'a booking may');
  const waiting = JSON.stringify(ok(b.run('fx_revaluation', { periodEnd: '2026-06-30' })));
  assert.match(waiting, /needs_rate/);
  ok(b.rate('2026-06-23', '0.93'));
  assert.doesNotMatch(JSON.stringify(ok(b.run('fx_revaluation', { periodEnd: '2026-06-30' }))), /needs_rate/);
  b.days(3);
  assert.match(JSON.stringify(ok(b.run('fx_revaluation', { periodEnd: '2026-06-30' }))), /needs_rate/, 'a narrower window holds there too');
});

test('US-A22.7: one rate for several days is one row per day, over the end of a month', () => {
  const b = book();
  const input = { asOfTo: '2026-03-02', idempotencyKey: key() };
  const r = ok(b.rate('2026-02-27', '0.94', input));
  assert.deepEqual(r.days.map((d) => [d.asOf, d.created]), [['2026-02-27', true], ['2026-02-28', true], ['2026-03-01', true], ['2026-03-02', true]]);
  assert.deepEqual([r.asOf, r.asOfTo, r.rateId], ['2026-02-27', '2026-03-02', r.days[0].rateId]);
  assert.deepEqual(b.rate('2026-02-27', '0.94', input), r);
  assert.equal(b.rows().length, 4);
  const more = ok(b.rate('2026-03-01', '0.94', { asOfTo: '2026-03-03' }));
  assert.deepEqual(more.days.map((d) => d.created), [false, false, true]);
  const one = ok(b.rate('2026-03-09', '0.95'));
  assert.deepEqual([one.days, one.asOfTo], [undefined, undefined], 'one day answers as before');
});

test('US-A22.7: a day with another rate refuses the whole range and names each such day', () => {
  const b = book();
  ok(b.rate('2026-03-03', '0.95'));
  ok(b.rate('2026-03-05', '0.96'));
  const before = b.rows();
  const r = b.rate('2026-03-01', '0.94', { asOfTo: '2026-03-06', idempotencyKey: 'range' });
  assert.equal(r.error, 'rate_conflict');
  assert.deepEqual(r.clashes.map((c) => [c.asOf, c.storedRate]), [['2026-03-03', '0.95'], ['2026-03-05', '0.96']]);
  assert.deepEqual(b.rows(), before, 'nothing written');
  for (const c of r.clashes) ok(b.run('exchange_rate_correct', { rateId: c.rateId, rate: '0.94', idempotencyKey: key() }));
  assert.equal(ok(b.rate('2026-03-01', '0.94', { asOfTo: '2026-03-06', idempotencyKey: 'range' })).days.length, 6, 'the same key works once the days agree');
});

test('US-A22.7: the range is 31 days at most, runs forward, and is no monthly rate', () => {
  const b = book();
  assert.equal(ok(b.rate('2026-01-01', '0.94', { asOfTo: '2026-01-31' })).days.length, 31);
  for (const [from, to] of [['2026-03-01', '2026-04-01'], ['2026-03-02', '2026-03-01'], ['2026-03-01', '2026-02-30']]) {
    const r = b.rate(from, '0.94', { asOfTo: to });
    assert.deepEqual([r.error, r.field], ['invalid_input', 'asOfTo'], to);
  }
  assert.equal(b.rate('2026-03-01', '0.94', { asOfTo: '2026-03-05', method: 'monthly_avg' }).ok, false);
  assert.equal(b.rows().length, 31);
});

test('US-A22.7: a day whose year elected another method refuses the whole range', () => {
  const b = book();
  ok(b.run('set_fx_method', { method: 'daily', taxPeriod: '2025' }));
  ok(b.run('set_fx_method', { method: 'monthly_avg', taxPeriod: '2026' }));
  assert.equal(b.rate('2025-12-30', '0.94', { asOfTo: '2026-01-02' }).error, 'fx_method_not_elected');
  assert.deepEqual(b.rows(), []);
  assert.equal(ok(b.rate('2025-12-30', '0.94', { asOfTo: '2025-12-31' })).days.length, 2);
});

test('US-A22.7: a day with another rate from another source is named, and the rate typed last prices it', () => {
  const b = book();
  ok(b.rate('2026-03-02', '0.95', { source: 'rate_api' }));
  ok(b.rate('2026-03-03', '0.94', { source: 'rate_api' }));
  const r = ok(b.rate('2026-03-01', '0.94', { asOfTo: '2026-03-04' }));
  assert.deepEqual(r.otherRates, [{ asOf: '2026-03-02', source: 'rate_api', rate: '0.95' }], 'the same rate twice is no difference');
  assert.equal(ok(b.ask('2026-03-02')).rate, '0.94');
  assert.equal('otherRates' in ok(b.rate('2026-03-09', '0.94')), false);
});

test('US-A22.6: who changed a rate, newest first, filtered, and never another company\'s', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const other = book(deps);
  const theirs = ok(other.rate('2026-03-01', '0.90')).rateId;
  ok(other.run('exchange_rate_correct', { rateId: theirs, rate: '0.91', idempotencyKey: key() }));
  const b = book(deps);
  const id = ok(b.rate('2026-03-01', '0.94')).rateId;
  const second = ok(b.rate('2026-04-01', '0.95')).rateId;
  assert.deepEqual(ok(b.run('exchange_rate_history')), { ok: true, total: 0, changes: [] });
  ok(b.run('exchange_rate_correct', { rateId: id, rate: '0.96', idempotencyKey: key() }));
  ok(b.run('exchange_rate_correct', { rateId: second, rate: '0.97', idempotencyKey: key() }));
  ok(b.run('exchange_rate_correct', { rateId: id, rate: null, idempotencyKey: key() }));
  const all = ok(b.run('exchange_rate_history'));
  assert.equal(all.total, 3);
  assert.deepEqual(all.changes.map((c) => [c.asOf, c.kind, c.oldRate, c.newRate]), [
    ['2026-03-01', 'withdrawn', '0.96', null],
    ['2026-04-01', 'corrected', '0.95', '0.97'],
    ['2026-03-01', 'corrected', '0.94', '0.96'],
  ]);
  assert.equal(all.changes[0].changedBy.kind, 'studio');
  assert.ok(all.changes[0].changedAt);
  assert.equal(ok(b.run('exchange_rate_history', { rateId: id })).total, 2);
  assert.equal(ok(b.run('exchange_rate_history', { from: '2026-03-15' })).total, 1);
  assert.equal(ok(b.run('exchange_rate_history', { baseCurrency: 'USD' })).total, 0);
  const cut = ok(b.run('exchange_rate_history', { limit: 1 }));
  assert.deepEqual([cut.total, cut.changes.length], [3, 1]);
  assert.equal(b.run('exchange_rate_history', { limit: 0 }).ok, false);
  assert.deepEqual(ok(b.run('list_exchange_rates')).rates.map((r) => r.createdBy.kind), ['studio']);
});

test('the window setting is a figure the agent only proposes', () => {
  const def = SETTINGS.find((s) => s.key === 'fx.rate_max_age_days');
  assert.deepEqual([def.default, def.dialCapability, def.schema.max], [7, 'post', 31]);
});
