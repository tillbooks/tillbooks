/**
 * A22 US-A22.9 (rows ku-im-service, ku-im-here): TILL asks for the published rates itself, once a person switched it on.
 * What must BITE: nobody is asked while the setting is off; a typed rate is never pushed aside; a day without its own
 * document is caught up; a failed request writes no rate and is tried again an hour later, three times; the daily load
 * runs only as a person who may record rates. Invented rates, no network: the feed is injected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { isProvisioned, seatFirstOwner } from '../../dist/core/access/index.js';
import { NOT_AUTOMATABLE } from '../../dist/core/automation/denylist.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { mintWorkspace } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let n = 0;
const key = () => `k-${(n += 1)}`;
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const swiss = (day) => day.split('-').reverse().join('.');

/** A daily document: the day it was made, the days it counts for, and the figures. */
const daily = (made, days, rates) =>
  `<wechselkurse><datum>${swiss(made)}</datum><zeit>02:00:00</zeit><gueltigkeit>${days.map(swiss).join(',')}</gueltigkeit>${Object.entries(rates)
    .map(([code, value]) => `<devise code="${code.toLowerCase()}"><waehrung>1 ${code}</waehrung><kurs>${value}</kurs></devise>`)
    .join('')}</wechselkurse>`;
const monthly = (month, rates) =>
  `<monatsmittelkurs><monat>${month}</monat>${Object.entries(rates)
    .map(([code, value]) => `<devise code="${code.toLowerCase()}"><waehrung>1 ${code}</waehrung><kurs>${value}</kurs></devise>`)
    .join('')}</monatsmittelkurs>`;

// 06.10.2026 is a Tuesday in summer time: 07:00 in Zurich is 05:00 UTC.
const TUESDAY = '2026-10-06';
const RATES = { EUR: '0.94', USD: '0.81', GBP: '1.09' };

function world({ answers = {}, mode, currencies = 'EUR, USD', actor = 'studio' } = {}) {
  const clock = { current: `${TUESDAY}T08:00:00.000Z`, now() { return this.current; } };
  const store = new SqliteStore({ clock });
  const asked = [];
  const feed = {
    answers: { '': daily('2026-10-06', [TUESDAY, '2026-10-07'], RATES), ...answers },
    get(url) {
      const u = new URL(url);
      asked.push(`${u.pathname}${u.search}`);
      assert.equal(u.hostname, 'www.backend-rates.bazg.admin.ch');
      const answer = this.answers[u.pathname.endsWith('xmlavgmonth') ? 'month' : (u.searchParams.get('d') ?? '')];
      if (answer === undefined) throw new Error('no answer');
      return answer;
    },
  };
  const deps = { store, clock, ids: sequenceIdGen(), actor, embedder: true, rateFeed: feed };
  const { workspaceId } = mintWorkspace(deps, 'Muster GmbH', key());
  const run = (name, input = {}, who = deps) => getAction(name).run(who, { workspaceId, ...input });
  const set = (k, value, who = deps) => run('settings_set', { key: k, value, idempotencyKey: key() }, who);
  if (mode !== undefined) ok(set('fx.rates_load', mode));
  if (currencies !== '') ok(set('fx.rates_load_currencies', currencies));
  const load = (k = key(), who = deps) => run('load_exchange_rates', { idempotencyKey: k }, who);
  const rates = () => store.db.prepare('SELECT base_currency AS c, as_of, rate, source FROM exchange_rate WHERE workspace_id = ? ORDER BY base_currency, as_of, source').all(workspaceId).map((r) => `${r.c} ${r.as_of} ${r.rate} ${r.source}`);
  const loads = () => store.db.prepare('SELECT daily, outcome_ok AS ok, outcome_code AS code, run_as FROM exchange_rate_load WHERE workspace_id = ? ORDER BY rowid').all(workspaceId).map((r) => ({ ...r }));
  const scheduler = createScheduler(deps, { runDue: () => {}, ruleMiner: false, belegeingang: false, bankAutoSync: false, now: () => new Date(clock.current) });
  const tick = (instant) => {
    clock.current = instant;
    scheduler.autopilotTickOnce(workspaceId);
  };
  const type = (currency, asOf, rate) => ok(run('record_exchange_rate', { baseCurrency: currency, rate, asOf, method: 'daily', idempotencyKey: key() }));
  return { clock, store, deps, feed, asked, workspaceId, run, set, load, rates, loads, tick, type };
}

