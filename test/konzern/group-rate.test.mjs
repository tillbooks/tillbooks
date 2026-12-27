// A46 K2, US-A46.78 (r7): one group rate for VAT (`group.fx_shared_rates`), read by a company on the method
// `group` (MWSTV Art. 45 Abs. 4) only when it has no own rate for the day; its own row wins. Every company, rate
// and amount is invented. The fixture clock is 16.07.2026, so the dates sit before it (the spec's November dates
// moved to June with the same shape: a month rate 19 days old, the next month, a day rate 8 days old).
//
// Mutants proven 20.12.2026:
// - resolveFxRate preferring the group rate over the company's own row: the override bite red.
// - a group row judged by MAX_RATE_AGE_DAYS alone (period ignored): the 20 June posting refuses, the first bite red.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, journalCounts } from './fixture.mjs';
import { k2World, groupKey, STUDIO, accountId, companyCensus, rowCount, secondGroup } from './k2-fixture.mjs';

const rateSet = (deps, g, input, key) => call(STUDIO(deps), 'group_rate_set', { groupId: g, baseCurrency: 'EUR', ...input, idempotencyKey: key });
const elect = (deps, company) => {
  const r = call(STUDIO(deps), 'set_fx_method', { workspaceId: company, method: 'group', taxPeriod: '2026' });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const eurPost = (deps, company, date, key) =>
  call(STUDIO(deps), 'post_entry', {
    workspaceId: company,
    date,
    description: 'Lieferantenrechnung in EUR',
    source: 'manual',
    currency: 'EUR',
    idempotencyKey: key,
    lines: [
      { account: accountId(deps, company, '6500'), debit: 100000 },
      { account: accountId(deps, company, '1020'), credit: 100000 },
    ],
  });
const lines = (deps, entryId) => deps.store.db.prepare('SELECT debit_minor, credit_minor, base_debit_minor, base_credit_minor FROM journal_line WHERE entry_id = ? ORDER BY debit_minor DESC').all(entryId);

test('US-A46.78: on, four companies on the method group post EUR 1000.00 at the one month rate; the next month refuses', () => {
  const w = k2World({ n: 5, depth: 'view' });
  groupKey(w.deps, w.g, 'group.fx_shared_rates', 'on');
  const journal = journalCounts(w.deps, w.companies);
  const set = rateSet(w.deps, w.g, { asOf: '2026-06-01', period: 'month', rate: '0.9412' }, 'r1');
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(journalCounts(w.deps, w.companies), journal, 'group_rate_set posts nothing');
  for (const company of [w.P, w.H, w.S, w.I]) {
    elect(w.deps, company);
    const posted = eurPost(w.deps, company, '2026-06-20', `eur-${company}`);
    assert.equal(posted.ok, true, JSON.stringify(posted));
    assert.equal(posted.fxRate, '0.9412');
    assert.equal(posted.fxRateAsOf, '2026-06-01');
    const [debit, credit] = lines(w.deps, posted.entryId);
    assert.deepEqual([debit.base_debit_minor, credit.base_credit_minor], [94120, 94120]);
    const asked = call(STUDIO(w.deps), 'get_exchange_rate', { workspaceId: company, currency: 'EUR', date: '2026-06-20' });
    assert.equal(asked.rateSource, 'group:EUR/CHF:2026-06-01:1');
    assert.equal(asked.rateSource.includes(w.g), false, 'no group id in rateSource (critic F3)');
    assert.equal(asked.rateMethod, 'group');
  }
  assert.deepEqual(journalCounts(w.deps, w.companies), journal.map((n, i) => (i < 4 ? n + 1 : n)));
  const nextMonth = eurPost(w.deps, w.P, '2026-07-01', 'eur-next');
  assert.equal(nextMonth.error, 'needs_fx_rate');
});

test("US-A46.78: a day group rate is 8 days too old; Muster Vertrieb GmbH's own row for the day wins", () => {
  const w = k2World({ n: 5, depth: 'view' });
  groupKey(w.deps, w.g, 'group.fx_shared_rates', 'on');
  rateSet(w.deps, w.g, { asOf: '2026-05-01', period: 'day', rate: '0.9500' }, 'd1');
  elect(w.deps, w.P);
  assert.equal(eurPost(w.deps, w.P, '2026-05-09', 'old').error, 'needs_fx_rate');
  assert.equal(eurPost(w.deps, w.P, '2026-05-08', 'fresh').fxRate, '0.95');
  // US-A22.8: the company's own window holds for the group's daily rate too, and not for its monthly one (below).
  const windowOf = (value, key) => assert.equal(call(STUDIO(w.deps), 'settings_set', { workspaceId: w.P, key: 'fx.rate_max_age_days', value, idempotencyKey: key }).ok, true);
  windowOf(20, 'win-20');
  assert.equal(eurPost(w.deps, w.P, '2026-05-21', 'wide').fxRate, '0.95');
  assert.equal(eurPost(w.deps, w.P, '2026-05-22', 'too-far').error, 'needs_fx_rate');
  windowOf(2, 'win-2');
  assert.equal(eurPost(w.deps, w.P, '2026-05-04', 'narrow').error, 'needs_fx_rate');
  // The own row wins.
  rateSet(w.deps, w.g, { asOf: '2026-06-01', period: 'month', rate: '0.9412' }, 'm1');
  assert.equal(eurPost(w.deps, w.P, '2026-06-30', 'month').fxRate, '0.9412');
  windowOf(31, 'win-31');
  assert.equal(eurPost(w.deps, w.P, '2026-07-01', 'next-month').error, 'needs_fx_rate');
  elect(w.deps, w.V);
  const own = call(STUDIO(w.deps), 'record_exchange_rate', { workspaceId: w.V, baseCurrency: 'EUR', rate: '0.9300', asOf: '2026-06-20', source: 'manual', idempotencyKey: 'own' });
  assert.equal(own.ok, true, JSON.stringify(own));
  const asked = call(STUDIO(w.deps), 'get_exchange_rate', { workspaceId: w.V, currency: 'EUR', date: '2026-06-20' });
  assert.equal(asked.rate, '0.93');
  assert.equal(asked.rateSource.startsWith('group:'), false, asked.rateSource);
  assert.equal(eurPost(w.deps, w.V, '2026-06-20', 'own-post').fxRate, '0.93');
});

test('US-A46.78: off, a company without its own rate gets needs_fx_rate with the same detail as a book outside any group', () => {
  const w = k2World({ n: 4, members: 3, depth: 'view' });
  rateSet(w.deps, w.g, { asOf: '2026-06-01', period: 'month', rate: '0.9412' }, 'r');
  for (const company of [w.P, w.I]) elect(w.deps, company);
  const inGroup = eurPost(w.deps, w.P, '2026-06-20', 'a');
  const outside = eurPost(w.deps, w.I, '2026-06-20', 'b');
  assert.equal(inGroup.error, 'needs_fx_rate');
  assert.deepEqual(inGroup, outside);
  // Not on the method group: on changes nothing either.
  groupKey(w.deps, w.g, 'group.fx_shared_rates', 'on');
  assert.equal(eurPost(w.deps, w.H, '2026-06-20', 'c').error, 'needs_fx_rate');
});

test('US-A46.78: replay writes nothing; equal content writes no version; no company table changes; group 2 never reads it', () => {
  const w = k2World({ n: 5, members: 3, depth: 'view' });
  const g2 = secondGroup(w.deps, [w.I, w.V]);
  groupKey(w.deps, w.g, 'group.fx_shared_rates', 'on');
  groupKey(w.deps, g2, 'group.depth', 'view', 'g2-depth');
  groupKey(w.deps, g2, 'group.fx_shared_rates', 'on', 'g2-on');
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const input = { asOf: '2026-06-01', period: 'month', rate: '0.9412' };
  const first = rateSet(w.deps, w.g, input, 'x1');
  assert.deepEqual(rateSet(w.deps, w.g, input, 'x1'), first);
  assert.equal(rowCount(w.deps, 'group_rate'), 1);
  assert.equal(rateSet(w.deps, w.g, input, 'x2').unchanged, true);
  assert.equal(rowCount(w.deps, 'group_rate'), 1);
  assert.equal(rateSet(w.deps, w.g, { ...input, asOf: '2026-06-02' }, 'x3').field, 'asOf', 'a month rate sits on the 1st');
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census);
  elect(w.deps, w.I);
  assert.equal(eurPost(w.deps, w.I, '2026-06-20', 'g2').error, 'needs_fx_rate', "group 2 never reads group 1's rate");
});