test('while the setting is off, nobody is asked: not by hand, not by the day', () => {
  const w = world();
  const refused = w.load();
  assert.deepEqual([refused.error, refused.setting], ['setting_off', 'fx.rates_load']);
  w.tick(`${TUESDAY}T09:00:00.000Z`);
  assert.deepEqual([w.asked, w.loads(), w.rates()], [[], [], []]);
  const told = ok(w.run('describe_rate_feed'));
  assert.deepEqual([told.fetchedByEngine, told.load.mode, told.load.last], [false, 'off', null]);
});

test('on request: the rates of the used currencies, each on its days, with their source; the same key asks nobody again', () => {
  const w = world({ mode: 'on_request' });
  const first = ok(w.load('once'));
  assert.deepEqual(w.rates(), ['EUR 2026-10-06 0.94 rate_api', 'EUR 2026-10-07 0.94 rate_api', 'USD 2026-10-06 0.81 rate_api', 'USD 2026-10-07 0.81 rate_api']);
  assert.deepEqual([first.series, first.currencies, first.noRateToday, first.notPublished], ['daily', ['EUR', 'USD'], [], []]);
  assert.deepEqual(w.load('once'), first);
  assert.equal(w.asked.length, 1);
  w.tick('2026-10-07T09:00:00.000Z');
  assert.equal(w.asked.length, 1, 'on_request never loads by itself');
  const told = ok(w.run('describe_rate_feed')).load;
  assert.deepEqual([told.last.ok, told.last.by, told.last.daily, told.next.reason], [true, 'studio', false, 'off']);
});

test('the currencies are the ones the book uses, unless the setting names them; a franc book asks nobody', () => {
  const w = world({ mode: 'on_request', currencies: '' });
  assert.equal(w.load().error, 'no_foreign_currency');
  assert.equal(w.asked.length, 0);
  ok(w.run('create_document', { type: 'quote', contactId: ok(w.run('create_contact', { name: 'Beispiel Kundin', partyRole: 'customer', idempotencyKey: key() })).contactId, currency: 'GBP', lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10_000 }], idempotencyKey: key() }));
  assert.deepEqual(ok(w.load()).currencies, ['GBP']);
  assert.deepEqual(w.rates().map((r) => r.slice(0, 3)), ['GBP', 'GBP']);
  for (const bad of ['Euro', 'EUR, U$']) assert.equal(w.set('fx.rates_load_currencies', bad).error, 'invalid_setting_value', bad);
  for (const bad of ['7:00', '24:00', 'früh']) assert.equal(w.set('fx.rates_load_time', bad).error, 'invalid_setting_value', bad);
  ok(w.set('fx.rates_load_currencies', 'eur; xaf, CHF'));
  w.clock.current = `${TUESDAY}T10:00:00.000Z`;
  const named = ok(w.load());
  assert.deepEqual([named.currencies, named.notPublished, named.noRateToday], [['EUR', 'XAF'], ['XAF'], ['XAF']]);
});

test('a day with a rate keeps it; the days beside it are filled, and a rate typed later prices the day', () => {
  const w = world({ mode: 'on_request', currencies: 'EUR' });
  w.type('EUR', TUESDAY, '0.95');
  const loaded = ok(w.load());
  assert.deepEqual(loaded.skipped.map((s) => [s.currency, s.asOf, s.reason]), [['EUR', TUESDAY, 'rate_on_file']]);
  assert.deepEqual(w.rates(), ['EUR 2026-10-06 0.95 manual', 'EUR 2026-10-07 0.94 rate_api']);
  assert.equal(ok(w.run('get_exchange_rate', { currency: 'EUR', date: TUESDAY })).rate, '0.95');
  w.clock.current = `${TUESDAY}T10:00:00.000Z`;
  w.type('EUR', '2026-10-07', '0.96');
  assert.equal(ok(w.run('get_exchange_rate', { currency: 'EUR', date: '2026-10-07' })).rate, '0.96');
});

test('when the newest document says nothing about today, the one that does is asked for, over a weekend too', () => {
  // Monday morning: the newest counts for Tuesday; Friday's counts for Saturday to Monday.
  const w = world({ mode: 'on_request', currencies: 'EUR', answers: { '': daily('2026-10-12', ['2026-10-13'], { EUR: '0.93' }), 20261009: daily('2026-10-09', ['2026-10-10', '2026-10-11', '2026-10-12'], { EUR: '0.92' }) } });
  w.clock.current = '2026-10-12T08:00:00.000Z';
  const loaded = ok(w.load());
  assert.deepEqual(w.asked, ['/api/xmldaily', '/api/xmldaily?d=20261009']);
  assert.deepEqual([loaded.validFor, loaded.noRateToday], [['2026-10-10', '2026-10-11', '2026-10-12', '2026-10-13'], []]);
  // The rate of today is on file: no earlier document is asked for again.
  w.clock.current = '2026-10-12T09:00:00.000Z';
  ok(w.load());
  assert.equal(w.asked.length, 3);
  // The earlier document does not come: what came stays, and the answer says today has none.
  const v = world({ mode: 'on_request', currencies: 'EUR', answers: { '': daily('2026-10-12', ['2026-10-13'], { EUR: '0.93' }) } });
  v.clock.current = '2026-10-12T08:00:00.000Z';
  assert.deepEqual(ok(v.load()).noRateToday, ['EUR']);
  assert.deepEqual(v.rates(), ['EUR 2026-10-13 0.93 rate_api']);
});

test('the series is the one of the method the book converts by; a group rate is published by nobody', () => {
  const w = world({ mode: 'on_request', currencies: 'EUR', answers: { month: monthly('2026-10', { EUR: '0.935' }) } });
  ok(w.run('set_fx_method', { method: 'monthly_avg', taxPeriod: '2026' }));
  const loaded = ok(w.load());
  assert.deepEqual([w.asked, loaded.series, loaded.noRateToday], [['/api/xmlavgmonth'], 'monthly_avg', []]);
  assert.deepEqual(w.rates(), ['EUR 2026-10-01 0.935 rate_api']);
  const g = world({ mode: 'on_request', currencies: 'EUR' });
  ok(g.run('set_fx_method', { method: 'group', taxPeriod: '2026' }));
  assert.deepEqual([g.load().error, g.asked], ['rate_series_not_published', []]);
});

test('no answer, or no rate document: no rate, a row that says so, and a second request at the earliest a minute later', () => {
  const w = world({ mode: 'on_request' });
  w.feed.answers = {};
  const k = key();
  assert.equal(w.load(k).error, 'rate_feed_unreachable');
  assert.equal(w.load(k).error, 'rate_load_too_soon');
  assert.equal(w.asked.length, 1);
  w.feed.answers = { '': '<html>Wartung</html>' };
  w.clock.current = `${TUESDAY}T08:02:00.000Z`;
  assert.equal(w.load(k).error, 'invalid_rate_feed');
  w.feed.answers = { '': monthly('2026-10', RATES) };
  w.clock.current = `${TUESDAY}T08:04:00.000Z`;
  assert.equal(w.load(k).error, 'invalid_rate_feed', 'a monthly average is never taken for a daily rate');
  assert.deepEqual(w.rates(), []);
  assert.deepEqual(w.loads().map((l) => l.code), ['rate_feed_unreachable', 'invalid_rate_feed', 'invalid_rate_feed']);
  w.feed.answers = { '': daily(TUESDAY, [TUESDAY], RATES) };
  w.clock.current = `${TUESDAY}T08:06:00.000Z`;
  ok(w.load(k));
  assert.throws(() => w.store.db.prepare('DELETE FROM exchange_rate_load').run(), /append_only/);
  assert.throws(() => w.store.db.prepare('UPDATE exchange_rate_load SET outcome_ok = 1').run(), /append_only/);
});

test('daily: once a Swiss day from the time on, a failure again an hour later, three times', () => {
  const w = world({ mode: 'daily' });
  w.tick(`${TUESDAY}T04:59:00.000Z`);
  assert.equal(w.asked.length, 0, 'before 07:00 in Zurich');
  w.tick(`${TUESDAY}T05:00:00.000Z`);
  w.tick(`${TUESDAY}T05:01:30.000Z`);
  w.tick(`${TUESDAY}T20:00:00.000Z`);
  assert.equal(w.asked.length, 1);
  assert.deepEqual(w.loads(), [{ daily: 1, ok: 1, code: 'loaded', run_as: 'studio' }]);
  assert.equal(w.rates().length, 4);
  w.feed.answers = {};
  for (const time of ['05:00', '05:30', '06:00', '07:00', '08:00', '20:00']) w.tick(`2026-10-07T${time}:00.000Z`);
  assert.deepEqual(w.loads().slice(1).map((l) => l.code), ['rate_feed_unreachable', 'rate_feed_unreachable', 'rate_feed_unreachable']);
  assert.deepEqual(ok(w.run('describe_rate_feed')).load.next, { due: false, at: '2026-10-08T05:00:00.000Z', reason: 'attempts_exhausted' });
  // The time is the company's own.
  ok(w.set('fx.rates_load_time', '18:30'));
  w.tick('2026-10-08T12:00:00.000Z');
  assert.equal(w.loads().length, 4);
  w.tick('2026-10-08T16:30:00.000Z');
  assert.equal(w.loads().length, 5);
});

test('daily: the switch of the company and the right of the owner seat are read at that moment', () => {
  const w = world({ mode: 'daily' });
  ok(w.set('automation.scheduler', 'off'));
  w.tick(`${TUESDAY}T09:00:00.000Z`);
  assert.equal(w.asked.length, 0);
  ok(w.set('automation.scheduler', 'on'));
  seatFirstOwner(makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.clock, ids: w.deps.ids }));
  assert.ok(isProvisioned(w.store, w.workspaceId));
  fixtureDb(w.store).prepare("UPDATE workspace_member SET role = 'viewer' WHERE workspace_id = ?").run(w.workspaceId);
  w.tick(`${TUESDAY}T09:01:00.000Z`);
  assert.deepEqual([w.asked, w.loads().map((l) => l.code)], [[], ['rate_load_no_actor']]);
  w.tick(`${TUESDAY}T12:00:00.000Z`);
  assert.equal(w.loads().length, 1, 'waits for a person or the next day');
});

test('an agent may not switch it on, no stored rule fires it, and another company is not touched', () => {
  const w = world();
  const agent = { ...w.deps, actor: 'agent' };
  assert.notEqual(w.set('fx.rates_load', 'daily', agent).ok && w.run('settings_get', { key: 'fx.rates_load' }).value === 'daily', true);
  assert.ok(NOT_AUTOMATABLE.includes?.('load_exchange_rates') ?? NOT_AUTOMATABLE.has('load_exchange_rates'));
  ok(w.set('fx.rates_load', 'on_request'));
  const { workspaceId: other } = mintWorkspace(w.deps, 'Beispiel AG', key());
  ok(w.load());
  const elsewhere = getAction('load_exchange_rates').run(w.deps, { workspaceId: other, idempotencyKey: key() });
  assert.equal(elsewhere.error, 'setting_off');
  assert.equal(ok(getAction('describe_rate_feed').run(w.deps, { workspaceId: other })).load.last, null);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM exchange_rate WHERE workspace_id = ?').get(other).n, 0);
});

test('a book not kept in francs takes none of the figures, by itself or by hand, and nobody is asked', () => {
  const w = world({ mode: 'daily' });
  const { workspaceId: euros } = getAction('create_workspace').run(w.deps, { name: 'Beispiel Euro GmbH', baseCurrency: 'EUR', idempotencyKey: key() });
  const inEuros = (name, input) => getAction(name).run(w.deps, { workspaceId: euros, idempotencyKey: key(), ...input });
  ok(inEuros('settings_set', { key: 'fx.rates_load', value: 'daily' }));
  ok(inEuros('settings_set', { key: 'fx.rates_load_currencies', value: 'USD' }));
  assert.equal(inEuros('load_exchange_rates', {}).error, 'rate_feed_in_francs');
  assert.equal(inEuros('import_exchange_rates', { payload: w.feed.answers[''] }).error, 'rate_feed_in_francs');
  assert.equal(ok(inEuros('describe_rate_feed', {})).load.next.reason, 'rate_feed_in_francs');
  assert.deepEqual(w.asked, []);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM exchange_rate WHERE workspace_id = ?').get(euros).n, 0);
});

test('while no method is chosen, the load follows the rates on file and never moves the book to another method', () => {
  const byMonth = (w, method = 'monthly_avg', asOf = '2026-10-01') => ok(w.run('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.93', asOf, method, idempotencyKey: key() }));
  const w = world({ mode: 'daily', currencies: 'EUR', answers: { month: monthly('2026-10', { EUR: '0.935' }) } });
  byMonth(w);
  w.tick(`${TUESDAY}T09:00:00.000Z`);
  assert.deepEqual([w.asked, w.rates()], [['/api/xmlavgmonth'], ['EUR 2026-10-01 0.93 manual']]);
  assert.equal(ok(w.run('get_exchange_rate', { currency: 'EUR', date: TUESDAY })).rate, '0.93');
  const g = world({ mode: 'on_request', currencies: 'EUR' });
  byMonth(g, 'group');
  assert.deepEqual([g.load().error, g.asked], ['rate_series_not_published', []]);
  const both = world({ mode: 'daily', currencies: 'EUR' });
  byMonth(both);
  both.type('EUR', '2026-10-02', '0.95');
  both.tick(`${TUESDAY}T09:00:00.000Z`);
  assert.deepEqual([both.load().error, both.asked, both.loads()], ['fx_method_not_chosen', [], []]);
  // Last year's rates still say it in January, and a bank rate says nothing.
  const old = world({ mode: 'on_request', currencies: 'EUR', answers: { month: monthly('2026-10', { EUR: '0.935' }) } });
  byMonth(old, 'monthly_avg', '2025-11-01');
  ok(old.run('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.91', asOf: '2026-10-01', method: 'bank', idempotencyKey: key() }));
  assert.equal(ok(old.load()).series, 'monthly_avg');
});

test('on the last day of a year with a daily method, a document for the next year does not cost today its rate', () => {
  const w = world({ mode: 'on_request', currencies: 'EUR', answers: { '': daily('2026-12-31', ['2027-01-01'], { EUR: '0.93' }), 20261230: daily('2026-12-30', ['2026-12-31'], { EUR: '0.92' }) } });
  ok(w.run('set_fx_method', { method: 'daily', taxPeriod: '2026' }));
  ok(w.run('set_fx_method', { method: 'monthly_avg', taxPeriod: '2027' }));
  w.clock.current = '2026-12-31T08:00:00.000Z';
  assert.deepEqual(ok(w.load()).validFor, ['2026-12-31']);
  assert.deepEqual(w.rates(), ['EUR 2026-12-31 0.92 rate_api']);
});

test('late December: a document for January writes nothing where January follows another method', () => {
  for (const [method, before] of [['monthly_avg', null], ['monthly_avg', 'daily'], ['group', 'bank']]) {
    const w = world({ mode: 'daily', currencies: 'EUR', answers: { '': daily('2026-12-31', ['2027-01-01', '2027-01-04'], { EUR: '0.95' }), 20261230: daily('2026-12-30', ['2026-12-31'], { EUR: '0.92' }) } });
    const typed = (asOf, rate, m) => ok(w.run('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, method: m, idempotencyKey: key() }));
    if (before !== null) typed('2026-12-28', '0.91', before);
    typed('2027-01-01', '0.90', method);
    w.tick('2026-12-31T09:00:00.000Z');
    assert.equal(ok(w.run('get_exchange_rate', { currency: 'EUR', date: '2027-01-04' })).rate, '0.9', `${method} after ${before}`);
    assert.ok(w.rates().includes('EUR 2026-12-31 0.92 rate_api'), 'today still gets its own');
    assert.equal(w.rates().some((r) => r.includes('2027') && r.includes('rate_api')), false);
    // The year has begun, and still follows its own method.
    w.tick('2027-01-04T09:00:00.000Z');
    assert.equal(w.rates().some((r) => r.includes('2027') && r.includes('rate_api')), false);
  }
});

test('New Year: January gets its rates when it has begun, so a method chosen on the first days still counts', () => {
  const answers = { '': daily('2026-12-31', ['2027-01-01', '2027-01-04'], { EUR: '0.95' }), 20261230: daily('2026-12-30', ['2026-12-31'], { EUR: '0.92' }), month: monthly('2027-01', { EUR: '0.90' }) };
  const w = world({ mode: 'daily', currencies: 'EUR', answers });
  w.tick('2026-12-31T09:00:00.000Z');
  assert.deepEqual(w.rates(), ['EUR 2026-12-31 0.92 rate_api']);
  assert.equal(ok(w.run('describe_rate_feed')).load.last.ok, true);
  // Monday the 4th: the newest document counts for the 5th, the last one of the old year for today (asked for on a holiday, the address answers with it).
  w.feed.answers = { ...answers, '': daily('2027-01-04', ['2027-01-05'], { EUR: '0.96' }), 20270101: answers[''] };
  w.tick('2027-01-04T09:00:00.000Z');
  assert.deepEqual(w.rates().slice(1), ['EUR 2027-01-01 0.95 rate_api', 'EUR 2027-01-04 0.95 rate_api', 'EUR 2027-01-05 0.96 rate_api']);
  const v = world({ mode: 'daily', currencies: 'EUR', answers });
  v.tick('2026-12-31T09:00:00.000Z');
  ok(v.run('set_fx_method', { method: 'monthly_avg', taxPeriod: '2027' }));
  v.tick('2027-01-04T09:00:00.000Z');
  for (const date of ['2027-01-01', '2027-01-05', '2027-01-20']) assert.equal(ok(v.run('get_exchange_rate', { currency: 'EUR', date })).rate, '0.9', date);
});

test('a key somebody used for an import before does not answer for the load', () => {
  const w = world({ mode: 'on_request' });
  for (const k of ['rates-load:x:0', 'x:0']) ok(w.run('import_exchange_rates', { payload: daily('2026-09-01', ['2026-09-02'], { EUR: '0.5' }), idempotencyKey: k }));
  const before = w.rates().length;
  assert.equal(ok(w.load('x')).imported.length, 4);
  assert.equal(w.rates().length, before + 4);
});
