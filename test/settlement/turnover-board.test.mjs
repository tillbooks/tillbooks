// turnover-2, the person's board on the Umsatz page (A42 section 16): its charts, their figures and the bookings behind
// every one. SYNTHETIC BY CONSTRUCTION: every source, customer, id and amount is invented here or drawn by a seeded
// generator.
//
// THE INVARIANT: whatever chart a person builds and whatever value they open, the bookings listed add up to the value,
// to the Rappen, and the turnover is the Erfolgsrechnung's. A non-author confirms these bite.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { importSettlement, setSettlementTemplate, getSettlementTemplate, stateSettlementPair, turnoverSummary } from '../../dist/core/settlement/index.js';
import { computeIncomeStatement } from '../../dist/core/reports/statements.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { prefsGet, prefsSet } from '../../dist/core/customization/prefs.js';
import { handleRest } from '../../dist/api/rest.js';
import { normaliseTurnoverChart, TURNOVER_MEASURE_DEFS, typesOf, groupingsOf } from '../../dist/core/settlement/turnoverSpec.js';
import { maskChart } from '../../dist/core/settlement/turnoverMask.js';
import { periodOfChart } from '../../dist/core/settlement/turnoverChart.js';
import { turnoverBoardGet, turnoverBoardReset, turnoverBoardRestore, turnoverChartAdd, turnoverChartData, turnoverChartRemove, turnoverChartUpdate, turnoverEntriesOf, turnoverStartSet } from '../../dist/core/settlement/turnoverBoard.js';
import { issueInvoice, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, templateKinds, secondWorkspace, must, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const SOURCES = [
  { system: 'Kurswerk', clearing: '1095', revenue: '3400' },
  { system: 'Ladenwerk', clearing: '1000', revenue: '3200' },
];
const PEOPLE = ['Zwirbelina Quastenfux', 'Bruno Beispiel', 'Carla Muster', 'Dario Erfunden', 'Edda Probe', 'Fabio Test', 'Gina Beispiel', 'Hugo Muster', 'Ida Probe'];
const NAMED = /zwirbelina|quastenfux/i;
const WINDOW = { from: '2026-04-01', to: '2026-07-31' };

/** A small repeatable generator (mulberry32), so a red run can be run again. */
function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), of: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p };
}
const pad = (n) => String(n).padStart(2, '0');
const chf = (minor) => (minor / 100).toFixed(2);

/** An invented book: two sources, sales and refunds, fees, invoices, manual bookings on one or two accounts, payouts, a storno. */
function randomBook(seed, { sales = 60 } = {}) {
  const r = random(seed);
  const t = settlementWorld();
  for (const s of SOURCES) must(setSettlementTemplate(t.ctx, { system: s.system, processor: PROCESSOR, clearingAccountId: t.acc(s.clearing), kinds: { ...templateKinds(t), sale: { action: 'book', accountId: t.acc(s.revenue), taxCode: 'UST81' } }, idempotencyKey: `tpl-${s.system}` }));
  // A43 §2c: the two platforms each sell things of their own, neither lists the other's payments.
  const [first, second] = SOURCES.map((s) => ({ system: s.system, processor: PROCESSOR }));
  must(stateSettlementPair(t.ctx, { ...second, answer: 'own', others: [first], idempotencyKey: 'own-sales' }));
  const day = () => `2026-${pad(r.int(1, 7))}-${pad(r.int(1, 28))}`;
  const booked = [];
  for (const s of SOURCES) {
    const events = Array.from({ length: sales }, (_, i) => {
      const back = r.chance(0.12);
      const net = r.int(100, 40000) * (back ? -1 : 1);
      const vat = Math.round(net * 0.081);
      const name = r.of(PEOPLE);
      return { id: `${s.system}:${i}`, kind: back ? 'refund' : 'sale', day: day(), currency: 'CHF', amount: chf(net + vat), net: chf(net), vat: { amount: chf(vat), code: 'P', rate: 8.1 }, counterparty: name, refs: { counterpartyName: name, counterpartyEmail: `${name.split(' ')[0].toLowerCase()}@${name.split(' ')[1].toLowerCase()}.example` } };
    });
    events.push({ id: `${s.system}:fee`, kind: 'processing_fee', day: day(), currency: 'CHF', amount: '-3.24', net: '-3.00', vat: { amount: '-0.24', code: 'P', rate: 8.1 }, refs: {} });
    const rep = must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: s.system, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events }, idempotencyKey: `imp-${s.system}` }));
    booked.push(...rep.events.map((e) => e.entryId).filter(Boolean));
  }
  issueInvoice(t.ctx, { contactId: t.customerId, netMinor: r.int(1000, 90000), key: `inv-${seed}` });
  const post = (key, date, lines) => must(postEntry(t.ctx, { date, source: 'manual', description: `Erfunden ${key}`, idempotencyKey: key, lines: lines.map(([n, side, minor]) => ({ account: t.acc(n), [side]: minor })) }));
  for (let i = 0; i < 6; i += 1) {
    const [a, b] = [r.int(1, 9000), r.int(1, 9000)];
    post(`hand-${i}`, day(), r.chance(0.5) ? [['1020', 'debit', a], ['3200', 'credit', a]] : [['1020', 'debit', a + b], ['3200', 'credit', a], ['3400', 'credit', b]]);
  }
  for (let i = 0; i < 4; i += 1) {
    const x = r.int(100, 50000);
    post(`payout-${i}`, day(), [['1020', 'debit', x], [r.of(['1095', '1000']), 'credit', x]]);
  }
  for (const i of [0, 1]) must(reverseEntry(t.ctx, { entryId: booked[r.int(0, booked.length - 1) - i] ?? booked[i], date: '2026-07-28', reason: 'Storno (erfunden)', idempotencyKey: `rev-${i}` }));
  return { t, r };
}

const depsAs = (t, actor) => ({ store: t.store, clock: t.clock, ids: t.ids, actor });
const callAs = (t, actor, verb, input = {}, workspaceId = t.workspaceId) => /** @type {any} */ (getAction(verb)).run(depsAs(t, actor), { workspaceId, ...input });
const run = (t, verb, input) => must(callAs(t, 'studio', verb, input), verb);
const agent = (t, verb, input = {}) => callAs(t, 'agent', verb, { forPerson: 'studio', ...input });

/** Every booking behind one value, page by page. */
function behind(t, chart, page, at, actor = 'studio') {
  const rows = [];
  for (let offset = 0; ; offset += 200) {
    const res = must(callAs(t, actor, 'turnover_entries', { chart, ...page, ...at, limit: 200, offset, ...(actor === 'agent' ? { forPerson: 'studio' } : {}) }));
    rows.push(...res.rows);
    if (rows.length >= res.count) return { ...res, rows };
  }
}

/** The bookings make the value: their sum, how many they are, or the one by the other. */
function makes(measure, value, res, what) {
  const sum = res.rows.reduce((a, r) => a + r.amountMinor, 0);
  assert.equal(sum, res.totalMinor, `${what}: the rows are the total`);
  assert.equal(new Set(res.rows.map((r) => r.entryId)).size, res.rows.length, `${what}: each booking once`);
  const made = measure === 'sales' ? res.rows.length : measure === 'average' ? (res.rows.length === 0 ? null : Math.round(sum / res.rows.length)) : sum;
  assert.equal(made, value, what);
  assert.equal(res.value, value, what);
}

/** Every value a chart shows, opened. Returns how many there were. */
function checkEvery(t, chart, page, actor = 'studio') {
  const d = must(callAs(t, actor, 'turnover_chart_data', { chart, ...page, ...(actor === 'agent' ? { forPerson: 'studio' } : {}) }), JSON.stringify(chart));
  const what = (x) => `${JSON.stringify(chart)} ${JSON.stringify(page)} ${x}`;
  let n = 0;
  const at = (measure, value, q) => {
    makes(measure, value, behind(t, chart, page, q, actor), what(JSON.stringify(q)));
    n += 1;
  };
  at(d.series[0]?.measure ?? chart.measure, d.total, {});
  for (const s of d.series) {
    at(s.measure, s.total, { series: s.key });
    d.categories.forEach((c, i) => at(s.measure, s.values[i], { series: s.key, key: c.key }));
    if (s.measure !== 'average' && d.categories.length > 0) assert.equal(s.values.reduce((a, v) => a + v, 0), s.total, what(`${s.key}: the parts are the whole`));
  }
  if (d.compare !== null) at(chart.measure, d.previousTotal, { series: 'previous' });
  for (const m of d.trend ?? []) at(chart.measure, m.value, { series: 'trend', key: m.key });
  if (chart.split && chart.split !== 'none') {
    assert.equal(d.series.reduce((a, s) => a + s.total, 0), d.total, what('the parts of the split are the whole'));
    const whole = must(callAs(t, actor, 'turnover_chart_data', { chart: { ...chart, split: 'none', type: 'bar' }, ...page, ...(actor === 'agent' ? { forPerson: 'studio' } : {}) }));
    assert.equal(d.total, whole.total, what('split or not, it is one total'));
  }
  return { d, n };
}

function randomChart(r, choices) {
  const measure = r.of(['turnover', 'sales', 'average', 'payouts']);
  const def = TURNOVER_MEASURE_DEFS.find((x) => x.measure === measure);
  const groupBy = r.of(def.groupings);
  const time = groupBy === 'month' || groupBy === 'quarter';
  const also = groupBy !== 'none' && r.chance(0.25) ? TURNOVER_MEASURE_DEFS.filter((x) => !x.fixed && x.unit === def.unit && x.measure !== measure && x.groupings.includes(groupBy)).slice(0, 1).map((x) => x.measure) : [];
  const dims = ['source', 'account', 'customer'].filter((g) => [def, ...TURNOVER_MEASURE_DEFS.filter((x) => also.includes(x.measure))].every((x) => x.groupings.includes(g)));
  const split = time && also.length === 0 && def.adds && r.chance(0.4) ? r.of(dims) : 'none';
  const base = { measure, also, groupBy, split };
  const type = r.of(typesOf(base));
  const compare = also.length === 0 && split === 'none' && type !== 'donut' ? r.of(['none', 'previous_period', 'previous_year']) : 'none';
  const only = {};
  for (const d of dims) if (r.chance(0.25) && choices[d].length > 0) only[d] = [...new Set([r.of(choices[d]).key, r.of(choices[d]).key])];
  const period = r.of(['page', 'page', 'this_month', 'this_quarter', 'this_year', 'last_12_months', 'last_year']);
  return { ...base, type, compare, only, period, top: r.of([0, 1, 3, 10]), h: r.of([1, 2]) };
}

test('[INVARIANT board-value-equals-bookings] over random invented books and random charts, every value is its bookings', () => {
  let values = 0;
  for (const seed of [11, 222, 3333]) {
    const { t, r } = randomBook(seed, { sales: 40 });
    const { choices } = run(t, 'turnover_chart_data', { chart: { measure: 'turnover' }, from: '2026-01-01', to: '2026-12-31', choices: true });
    assert.ok(choices.customer.length > 5 && choices.source.length > 3, JSON.stringify(choices.source));
    for (let i = 0; i < 70; i += 1) {
      const m = r.int(1, 7);
      const page = r.of([WINDOW, { from: `2026-${pad(m)}-01`, to: `2026-${pad(m)}-28` }, { from: '2026-01-01', to: '2026-12-31' }, { from: `2026-${pad(m)}-10`, to: `2026-0${r.int(m, 9)}-17` }]);
      values += checkEvery(t, randomChart(r, choices), page).n;
    }
  }
  // More customers than a stack has parts: the rest is one part, and with it the parts are the whole.
  const { t } = randomBook(4444);
  const stack = checkEvery(t, { measure: 'turnover', groupBy: 'month', split: 'customer', type: 'stack' }, { from: '2026-01-01', to: '2026-12-31' });
  assert.ok(stack.d.series.some((x) => x.key === 'rest'));
  assert.ok(values > 1500, `only ${values} values were opened`);
});

test('[INVARIANT] the turnover of a chart is the Erfolgsrechnung and the summary, however it is cut', () => {
  const { t } = randomBook(77);
  const oracle = must(computeIncomeStatement(t.ctx, { periodStart: WINDOW.from, periodEnd: WINDOW.to })).sections.find((x) => x.key === 'netto_erloese').subtotalMinor;
  const s = must(turnoverSummary(t.ctx, WINDOW));
  for (const groupBy of ['month', 'quarter', 'source', 'account', 'customer', 'none']) {
    const d = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy }, ...WINDOW });
    assert.equal(d.total, oracle, groupBy);
    assert.equal(d.series[0].values.reduce((a, v) => a + v, 0), oracle, groupBy);
  }
  for (const [measure, value] of [['sales', s.totals.sales.count], ['average', s.totals.sales.averageMinor], ['payouts', s.totals.payouts.amountMinor], ['output_vat', s.totals.outputVat.amountMinor], ['fee_input_vat', s.totals.feeInputVat.amountMinor]]) {
    assert.equal(typeof value, 'number', measure);
    assert.equal(run(t, 'turnover_chart_data', { chart: { measure, ...(measure.includes('vat') ? {} : { groupBy: 'none' }) }, ...WINDOW }).total, value, measure);
  }
  // The average is over the settlement sales alone, count and amount, never the whole turnover with its invoices.
  const { count, netMinor, averageMinor } = s.totals.sales;
  assert.equal(averageMinor, Math.round(netMinor / count));
  assert.notEqual(averageMinor, Math.round(oracle / count));
  const opened = behind(t, { measure: 'average', groupBy: 'none' }, WINDOW, {});
  assert.equal(opened.rows.length, count);
  assert.equal(opened.rows.reduce((a, r) => a + r.amountMinor, 0), netMinor);
  for (const measure of ['sales', 'average']) assert.match(run(t, 'turnover_chart_data', { chart: { measure, groupBy: 'month' }, ...WINDOW }).series[0].label['de-CH'], /aus Abrechnungen/);
  // By hand: a manual booking on two revenue accounts is one booking with a share on each.
  const by = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'account', type: 'table' }, ...WINDOW });
  assert.deepEqual(by.categories.map((c) => c.key).sort(), ['3200', '3400']);
});

test('the period before whole months is as many whole months, and a year back the same ones', () => {
  const { t } = randomBook(5, { sales: 5 });
  const d = (page, compare, groupBy = 'month') => run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy, compare }, ...page });
  const cases = [
    [{ from: '2026-10-01', to: '2026-12-31' }, '2026-07-01', '2026-09-30'],
    [{ from: '2026-03-01', to: '2026-03-31' }, '2026-02-01', '2026-02-28'],
    [{ from: '2026-01-01', to: '2026-12-31' }, '2025-01-01', '2025-12-31'],
    [{ from: '2026-02-01', to: '2026-02-28' }, '2026-01-01', '2026-01-31'],
    [{ from: '2026-03-10', to: '2026-03-19' }, '2026-02-28', '2026-03-09'],
  ];
  for (const [page, from, to] of cases) assert.deepEqual(d(page, 'previous_period').compare, { mode: 'previous_period', from, to });
  assert.deepEqual(d({ from: '2028-02-01', to: '2028-02-29' }, 'previous_year').compare, { mode: 'previous_year', from: '2027-02-01', to: '2027-02-28' });
  const q = d({ from: '2026-10-01', to: '2026-12-31' }, 'previous_period');
  assert.deepEqual(q.categories.map((c) => [c.key, c.previous.key]), [['2026-10', '2026-07'], ['2026-11', '2026-08'], ['2026-12', '2026-09']]);
  assert.deepEqual(d({ from: '2026-10-01', to: '2026-12-31' }, 'none', 'quarter').categories.map((c) => c.label['de-CH']), ['4. Quartal 2026']);
  // Ten days across a month's end stand on two months, the ten before on one: only the total is compared.
  const odd = d({ from: '2026-06-26', to: '2026-07-05' }, 'previous_period');
  assert.deepEqual(odd.series.map((s) => s.role), ['in']);
  assert.equal(typeof odd.previousTotal, 'number');
});

test('a chart of its own period stands around today, whatever the page shows', () => {
  const page = { from: '2020-01-01', to: '2020-01-31' };
  const at = (period, today = '2026-03-31', yearStart = '01-01') => periodOfChart({ period }, page, today, yearStart);
  assert.deepEqual(at('page'), page);
  assert.deepEqual(at('this_month', '2028-02-10'), { from: '2028-02-01', to: '2028-02-29' });
  assert.deepEqual(at('this_quarter'), { from: '2026-01-01', to: '2026-03-31' });
  assert.deepEqual(at('this_year'), { from: '2026-01-01', to: '2026-12-31' });
  assert.deepEqual(at('last_12_months'), { from: '2025-04-01', to: '2026-03-31' });
  assert.deepEqual(at('last_year'), { from: '2025-01-01', to: '2025-12-31' });
  // A year is the business year of the book, a quarter the calendar's.
  assert.deepEqual(at('this_year', '2026-03-31', '09-01'), { from: '2025-09-01', to: '2026-08-31' });
  assert.deepEqual(at('last_year', '2026-09-01', '09-01'), { from: '2025-09-01', to: '2026-08-31' });
  assert.deepEqual(at('this_year', '2027-05-01', '03-01'), { from: '2027-03-01', to: '2028-02-29' });
  assert.deepEqual(at('this_quarter', '2026-09-30', '09-01'), { from: '2026-07-01', to: '2026-09-30' });
  assert.deepEqual(periodOfChart({ period: 'custom', from: '2026-01-05', to: '2026-01-09' }, page, '2026-03-31', '01-01'), { from: '2026-01-05', to: '2026-01-09' });
});

test('a chart is refused by the field that does not fit, and put right where a change left something behind', () => {
  const fallback = { id: 'x', palette: 'geldfluss', origin: 'person' };
  const problem = (given, base) => normaliseTurnoverChart(given, base, fallback).problem;
  const chart = (given, base) => {
    const n = normaliseTurnoverChart(given, base, fallback);
    assert.equal('problem' in n, false, JSON.stringify(n));
    return n.chart;
  };
  for (const [given, field] of [
    [{ measure: 'profit' }, 'measure'], [{ measure: 'turnover', colour: 1 }, 'colour'], [{ measure: 'payouts', groupBy: 'customer' }, 'groupBy'],
    [{ measure: 'turnover', also: ['sales'] }, 'also'], [{ measure: 'average', groupBy: 'month', split: 'source' }, 'split'],
    [{ measure: 'turnover', groupBy: 'month', type: 'donut' }, 'type'], [{ measure: 'turnover', groupBy: 'source', type: 'donut', compare: 'previous_year' }, 'compare'],
    [{ measure: 'turnover', period: 'custom', from: '2026-02-30', to: '2026-03-01' }, 'from'], [{ measure: 'turnover', period: 'custom', from: '2026-03-02', to: '2026-03-01' }, 'to'],
    [{ measure: 'output_vat', title: 'MWST' }, 'title'], [{ measure: 'turnover', w: 13 }, 'w'], [{ measure: 'payouts', only: { customer: ['x'] } }, 'only.customer'], [{ measure: 'turnover', top: -1 }, 'top'],
  ]) assert.equal(problem(given)?.field, field, JSON.stringify(given));
  const base = chart({ measure: 'turnover', groupBy: 'source', type: 'bar', compare: 'previous_year', title: 'Mein Titel', only: { source: ['invoices'] } });
  assert.equal(chart({ type: 'donut' }, base).compare, 'none', 'a ring drops its comparison');
  assert.equal(chart({ measure: 'payouts' }, chart({ measure: 'turnover', groupBy: 'customer' })).groupBy, 'month');
  assert.equal(chart({ groupBy: 'month', split: 'source' }, chart({ measure: 'turnover', groupBy: 'month' })).type, 'stack');
  assert.equal('title' in chart({ title: null }, base), false);
  assert.deepEqual(chart(chart({ type: 'donut' }, base), undefined), { ...base, type: 'donut', compare: 'none' });
  assert.deepEqual(chart(base, chart({ type: 'donut', title: null }, base)), base, 'a whole earlier chart sent back is the earlier chart');
  assert.deepEqual(groupingsOf({ measure: 'turnover', also: ['payouts'] }), ['month', 'quarter', 'source']);
});

test('the board: drafted, changed at once, taken back, and drafted again', () => {
  const { t } = randomBook(9, { sales: 5 });
  const get = () => run(t, 'turnover_board_get');
  const start = get();
  assert.equal(start.starter, true);
  assert.deepEqual(start.charts.map((c) => c.id), ['umsatz', 'mwst', 'vorsteuer', 'verkaeufe', 'auszahlungen', 'zubuchen', 'kunden', 'quellen', 'abrechnungen']);
  assert.equal(start.names.kunden['de-CH'], 'Umsatz nach Kunde');
  for (const p of start.proposals) must(callAs(t, 'studio', 'turnover_chart_data', { chart: p.chart, ...WINDOW }), JSON.stringify(p));

  const changed = run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { groupBy: 'account', type: 'donut' } });
  assert.equal(changed.chart.compare, 'none');
  assert.equal(get().starter, false);
  run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: changed.previous });
  assert.deepEqual(get().charts, start.charts);

  const added = run(t, 'turnover_chart_add', { chart: { measure: 'average' }, position: 2 });
  assert.equal(added.chart.id, 'g1');
  assert.equal(run(t, 'turnover_chart_add', { chart: { measure: 'average' } }).added, false, 'the same chart is not added twice');
  assert.equal(callAs(t, 'studio', 'turnover_chart_add', { chart: { id: 'g1', measure: 'sales' } }).error, 'chart_exists');
  const order = get().charts.map((c) => c.id).reverse();
  run(t, 'turnover_board_arrange', { order, sizes: [{ chartId: 'g1', w: 12, h: 3 }] });
  assert.deepEqual(get().charts.map((c) => c.id), order);
  assert.equal(get().charts.find((c) => c.id === 'g1').w, 12);
  const gone = run(t, 'turnover_chart_remove', { chartId: 'g1' });
  run(t, 'turnover_chart_add', { chart: gone.chart, position: gone.position });
  assert.deepEqual(get().charts.map((c) => c.id), order);

  const before = get().charts;
  const reset = run(t, 'turnover_board_reset');
  assert.deepEqual(get().charts, start.charts);
  run(t, 'turnover_board_restore', { charts: reset.previousCharts });
  assert.deepEqual(get().charts, before, 'undo brings the whole board back after a reset');
  for (const c of before.slice(1)) run(t, 'turnover_chart_remove', { chartId: c.id });
  assert.equal(callAs(t, 'studio', 'turnover_chart_remove', { chartId: before[0].id }).error, 'board_would_be_empty');
});

test('[§H-TENANT] a board and its figures are one book\'s, and one person\'s', () => {
  const { t } = randomBook(13, { sales: 8 });
  const b = secondWorkspace(t);
  run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { title: 'Nur hier' } });
  const other = must(callAs(t, 'studio', 'turnover_board_get', {}, b.workspaceId));
  assert.equal(other.starter, true);
  for (const measure of ['turnover', 'sales', 'payouts', 'output_vat']) {
    const d = must(callAs(t, 'studio', 'turnover_chart_data', { chart: { measure }, ...WINDOW, choices: true }, b.workspaceId));
    assert.equal(d.total, 0, measure);
    assert.deepEqual(d.choices, { source: [], account: [], customer: [] });
  }
  assert.deepEqual(must(callAs(t, 'studio', 'turnover_entries', { chart: { measure: 'turnover' }, ...WINDOW }, b.workspaceId)).rows, []);
  // «Abrechnungen» without a provider lists the bookings of the settlement sources: they add up to those sources.
  const settled = must(callAs(t, 'studio', 'turnover_summary', { ...WINDOW })).bySource.filter((x) => x.kind === 'settlement');
  assert.ok(settled.length > 0);
  const theirs = must(callAs(t, 'studio', 'turnover_entries', { chart: { measure: 'turnover', groupBy: 'none', type: 'number', only: { source: settled.map((x) => x.key) } }, ...WINDOW, limit: 200 }));
  assert.equal(theirs.rows.length, theirs.count);
  // Each says the kind of its event, whatever its sign, and it is the stored one.
  const kinds = new Set(theirs.rows.map((r) => r.eventKind));
  assert.ok(kinds.has('sale') && !kinds.has(null), [...kinds].join());
  assert.equal(theirs.rows.reduce((sum, r) => sum + r.amountMinor, 0), settled.reduce((sum, x) => sum + x.turnoverNetMinor, 0));
  // Every booking says its number in the journal, the one `journal_entry_number` holds for it in this book.
  const numbered = must(callAs(t, 'studio', 'turnover_entries', { chart: { measure: 'turnover' }, ...WINDOW })).rows;
  assert.ok(numbered.length > 0);
  for (const r of numbered) assert.equal(r.number, t.store.db.prepare('SELECT display FROM journal_entry_number WHERE workspace_id = ? AND entry_id = ?').get(t.workspaceId, r.entryId)?.display ?? null);
  assert.ok(numbered.some((r) => r.number !== null));
  // A key of the first book names nothing in the second.
  const key = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'customer' }, from: '2026-01-01', to: '2026-12-31' }).categories.find((c) => c.key.startsWith('contact:')).key;
  const d = must(callAs(t, 'studio', 'turnover_chart_data', { chart: { measure: 'turnover', only: { customer: [key] } }, ...WINDOW }, b.workspaceId));
  assert.equal(JSON.stringify(d).includes('Muster'), false, JSON.stringify(d.filters));
});

test('an agent works on the person\'s board: marked until seen, the person\'s acts refused, explain_permission agrees', () => {
  const { t } = randomBook(17, { sales: 5 });
  assert.equal(callAs(t, 'agent', 'turnover_chart_add', { chart: { measure: 'average' } }).error, 'pref_not_yours', 'an agent names whose board it writes');
  const added = must(agent(t, 'turnover_chart_add', { chart: { measure: 'average', title: 'Ø im Blick', mark: 'changed', origin: 'person' } }));
  assert.deepEqual([added.chart.mark, added.chart.origin], ['new', 'agent']);
  assert.equal('previousCharts' in added, false);
  must(agent(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { type: 'line' } }));
  assert.deepEqual(run(t, 'turnover_board_get').marks, { new: 1, changed: 1 });
  for (const [verb, input] of [['turnover_board_reset', {}], ['turnover_marks_clear', {}], ['turnover_board_restore', { charts: [] }], ['turnover_chart_remove', { chartId: 'kunden' }]]) {
    assert.equal(agent(t, verb, input).error, 'pref_not_yours', verb);
    const x = must(callAs(t, 'agent', 'explain_permission', { verb, input: { forPerson: 'studio', ...input } }));
    assert.equal(x.verdict, 'refuse', JSON.stringify(x));
  }
  assert.equal(agent(t, 'prefs_set', { key: 'turnover.board', value: [] }).ok, false, 'an agent writes the board only through its verbs');
  must(agent(t, 'turnover_chart_remove', { chartId: added.chart.id }));
  run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { type: 'bar' } });
  assert.deepEqual(run(t, 'turnover_board_get').marks, { new: 0, changed: 0 }, 'the person\'s own change is a look');
  must(settingsSet(t.ctx, { key: 'agent.may_set_person_prefs', value: 'off', reason: 'erfunden', idempotencyKey: 'no-prefs' }));
  assert.equal(agent(t, 'turnover_chart_add', { chart: { measure: 'sales' } }).ok, false);
});

/** A board that names the payer everywhere it can: a title, a filter, a list by customer. */
function namedBoard() {
  const { t } = randomBook(21, { sales: 60 });
  const key = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'customer', top: 0 }, from: '2026-01-01', to: '2026-12-31' }).categories.find((c) => NAMED.test(c.label['de-CH'])).key;
  run(t, 'turnover_chart_add', { chart: { id: 'eine', measure: 'turnover', groupBy: 'month', title: 'Zwirbelina im Monat', only: { customer: [key] } } });
  return { t, key };
}

test('who paid stays hidden from an agent: groupings, titles, filters, labels, bookings and the preference itself', () => {
  const { t, key } = namedBoard();
  assert.match(key, NAMED);
  const year = { from: '2026-01-01', to: '2026-12-31' };
  const quiet = (res, what) => {
    must(res, what);
    assert.equal(NAMED.test(JSON.stringify(res)), false, `${what}: ${JSON.stringify(res).match(/.{60}(zwirbelina|quastenfux).{20}/i)?.[0]}`);
    return res;
  };
  const its = quiet(agent(t, 'turnover_board_get'), 'board').charts.find((c) => c.id === 'eine');
  assert.deepEqual(its.hidden, ['title', 'customer']);
  assert.deepEqual(its.only.customer, ['payer:masked'], 'an agent is given no alias');
  assert.equal('title' in its, false);
  quiet(agent(t, 'prefs_get', { key: 'turnover.board' }), 'prefs_get');
  quiet(agent(t, 'prefs_list'), 'prefs_list');
  const own = run(t, 'turnover_chart_data', { chartId: 'eine', ...year });
  const seen = quiet(agent(t, 'turnover_chart_data', { chartId: 'eine', ...year, choices: true }), 'chart');
  assert.deepEqual([seen.total, seen.series], [own.total, own.series], 'the figures are the person\'s');
  quiet(agent(t, 'turnover_entries', { chartId: 'eine', ...year, limit: 200 }), 'entries');
  quiet(agent(t, 'turnover_ask', { chartId: 'eine', question: 'als Linie' }), 'ask');
  quiet(agent(t, 'turnover_chart_update', { chartId: 'eine', changes: { type: 'line' } }), 'update');
  assert.equal(run(t, 'turnover_board_get').charts.find((c) => c.id === 'eine').title, 'Zwirbelina im Monat', 'an agent\'s change keeps what it cannot see');
  for (const by of [{ groupBy: 'customer' }, { groupBy: 'customer', type: 'table' }, { groupBy: 'month', split: 'customer' }]) {
    const chart = { measure: 'turnover', ...by };
    const d = quiet(agent(t, 'turnover_chart_data', { chart, ...year, choices: true }), JSON.stringify(by));
    const parts = by.split ? d.series : d.categories;
    assert.equal(parts.filter((p) => p.key === 'payer:masked').length, 1, 'all payers are one row');
    checkEvery(t, chart, year, 'agent');
  }
  // Shown by the company's own setting, the agent reads what the person reads.
  must(settingsSet(t.ctx, { key: 'settlement.agent_sees_email', value: 'shown', reason: 'erfunden', idempotencyKey: 'show' }));
  assert.match(JSON.stringify(agent(t, 'turnover_board_get')), NAMED);
});

test('an agent can neither guess a hidden customer nor write over one', () => {
  const { t, key } = namedBoard();
  const guess = { measure: 'turnover', groupBy: 'month', only: { customer: [key] } };
  const absent = { ...guess, only: { customer: ['payer:niemand@erfunden.example'] } };
  for (const verb of ['turnover_chart_data', 'turnover_entries', 'turnover_chart_add']) {
    const [a, b] = [guess, absent].map((chart) => agent(t, verb, { chart }));
    assert.equal(a.error, 'invalid_chart', verb);
    assert.equal(a.reason, 'customer_hidden');
    assert.deepEqual(a, b, `${verb}: a right guess and a wrong one are the same answer`);
  }
  assert.equal(agent(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { only: { customer: [key] } } }).reason, 'customer_hidden');
  assert.equal(agent(t, 'turnover_chart_update', { chartId: 'eine', changes: { title: 'Neu' } }).reason, 'hidden_from_you');
  assert.equal(agent(t, 'turnover_chart_update', { chartId: 'eine', changes: { only: null } }).reason, 'hidden_from_you');
  // The same chart asked for without its hidden parts is a new chart, so nothing tells it what the filter was.
  assert.equal(must(agent(t, 'turnover_chart_add', { chart: { measure: 'turnover', groupBy: 'month' } })).added, true);
  // Its own title it reads again, and a person's rename hides it.
  const own = must(agent(t, 'turnover_chart_add', { chart: { measure: 'sales', groupBy: 'source', title: 'Verkäufe je Kanal' } })).chart.id;
  const title = () => agent(t, 'turnover_board_get').charts.find((c) => c.id === own).title;
  assert.equal(title(), 'Verkäufe je Kanal');
  run(t, 'turnover_chart_update', { chartId: own, changes: { title: 'Für Zwirbelina' } });
  assert.equal(title(), undefined);
});

test('a hidden title cannot be guessed: the right words and wrong ones are the same answer', () => {
  const { t } = randomBook(43, { sales: 5 });
  run(t, 'turnover_chart_add', { chart: { id: 'zwei', measure: 'turnover', groupBy: 'month', title: 'Zwirbelina Quastenfux' } });
  const seen = agent(t, 'turnover_board_get').charts.find((c) => c.id === 'zwei');
  assert.deepEqual(seen.hidden, ['title']);
  const { hidden: _h, mark: _m, origin: _o, ...sent } = seen;
  const at = (title) => agent(t, 'turnover_chart_add', { chart: { ...sent, title } });
  assert.equal(at('Zwirbelina Quastenfux').error, 'chart_exists');
  assert.deepEqual(at('Zwirbelina Quastenfux'), at('Bruno Beispiel'));
  // Without an id both are a new chart.
  const { id: _i, ...free } = sent;
  for (const title of ['Zwirbelina Quastenfux', 'Bruno Beispiel']) assert.equal(must(agent(t, 'turnover_chart_add', { chart: { ...free, title } })).added, true, title);
  // The person, who sees the title, still adds nothing twice.
  assert.equal(run(t, 'turnover_chart_add', { chart: { ...sent, title: 'Zwirbelina Quastenfux' } }).added, false);
});

test('without the right to the contacts a filter on one is never widened, guessed or lost: change, take off, undo', () => {
  const { t } = randomBook(47, { sales: 5 });
  const key = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'customer' }, from: '2026-01-01', to: '2026-12-31' }).categories.find((c) => c.key.startsWith('contact:')).key;
  run(t, 'turnover_chart_add', { chart: { id: 'eine', measure: 'turnover', groupBy: 'month', only: { customer: [key] } } });
  const low = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.clock, ids: t.ids, capabilities: { assert: (c) => (c === 'read_master_data' ? { ok: false, error: 'permission_denied' } : { ok: true }) } });
  const stored = () => run(t, 'turnover_board_get').charts.find((c) => c.id === 'eine')?.only;
  const board = () => must(turnoverBoardGet(low)).charts;
  const before = board();
  const [alias] = before.find((c) => c.id === 'eine').only.customer;
  assert.match(alias, /^contact:masked:.{20,}/);

  const other = must(turnoverChartUpdate(low, { chartId: 'umsatz', changes: { type: 'line' } }));
  assert.equal(JSON.stringify(other.previousCharts).includes(key), false, 'the board before is masked like the board now');
  must(turnoverBoardRestore(low, { charts: before }));
  assert.deepEqual(stored(), { customer: [key] }, 'undo of another chart');
  must(turnoverChartUpdate(low, { chartId: 'eine', changes: { only: { customer: [alias], source: ['invoices'] } } }));
  assert.deepEqual(stored(), { customer: [key], source: ['invoices'] }, 'one more filter beside it');
  must(turnoverChartUpdate(low, { chartId: 'eine', changes: { only: null } }));
  assert.equal(stored(), undefined);
  must(turnoverBoardRestore(low, { charts: before }));
  assert.deepEqual(stored(), { customer: [key] }, 'undo of clearing it');
  const gone = must(turnoverChartRemove(low, { chartId: 'eine' }));
  must(turnoverBoardRestore(low, { charts: gone.previousCharts }));
  assert.deepEqual(stored(), { customer: [key] }, 'undo of taking it off');
  must(turnoverChartRemove(low, { chartId: 'eine' }));
  must(turnoverChartAdd(low, { chart: gone.chart, position: gone.position }));
  assert.deepEqual(stored(), { customer: [key] }, 'or adding it back');

  // Restore takes no more than an add: neither a contact by its key nor a masked one nobody knows.
  const guess = (customer) => turnoverBoardRestore(low, { charts: [{ id: 'neu', measure: 'turnover', groupBy: 'month', only: { customer } }] });
  assert.deepEqual([guess([key]).reason, guess(['contact:niemand']).reason, guess(['contact:masked:niemand']).reason], ['customer_hidden', 'customer_hidden', 'customer_hidden']);

  // Beside other keys it stays that contact, whichever of them is added or taken away.
  const customers = (keys) => must(turnoverChartUpdate(low, { chartId: 'eine', changes: { only: { customer: keys } } })) && stored().customer;
  assert.deepEqual(customers([alias, 'none']), [key, 'none']);
  assert.deepEqual(customers([alias]), [key]);
  assert.deepEqual(customers([alias, 'contact:masked']), [key, 'contact:masked'], 'every contact is a choice of its own');
  assert.deepEqual(customers([alias]), [key]);
  // Another contact set in between is another one: undo brings back the one it had.
  run(t, 'turnover_chart_update', { chartId: 'eine', changes: { only: { customer: ['contact:anderer'] } } });
  assert.notEqual(board().find((c) => c.id === 'eine').only.customer[0], alias);
  must(turnoverBoardRestore(low, { charts: before }));
  assert.deepEqual(stored(), { customer: [key] });
  // A copy keeps it too, and the preference reads as the board does.
  const { id: _i, ...copy } = before.find((c) => c.id === 'eine');
  must(turnoverChartAdd(low, { chart: { ...copy, title: 'Kopie' } }));
  assert.deepEqual(run(t, 'turnover_board_get').charts.find((c) => c.title === 'Kopie').only, { customer: [key] });
  assert.deepEqual(must(prefsGet(low, { key: 'turnover.board' })).pref.value.find((c) => c.id === 'eine').only, { customer: [alias] });
  const put = (keys) => prefsSet(low, { key: 'turnover.board', value: [{ id: 'eine', measure: 'turnover', groupBy: 'month', only: { customer: keys } }] });
  assert.equal(put([key]).reason, 'customer_hidden', 'the general door guesses no better');
  const tooBig = prefsSet(low, { key: 'turnover.board', value: Array.from({ length: 400 }, (_, i) => ({ id: `n${i}`, measure: 'turnover', groupBy: 'month', title: 'x'.repeat(80), only: { customer: [alias] } })) });
  assert.equal(tooBig.error, 'invalid_pref_value');
  assert.equal(JSON.stringify(tooBig).includes(key), false, 'a refusal names no hidden contact');
  const set = must(put([alias]));
  assert.equal(JSON.stringify(set).includes(key), false);
  assert.deepEqual(stored(), { customer: [key] });

  // The alias is this person's in this book: an agent, another person and another book are told nothing by it.
  const chart = { id: 'fremd', measure: 'turnover', groupBy: 'month', only: { customer: [alias] } };
  const told = (extra) => turnoverChartAdd(makeContext(t.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.clock, ids: t.ids, capabilities: low.capabilities, ...extra }), { chart });
  assert.equal(told({ actor: 'andere' }).reason, 'customer_hidden');
  const elsewhere = secondWorkspace(t);
  assert.equal(told({ workspaceId: elsewhere.workspaceId ?? elsewhere.ctx.workspaceId }).reason, 'customer_hidden');
  assert.equal(agent(t, 'turnover_chart_add', { chart }).reason, 'customer_hidden');
  assert.equal(agent(t, 'turnover_chart_data', { chart }).reason, 'customer_hidden');
});

/** The seat of another person of the book, with every right but those named. */
const seat = (t, actor, without = []) => makeContext(t.store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: t.ids, capabilities: { assert: (c) => (without.includes(c) ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } });

test('the board everyone starts with: set by who may change the settings, under everybody\'s own arrangement', () => {
  const { t } = randomBook(53, { sales: 5 });
  const anna = seat(t, 'studio');
  const beat = seat(t, 'beat');
  const ids = (ctx) => must(turnoverBoardGet(ctx)).charts.map((c) => c.id);
  const drafted = ids(anna);
  const starts = () => must(turnoverBoardGet(anna)).start;
  assert.deepEqual(starts(), { current: 'till', choices: [] });
  assert.equal(must(turnoverStartSet(anna, { from: 'mine' })).changed, false, 'without an arrangement there is nothing to hand on');

  must(turnoverChartRemove(anna, { chartId: 'kunden' }));
  const first = must(turnoverStartSet(anna, { from: 'mine' }));
  assert.deepEqual([first.changed, first.previous, first.start.current], [true, 'till', first.start.choices[0].id]);
  assert.equal(must(turnoverStartSet(anna, { from: 'mine' })).changed, false, 'the same board again writes nothing');
  assert.deepEqual(ids(beat), drafted.filter((x) => x !== 'kunden'));
  assert.equal(must(turnoverBoardGet(beat)).starter, true);

  // Later changes of hers do not follow, and his own arrangement stays when the start changes.
  must(turnoverChartRemove(anna, { chartId: 'quellen' }));
  assert.ok(ids(beat).includes('quellen'));
  must(turnoverChartRemove(beat, { chartId: 'mwst' }));
  const his = ids(beat);
  const second = must(turnoverStartSet(anna, { from: 'mine' }));
  assert.equal(second.previous, first.start.current);
  assert.deepEqual(ids(beat), his);
  // «Zurück auf Standard» goes to the company's board, undo to his own.
  const reset = must(turnoverBoardReset(beat));
  assert.deepEqual(ids(beat), drafted.filter((x) => !['kunden', 'quellen'].includes(x)));
  must(turnoverBoardRestore(beat, { charts: reset.previousCharts }));
  assert.deepEqual(ids(beat), his);
  must(turnoverBoardReset(beat));

  // `previous` undoes; the drafted board comes back; each arrangement is offered once.
  must(turnoverStartSet(anna, { from: second.previous }));
  assert.ok(ids(beat).includes('quellen'));
  assert.equal(starts().choices.length, 2);
  must(turnoverStartSet(anna, { from: 'till' }));
  assert.deepEqual(ids(beat), drafted);
  assert.equal(starts().current, 'till');
  assert.equal(turnoverStartSet(anna, { from: 'gibtsnicht' }).error, 'start_not_found');
  assert.equal(turnoverStartSet(anna, {}).error, 'invalid_input');

  // Every change is kept: four rows, unchangeable.
  const rows = t.store.db.prepare('SELECT id FROM turnover_start WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId);
  assert.equal(rows.length, 4);
  assert.throws(() => t.store.db.prepare('UPDATE turnover_start SET actor = ?').run('x'), /append-only/);
  assert.throws(() => t.store.db.prepare('DELETE FROM turnover_start').run(), /append-only/);
});

test('[§H-TENANT] the start is one book\'s; without manage_settings, and for an agent, it is refused', () => {
  const { t } = randomBook(59, { sales: 3 });
  const b = secondWorkspace(t);
  run(t, 'turnover_chart_remove', { chartId: 'kunden' });
  const set = run(t, 'turnover_start_set', { from: 'mine' });
  const audited = t.store.db.prepare("SELECT entity_id AS id, action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'turnover_start'").all(t.workspaceId);
  assert.deepEqual(audited.map((r) => ({ ...r })), [{ id: set.start.current, action: 'create', actor: 'studio' }], 'who set it stands in the audit');
  assert.equal(must(callAs(t, 'studio', 'turnover_board_get', {}, b.workspaceId)).charts.some((c) => c.id === 'kunden'), true);
  assert.equal(callAs(t, 'studio', 'turnover_start_set', { from: set.start.current }, b.workspaceId).error, 'start_not_found');
  assert.equal(turnoverStartSet(seat(t, 'studio', ['manage_settings']), { from: 'till' }).error, 'permission_denied');
  assert.equal(callAs(t, 'agent', 'turnover_start_set', { from: 'till' }).error, 'human_only');
  assert.equal(must(callAs(t, 'agent', 'explain_permission', { verb: 'turnover_start_set', input: { from: 'till' } })).verdict, 'refuse');
  assert.equal(run(t, 'turnover_board_get').start.current, set.start.current);
});

test('the start names nobody to who may not see them: titles and filters, on the page and after a change of one\'s own', () => {
  const { t, key } = namedBoard();
  const contact = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'customer', top: 0 }, from: '2026-01-01', to: '2026-12-31' }).categories.find((c) => c.key.startsWith('contact:')).key;
  run(t, 'turnover_chart_add', { chart: { id: 'kontakt', measure: 'turnover', groupBy: 'month', title: 'Bruno Beispiel im Monat', only: { customer: [contact] } } });
  run(t, 'turnover_start_set', { from: 'mine' });
  run(t, 'turnover_board_reset');

  const low = seat(t, 'studio', ['read_master_data']);
  const board = must(turnoverBoardGet(low));
  assert.equal(JSON.stringify(board).includes(contact), false);
  assert.doesNotMatch(JSON.stringify(board), /Bruno Beispiel/);
  // The change stores the start as their own: the other person's words are not in it, the filter still is.
  must(turnoverChartUpdate(low, { chartId: 'umsatz', changes: { type: 'line' } }));
  assert.doesNotMatch(JSON.stringify(run(t, 'turnover_board_get')), /Bruno Beispiel/);
  assert.deepEqual(run(t, 'turnover_board_get').charts.find((c) => c.only?.customer?.includes(contact))?.only, { customer: [contact] });
  run(t, 'turnover_board_reset');

  for (const text of [agent(t, 'turnover_board_get'), callAs(t, 'agent', 'turnover_board_get'), agent(t, 'prefs_get', { key: 'turnover.board' }), agent(t, 'turnover_chart_data', { chartId: run(t, 'turnover_board_get').charts.find((c) => c.title === 'Zwirbelina im Monat').id })].map((x) => JSON.stringify(x))) {
    assert.doesNotMatch(text, NAMED);
    assert.equal(text.includes(key), false);
  }
  // An agent's change for the person keeps the title it was not shown.
  must(agent(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { type: 'line' } }));
  assert.ok(run(t, 'turnover_board_get').charts.some((c) => c.title === 'Zwirbelina im Monat'));
});

test('a title an agent wrote may name a contact: it stays with who may see the contacts, also when an agent works for one who may not', () => {
  const { t } = randomBook(61, { sales: 5 });
  must(agent(t, 'turnover_chart_add', { chart: { id: 'bruno-beispiel', measure: 'turnover', groupBy: 'month', title: 'Bruno Beispiel pro Monat' } }));
  run(t, 'turnover_start_set', { from: 'mine' });
  run(t, 'turnover_board_reset');
  const start = run(t, 'turnover_board_get');
  assert.equal(start.charts[0].title, 'Bruno Beispiel pro Monat', 'who may see the contacts reads it');
  assert.equal(start.charts[0].mark, undefined, 'the agent\'s mark was for the one person');
  assert.equal(start.charts[0].id, 'g1', 'an id is the adder\'s words, too');
  assert.doesNotMatch(JSON.stringify(must(turnoverBoardGet(seat(t, 'studio', ['read_master_data'])))), /bruno|beispiel/i);

  // A second person of the book who may read the books and nothing else; an agent changes their board.
  const db = t.store.db;
  const role = must(callAs(t, 'studio', 'define_role', { name: 'Nur Bücher', capabilities: ['read_books'], idempotencyKey: 'st-role' }), 'define_role');
  const member = must(callAs(t, 'studio', 'invite_member', { email: 'edda@probe.example', role: role.roleId ?? role.role?.id ?? role.id, idempotencyKey: 'st-inv' }), 'invite_member');
  const seated = must(getAction('accept_invite').run({ ...depsAs(t, 'edda'), actor: 'served:unknown', subject: 'edda@probe.example', identitySource: 'served_subject' }, { token: member.token }), 'accept_invite');
  const edda = db.prepare("SELECT u.actor_id AS a FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id NOT IN ('studio', 'agent')").get(t.workspaceId).a;
  assert.ok(seated);
  must(callAs(t, 'agent', 'turnover_chart_update', { forPerson: edda, chartId: 'umsatz', changes: { type: 'line' } }));
  const stored = db.prepare("SELECT value_json AS v FROM person_workspace_pref WHERE actor = ? AND key = 'turnover.board'").get(edda).v;
  assert.doesNotMatch(stored, /bruno|beispiel/i);
});

test('erasing a contact takes the titles that name them off every board, the starts included', () => {
  const { t } = randomBook(67, { sales: 5 });
  const contact = must(callAs(t, 'studio', 'create_contact', { name: 'Bruno Beispiel', kind: 'person', partyRole: 'customer', idempotencyKey: 'st-contact' }), 'create_contact');
  // The same words in another book of the installation are another company's: they stay, byte for byte.
  const other = secondWorkspace(t).workspaceId;
  must(callAs(t, 'studio', 'turnover_chart_add', { chart: { id: 'bruno-beispiel', measure: 'turnover', title: 'Bruno Beispiel im Monat' } }, other));
  must(callAs(t, 'studio', 'turnover_start_set', { from: 'mine' }, other));
  const rowsOf = (ws) => JSON.stringify([t.store.db.prepare('SELECT * FROM turnover_start WHERE workspace_id = ?').all(ws), t.store.db.prepare("SELECT * FROM person_workspace_pref WHERE workspace_id = ? AND key = 'turnover.board'").all(ws)]);
  const theirs = rowsOf(other);
  run(t, 'turnover_chart_add', { chart: { id: 'bruno-beispiel', measure: 'turnover', groupBy: 'month', title: 'Bruno Beispiel im Monat' } });
  run(t, 'turnover_chart_add', { chart: { id: 'andere', measure: 'sales', groupBy: 'month', title: 'Verkäufe im Blick' } });
  // The new name of an id is a free one: no chart stands in the place of another.
  for (const id of ['g1', 'bruno-beispiel-2', 'g2']) run(t, 'turnover_chart_add', { chart: { id, measure: 'sales', groupBy: 'quarter' } });
  const titled = () => run(t, 'turnover_board_get').charts.map((c) => [c.measure, c.groupBy, c.title ?? null]);
  const charts = titled().map(([m, g, title]) => [m, g, /bruno/i.test(title ?? '') ? null : title]);
  run(t, 'turnover_start_set', { from: 'mine' });
  must(callAs(t, 'studio', 'contacts_anonymise', { contactId: contact.contact.id, reason: 'erfunden', idempotencyKey: 'st-erase' }), 'contacts_anonymise');
  const all = rowsOf(t.workspaceId);
  assert.deepEqual(titled(), charts, 'every chart is still there, in its place');
  assert.equal(rowsOf(other), theirs, '[§H-TENANT] the other book is untouched');
  assert.doesNotMatch(all, /bruno/i);
  assert.equal(all.split('Verkäufe im Blick').length, 3, 'other titles stay');
  assert.throws(() => t.store.db.prepare('UPDATE turnover_start SET actor = ?').run('x'), /append-only/);
});

test('a filter on a contact merged into another shows that other: on one\'s own board, on the start and in a chart sent along', () => {
  const { t } = randomBook(71, { sales: 5 });
  const page = { from: '2026-01-01', to: '2026-12-31' };
  const old = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'customer' }, ...page }).categories.find((c) => c.key.startsWith('contact:')).key;
  const chart = { measure: 'turnover', groupBy: 'month', only: { customer: [old] } };
  run(t, 'turnover_chart_add', { chart: { id: 'eine', ...chart } });
  const start = run(t, 'turnover_start_set', { from: 'mine' });
  const total = run(t, 'turnover_chart_data', { chartId: 'eine', ...page }).total;
  assert.notEqual(total, 0);
  // Twice over: into one, and that one into the next.
  let from = old.slice('contact:'.length);
  for (const name of ['Erste Probe AG', 'Zweite Probe AG']) {
    const into = must(callAs(t, 'studio', 'create_contact', { name, partyRole: 'customer', idempotencyKey: `mg-${name}` })).contact.id;
    must(callAs(t, 'studio', 'contacts_merge', { sourceId: from, targetId: into, idempotencyKey: `mg-${name}-in` }), 'contacts_merge');
    from = into;
  }
  const holds = (what, ref) => {
    const d = run(t, 'turnover_chart_data', { ...ref, ...page });
    assert.equal(d.total, total, what);
    assert.deepEqual(d.chart.only, { customer: [`contact:${from}`] }, what);
    assert.match(JSON.stringify(d.filters), /Zweite Probe AG/, what);
    const c = d.categories.find((_, i) => d.series[0].values[i] !== 0);
    const rows = behind(t, d.chart, page, { key: c.key }).rows;
    assert.equal(rows.reduce((s, r) => s + r.amountMinor, 0), d.series[0].values[d.categories.indexOf(c)], what);
  };
  holds('own board', { chartId: 'eine' });
  holds('sent along', { chart });
  holds('both keys are one contact', { chart: { ...chart, only: { customer: [old, `contact:${from}`] } } });
  // The bookings of a figure of the summary follow it too, and another book's contact is followed nowhere.
  const figure = run(t, 'turnover_entries', { figure: 'turnover', customer: old, ...page, limit: 200 });
  assert.deepEqual([figure.totalMinor, figure.count], [total, run(t, 'turnover_entries', { figure: 'turnover', customer: `contact:${from}`, ...page }).count]);
  const other = secondWorkspace(t).workspaceId;
  assert.deepEqual(must(callAs(t, 'studio', 'turnover_chart_data', { chart, ...page }, other)).chart.only, { customer: [old] }, '[§H-TENANT]');
  run(t, 'turnover_board_reset');
  assert.equal(run(t, 'turnover_board_get').start.current, start.start.current);
  holds('the start', { chartId: run(t, 'turnover_board_get').charts.find((c) => c.only !== undefined).id });
});

/** The feed of a source again, with these sales in June (invented). */
const juneSales = (t, key, people) =>
  must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: 'Kurswerk', processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: people.map(([name, email, day], i) => ({ id: `${key}:${i}`, kind: 'sale', day, currency: 'CHF', amount: '108.10', net: '100.00', vat: { amount: '8.10', code: 'P', rate: 8.1 }, counterparty: name, refs: { counterpartyName: name, ...(email === null ? {} : { counterpartyEmail: email }) } })) }, idempotencyKey: key }));
/** A source's clearing account, set on a day (by default the test's one day). */
// A change of the account counts from that day (A42 section 18); without a day the source is new, or the account stays.
const setClearing = (t, s, number, key, day, from = day) => {
  const ctx = day === undefined ? t.ctx : Object.create(t.ctx, { clock: { value: fixedClock(`${day}T10:00:00.000Z`) } });
  const [was] = must(getSettlementTemplate(ctx, { system: s.system, processor: PROCESSOR })).templates;
  const changes = was !== undefined && was.clearingDays.at(-1).accountNumber !== number;
  return must(setSettlementTemplate(ctx, { system: s.system, processor: PROCESSOR, clearingAccountId: t.acc(number), ...(changes || from !== day ? { clearingFrom: from } : {}), kinds: { ...templateKinds(t), sale: { action: 'book', accountId: t.acc(s.revenue), taxCode: 'UST81' } }, idempotencyKey: key }));
};

test('no letter case and no space gets a hidden customer past the masking, at any door', () => {
  const { t, key } = namedBoard();
  const contact = `contact:${t.customerId}`;
  const page = { from: '2026-01-01', to: '2026-12-31' };
  const spelt = (k) => [k.toUpperCase(), k[0].toUpperCase() + k.slice(1), ` ${k}`, `\t${k} `, k.replace(/^[a-z]+/, (p) => p.toUpperCase())];
  const seats = [['agent', (verb, input) => agent(t, verb, input), key]];
  const blind = seat(t, 'studio', ['read_master_data']);
  const direct = { turnover_chart_data: turnoverChartData, turnover_entries: turnoverEntriesOf, turnover_chart_add: turnoverChartAdd, turnover_chart_update: turnoverChartUpdate };
  seats.push(['person without contacts', (verb, input) => direct[verb](blind, input), contact]);
  for (const [who, call, k] of seats) {
    for (const s of [k, ...spelt(k)]) {
      const chart = { measure: 'turnover', groupBy: 'none', only: { customer: [s] } };
      for (const [verb, input] of [['turnover_chart_data', { chart, ...page }], ['turnover_entries', { chart, ...page }], ['turnover_chart_add', { chart }], ['turnover_chart_update', { chartId: 'umsatz', changes: { only: { customer: [s] } } }]]) {
        const r = call(verb, input);
        assert.deepEqual([r.ok, r.reason], [false, 'customer_hidden'], `${who} ${verb} ${JSON.stringify(s)}`);
      }
    }
  }
  // Who may see them has every spelling read as the one key.
  const whole = run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'none', only: { customer: [key] } }, ...page }).total;
  for (const s of spelt(key)) assert.equal(run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'none', only: { customer: [s] } }, ...page }).total, whole, s);
});

test('a figure says what it leaves out: nothing booked, the same name under another key, a shared and a moved clearing account', () => {
  const { t } = randomBook(83, { sales: 5 });
  const page = { from: '2026-01-01', to: '2026-12-31' };
  const read = (chart, over = page, actor = 'studio') => must(callAs(t, actor, 'turnover_chart_data', { chart: { groupBy: 'none', ...chart }, ...over }));
  const codes = (d) => (d.notes ?? []).map((n) => n.code);

  // Without a filter, and with one that is met, nothing is said.
  assert.deepEqual([codes(read({ measure: 'turnover' })), codes(read({ measure: 'turnover', only: { source: ['invoices'] } }))], [[], []]);
  // A key is read in any case; one nothing is booked under says so, beside one that is.
  const source = `settlement:kurswerk:${PROCESSOR.toLowerCase()}`;
  const kurs = read({ measure: 'turnover', only: { source: [source] } }).total;
  const loud = read({ measure: 'turnover', only: { source: [`settlement:Kurswerk:${PROCESSOR}`, 'settlement:gibtsnicht:nie'] } });
  assert.deepEqual([loud.total, loud.notes.map((n) => [n.code, n.dimension, n.key])], [kurs, [['nothing_booked', 'source', 'settlement:gibtsnicht:nie']]]);
  assert.equal(run(t, 'turnover_entries', { figure: 'turnover', source: `settlement:Kurswerk:${PROCESSOR}`, ...page }).totalMinor, kurs);
  assert.deepEqual(codes(read({ measure: 'turnover', only: { customer: ['contact:gibtsnicht'] } })), ['nothing_booked']);

  // The source starts to send an e-mail: the filter on the name keeps its own bookings and names the others.
  juneSales(t, 'mail', [['Aro Quastix', null, '2026-05-04'], ['Aro Quastix', 'aro@erfunden.example', '2026-06-04'], ['Aro Quastix', 'neu@erfunden.example', '2026-06-05'], ['Bela Quastix', 'bela@erfunden.example', '2026-06-06']]);
  const aro = { measure: 'turnover', only: { customer: ['payer:Aro Quastix'] } };
  const year = read(aro);
  assert.deepEqual([year.total, year.notes.map((n) => [n.code, n.others.map((o) => o.key)])], [10000, [['also_called', ['payer:aro@erfunden.example', 'payer:neu@erfunden.example']]]]);
  const june = read(aro, { from: '2026-06-01', to: '2026-06-30' });
  assert.deepEqual([june.total, codes(june)], [0, ['nothing_booked', 'also_called']]);
  assert.deepEqual(read({ measure: 'turnover', only: { customer: ['payer:aro@erfunden.example'] } }).notes.map((n) => n.others.map((o) => o.key)), [['payer:aro quastix', 'payer:neu@erfunden.example']]);
  const all = { measure: 'turnover', only: { customer: ['payer:aro quastix', 'payer:aro@erfunden.example', 'payer:neu@erfunden.example'] } };
  assert.deepEqual([read(all).total, codes(read(all))], [30000, []]);
  // Two filters that each have bookings and share none.
  assert.deepEqual(codes(read({ measure: 'turnover', only: { customer: ['payer:bela@erfunden.example'], source: ['invoices'] } })), ['nothing_together']);
  // Another source is not what this chart asks about.
  assert.deepEqual(codes(read({ ...aro, only: { ...aro.only, source: ['invoices'] } })), ['nothing_together']);
  // An agent reads that something is left out, never who.
  run(t, 'turnover_chart_add', { chart: { id: 'aro', groupBy: 'none', ...aro } });
  const told = must(callAs(t, 'agent', 'turnover_chart_data', { chartId: 'aro', ...page, forPerson: 'studio' }));
  assert.deepEqual([told.total, told.notes.map((n) => [n.code, n.key, n.others])], [10000, [['also_called', 'payer:masked', []]]]);
  assert.doesNotMatch(JSON.stringify(told), /quastix|aro@|neu@/i);

  // Two sources on one clearing account: no payout is known to be one's own.
  const paid = { measure: 'payouts', only: { source: [source] } };
  const late = 3000;
  must(postEntry(t.ctx, { date: '2026-07-25', source: 'manual', description: 'Erfunden', idempotencyKey: 'late', lines: [{ account: t.acc('1020'), debit: late }, { account: t.acc('1095'), credit: late }] }));
  const before = read(paid);
  const earlier = read(paid, { from: '2026-01-01', to: '2026-07-18' }).total;
  assert.ok(before.total >= earlier + late && before.notes === undefined);
  const whole = read({ measure: 'payouts' }).total;
  setClearing(t, SOURCES[1], '1095', 'shared', '2026-07-20');
  const shared = read(paid);
  assert.deepEqual([shared.total, shared.notes.map((n) => [n.code, n.account ?? n.accounts, n.others?.map((o) => o.key)])], [earlier, [['clearing_shared', '1095', [`settlement:ladenwerk:${PROCESSOR.toLowerCase()}`]]]]);
  // The account the payouts left before was theirs on that day, so the figure keeps them.
  assert.deepEqual([read({ measure: 'payouts' }).total, read({ measure: 'payouts' }).notes], [whole, undefined]);
  // Told from a day before those payouts, the account is nobody's then: the figure says it is without them, and how much.
  setClearing(t, SOURCES[1], '1095', 'too early', '2026-07-20', '2026-01-01');
  const without = read({ measure: 'payouts' });
  assert.deepEqual([without.total < whole, without.notes], [true, [{ code: 'clearing_moved', accounts: [{ number: '1000', amountMinor: whole - without.total }], confirm: [] }]]);
  assert.deepEqual(codes(read({ measure: 'payouts' }, { from: '2025-01-01', to: '2025-12-31' })), []);
  // The same where the payouts stand beside the turnover, in the period before and in the months of a line.
  const besides = { measure: 'turnover', groupBy: 'source', also: ['payouts'] };
  assert.deepEqual(codes(read({ ...besides, only: { source: [source] } })), ['clearing_shared']);
  assert.deepEqual(codes(read(besides)), ['clearing_moved']);
  const august = { from: '2026-08-01', to: '2026-08-31' };
  assert.deepEqual(codes(read({ measure: 'payouts' }, august)), []);
  assert.deepEqual(codes(read({ measure: 'payouts', h: 2, type: 'number' }, august)), ['clearing_moved']);
  assert.deepEqual(codes(read({ measure: 'payouts', compare: 'previous_year' }, { from: '2027-01-01', to: '2027-12-31' })), ['clearing_moved']);
  // No payout in the period, nothing to assign.
  assert.deepEqual(codes(read(paid, { from: '2025-01-01', to: '2025-12-31' })), ['nothing_booked']);
  setClearing(t, SOURCES[1], '1000', 'back', '2026-07-20', 'beginning');
  assert.deepEqual([read({ measure: 'payouts' }).total, codes(read({ measure: 'payouts' })), read(paid).total], [whole, [], before.total]);
});

test('a payout is its source\'s by the clearing account of its day, and open where two come into question', () => {
  const own = (s) => `settlement:${s.system.toLowerCase()}:${PROCESSOR.toLowerCase()}`;
  const [kurs, laden] = SOURCES;
  const page = { from: '2026-01-01', to: '2026-12-31' };
  const world = (a, b) => {
    const t = settlementWorld();
    setClearing(t, kurs, a, 'k', '2026-07-01');
    setClearing(t, laden, b, 'l', '2026-07-01');
    const pay = (date, ...lines) => must(postEntry(t.ctx, { date, source: 'manual', description: 'Erfunden', idempotencyKey: `${date}-${lines}`, lines: [{ account: t.acc('1020'), debit: lines.reduce((x, [, m]) => x + m, 0) }, ...lines.map(([n, m]) => ({ account: t.acc(n), credit: m }))] }));
    const of = (s) => {
      const d = run(t, 'turnover_chart_data', { chart: { measure: 'payouts', groupBy: 'none', only: { source: [own(s)] } }, ...page });
      const rows = behind(t, d.chart, page, {}).rows;
      assert.equal(rows.reduce((x, r) => x + r.amountMinor, 0), d.total);
      return [d.total, (d.notes ?? []).map((n) => n.code)];
    };
    return { t, pay, of };
  };
  // Shared, then parted: the past stays open for both, what comes after is the one's who kept the account.
  const parted = world('1095', '1095');
  parted.pay('2026-05-05', ['1095', 5000]);
  parted.pay('2026-05-06', ['1095', 3000]);
  setClearing(parted.t, laden, '1000', 'part', '2026-07-19');
  assert.deepEqual([parted.of(kurs), parted.of(laden)], [[0, ['clearing_shared']], [0, ['clearing_shared']]]);
  parted.pay('2026-08-05', ['1095', 700]);
  parted.pay('2026-08-06', ['1000', 900]);
  assert.deepEqual([parted.of(kurs), parted.of(laden)], [[700, ['clearing_shared']], [900, ['clearing_shared']]]);
  // Swapped: each keeps its past.
  const swapped = world('1095', '1000');
  swapped.pay('2026-05-05', ['1095', 5000]);
  swapped.pay('2026-05-06', ['1000', 3000]);
  setClearing(swapped.t, kurs, '1000', 'k2', '2026-07-19');
  setClearing(swapped.t, laden, '1095', 'l2', '2026-07-19');
  swapped.pay('2026-08-05', ['1095', 700]);
  // Taken back after the swap, a payout and its reversal still stand together, and so does the reversal of that one.
  const may = swapped.pay('2026-05-07', ['1095', 1000]);
  const storno = must(reverseEntry(swapped.t.ctx, { entryId: may.entryId, date: '2026-07-25', reason: 'Storno (erfunden)', idempotencyKey: 'st' }));
  assert.deepEqual([swapped.of(kurs), swapped.of(laden)], [[5000, []], [3700, []]]);
  must(reverseEntry(swapped.t.ctx, { entryId: storno.reversalId, date: '2026-07-26', reason: 'Storno (erfunden)', idempotencyKey: 'st2' }));
  assert.deepEqual([swapped.of(kurs), swapped.of(laden)], [[6000, []], [3700, []]]);
  // One booking that leaves the accounts of both.
  swapped.pay('2026-08-07', ['1095', 20], ['1000', 30]);
  assert.deepEqual([swapped.of(kurs), swapped.of(laden)], [[6000, ['clearing_shared']], [3700, ['clearing_shared']]]);
  // The sales of June were booked to the account, and its day was corrected later: they count beside what is told.
  const corrected = world('1000', '1095');
  corrected.pay('2026-06-20', ['1095', 5000]);
  corrected.pay('2026-04-20', ['1095', 400]);
  setClearing(corrected.t, kurs, '1095', 'right', '2026-07-19');
  assert.deepEqual(corrected.of(laden), [5400, []]);
  setClearing(corrected.t, kurs, '1095', 'june', '2026-07-19', '2026-06-01');
  juneSales(corrected.t, 'june', [['Aro Quastix', null, '2026-06-05']]);
  setClearing(corrected.t, kurs, '1095', 'july', '2026-07-20', '2026-07-19');
  assert.deepEqual([corrected.of(kurs), corrected.of(laden)], [[0, ['clearing_shared']], [400, ['clearing_shared']]]);
  // Open for the sales before it, taken back long after them: the reversal stays open too, and the one figure is unmoved.
  const open = corrected.pay('2026-06-21', ['1095', 600]);
  must(reverseEntry(corrected.t.ctx, { entryId: open.entryId, date: '2026-09-25', reason: 'Storno (erfunden)', idempotencyKey: 'late-st' }));
  assert.deepEqual([corrected.of(kurs), corrected.of(laden)], [[0, ['clearing_shared']], [400, ['clearing_shared']]]);
  // A slip corrected from the beginning leaves no trace: both have the account, for the days before as well.
  const slip = world('1000', '1095');
  setClearing(slip.t, kurs, '1095', 'at-once', '2026-07-01', 'beginning');
  slip.pay('2026-05-05', ['1095', 5000]);
  assert.deepEqual([slip.of(kurs), slip.of(laden)], [[0, ['clearing_shared']], [0, ['clearing_shared']]]);
  // A payout the feed itself booked is its source's, whoever shares the account.
  const fed = world('1095', '1095');
  must(setSettlementTemplate(fed.t.ctx, { system: kurs.system, processor: PROCESSOR, clearingAccountId: fed.t.acc('1095'), kinds: { ...templateKinds(fed.t), bank_payout: { action: 'book', accountId: fed.t.acc('1020'), taxCode: null } }, idempotencyKey: 'feeds' }));
  must(importSettlement(fed.t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: kurs.system, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: [{ id: 'po', kind: 'bank_payout', day: '2026-06-08', currency: 'CHF', amount: '-50.00', net: '-50.00', vat: null, refs: {} }] }, idempotencyKey: 'po' }));
  assert.deepEqual([fed.of(kurs), fed.of(laden)], [[5000, []], [0, ['nothing_booked']]]);
});

test('an account that was a clearing account once and pays expenses now is no missing payout', () => {
  const { t } = randomBook(89, { sales: 3 });
  const pay = (key, date, lines) => must(postEntry(t.ctx, { date, source: 'manual', description: 'Erfunden', idempotencyKey: key, lines: lines.map(([n, side, minor]) => ({ account: t.acc(n), [side]: minor })) }));
  setClearing(t, SOURCES[1], '1095', 'moved', '2026-08-01');
  const read = (from, to, only) => (run(t, 'turnover_chart_data', { chart: { measure: 'payouts', groupBy: 'none', ...(only === undefined ? {} : { only }) }, from, to }).notes ?? []).map((n) => n.code);
  pay('kasse', '2026-09-03', [['6500', 'debit', 1200], ['1000', 'credit', 1200]]);
  assert.deepEqual(read('2026-09-01', '2026-09-30'), [], 'an expense paid from it');
  pay('bank', '2026-10-03', [['1020', 'debit', 5000], ['1000', 'credit', 5000]]);
  assert.deepEqual(read('2026-10-01', '2026-10-31'), ['clearing_moved'], 'a payout still booked to it');
  assert.deepEqual(read('2026-10-01', '2026-10-31', { source: [`settlement:ladenwerk:${PROCESSOR.toLowerCase()}`] }), ['nothing_booked', 'clearing_moved']);
  assert.deepEqual(read('2026-10-01', '2026-10-31', { source: ['invoices'] }), ['nothing_booked'], 'never an account of this source');
});

test('an agent that may not see the contacts reads no title a contact may stand in, whoever wrote it', () => {
  const chart = { id: 'g1', title: 'Bruno Beispiel pro Monat', titleSafe: true };
  assert.deepEqual(maskChart(chart, { payers: false, contacts: false, titles: false }), { id: 'g1', titleSafe: true, hidden: ['title'] });
  assert.equal(maskChart(chart, { payers: false, contacts: true, titles: false }).title, chart.title);
});

test('restore takes what an add takes, and never an empty or doubled board', () => {
  const { t } = randomBook(53, { sales: 5 });
  const start = run(t, 'turnover_board_get').charts;
  assert.equal(callAs(t, 'studio', 'turnover_board_restore', { charts: [start[0], start[0]] }).error, 'chart_exists');
  t.store.db.prepare("UPDATE workspace SET vat_method = 'saldo' WHERE id = ?").run(t.workspaceId);
  assert.equal(run(t, 'turnover_board_get').charts.some((c) => c.measure === 'fee_input_vat'), false);
  assert.equal(callAs(t, 'studio', 'turnover_board_restore', { charts: [{ id: 'fee2', measure: 'fee_input_vat' }] }).error, 'board_would_be_empty');
  const changed = run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { type: 'line' } });
  run(t, 'turnover_board_restore', { charts: changed.previousCharts });
  t.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv' WHERE id = ?").run(t.workspaceId);
  assert.deepEqual(run(t, 'turnover_board_get').charts.map((c) => c.id), start.map((c) => c.id), 'what the book had no figure for comes back in its place');

  // Undo of «Zurück auf Standard» is exact, a full board and a card this book has no figure for included.
  const method = (m) => t.store.db.prepare('UPDATE workspace SET vat_method = ? WHERE id = ?').run(m, t.workspaceId);
  run(t, 'turnover_chart_remove', { chartId: 'vorsteuer' });
  run(t, 'turnover_chart_add', { chart: { id: 'fee9', measure: 'fee_input_vat' }, position: 2 });
  for (let i = run(t, 'turnover_board_get').charts.length; i < 40; i += 1) run(t, 'turnover_chart_add', { chart: { id: `voll${i}`, measure: 'turnover', groupBy: 'month', title: `Voll ${i}` } });
  const full = run(t, 'turnover_board_get').charts;
  method('saldo');
  const reset = run(t, 'turnover_board_reset');
  run(t, 'turnover_board_restore', { charts: reset.previousCharts });
  method('effektiv');
  assert.deepEqual(run(t, 'turnover_board_get').charts, full);
  // And after more was changed on the drafted board: each undo is the board its change replaced.
  method('saldo');
  const again = run(t, 'turnover_board_reset');
  const more = run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { type: 'line' } });
  run(t, 'turnover_board_restore', { charts: more.previousCharts });
  run(t, 'turnover_board_restore', { charts: again.previousCharts });
  method('effektiv');
  assert.deepEqual(run(t, 'turnover_board_get').charts, full);
});

test('by hand: a long list pages on, and a payout stands under the one source of its account', () => {
  const t = settlementWorld();
  const tpl = (system, clearing) => must(setSettlementTemplate(t.ctx, { system, processor: PROCESSOR, clearingAccountId: t.acc(clearing), kinds: templateKinds(t), idempotencyKey: `tpl-${system}` }));
  const post = (key, lines) => must(postEntry(t.ctx, { date: '2026-05-05', source: 'manual', description: `Erfunden ${key}`, idempotencyKey: key, lines: lines.map(([n, side, minor]) => ({ account: t.acc(n), [side]: minor })) }));
  tpl('Kurswerk', '1095');
  for (let i = 0; i < 205; i += 1) post(`h${i}`, [['1020', 'debit', 100 + i], ['3200', 'credit', 100 + i]]);
  const chart = { measure: 'turnover', groupBy: 'none' };
  const all = behind(t, chart, WINDOW, {});
  assert.equal(all.rows.length, 205);
  assert.equal(new Set(all.rows.map((r) => r.entryId)).size, 205, 'the second page is not the first again');
  assert.equal(all.rows.reduce((a, r) => a + r.amountMinor, 0), 205 * 100 + (204 * 205) / 2);

  post('auszahlung', [['1020', 'debit', 7000], ['1095', 'credit', 7000]]);
  const paid = () => run(t, 'turnover_chart_data', { chart: { measure: 'payouts', groupBy: 'source' }, ...WINDOW }).categories.map((c) => c.key);
  const own = `settlement:kurswerk:${PROCESSOR.toLowerCase()}`;
  assert.deepEqual(paid(), [own]);
  // Another company's template on the same account id changes nothing here; a second source of this company does.
  const row = t.store.db.prepare('SELECT * FROM settlement_template WHERE workspace_id = ?').get(t.workspaceId);
  const elsewhere = secondWorkspace(t);
  const put = (workspaceId, system) => {
    const next = { ...row, workspace_id: workspaceId.workspaceId ?? workspaceId, source_system: system, ...('id' in row ? { id: `${row.id}-${system}` } : {}) };
    const names = Object.keys(next);
    t.store.db.prepare(`INSERT INTO settlement_template (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((k) => next[k]));
  };
  put(elsewhere, 'fremdwerk');
  t.store.db.prepare("UPDATE account SET name = 'Fremdes Konto' WHERE workspace_id <> ? AND number = '3200'").run(t.workspaceId);
  assert.doesNotMatch(JSON.stringify(run(t, 'turnover_chart_data', { chart: { measure: 'turnover', groupBy: 'account' }, ...WINDOW })), /Fremdes Konto/);
  assert.deepEqual(paid(), [own]);
  put(t.workspaceId, 'ladenwerk');
  assert.deepEqual(paid(), ['other']);
});

test('reading a board, its figures and a sentence writes nothing; the REST twin answers the same', () => {
  const { t } = randomBook(31, { sales: 5 });
  run(t, 'turnover_chart_update', { chartId: 'umsatz', changes: { compare: 'previous_year' } });
  const tables = t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
  const census = () => tables.map((n) => [n, t.store.db.prepare(`SELECT COUNT(*) AS n FROM "${n}"`).get().n]);
  const before = census();
  for (const [verb, input] of [['turnover_board_get', {}], ['turnover_chart_data', { chartId: 'umsatz', choices: true }], ['turnover_entries', { chartId: 'umsatz', key: '2026-07' , from: '2026-07-01', to: '2026-07-31' }], ['turnover_ask', { question: 'nach Quelle, als Kreis' }]]) {
    const direct = run(t, verb, input);
    const rest = handleRest(verb, { workspaceId: t.workspaceId, ...input }, depsAs(t, 'studio'));
    assert.deepEqual(rest.body, direct, verb);
  }
  assert.deepEqual(census(), before);
});

test('a sentence is read into a change of the chart, or refused with examples', () => {
  const { t } = randomBook(41, { sales: 5 });
  const ask = (question, chartId) => callAs(t, 'studio', 'turnover_ask', { question, ...(chartId ? { chartId } : {}) });
  const read = (q, c) => must(ask(q, c), q).chart;
  const has = (q, c, want) => {
    const chart = read(q, c);
    for (const [k, v] of Object.entries(want)) assert.deepEqual(chart[k], v, `${q}: ${k} of ${JSON.stringify(chart)}`);
  };
  has('nach Konto, als Kreis', 'umsatz', { groupBy: 'account', type: 'donut', compare: 'none' });
  has('als Linie', 'umsatz', { type: 'line', groupBy: 'month', compare: 'previous_period' });
  has('mit Vorjahr', 'umsatz', { compare: 'previous_year' });
  has('ohne Vergleich', 'umsatz', { compare: 'none' });
  has('aufgeteilt nach Quelle', 'umsatz', { groupBy: 'month', split: 'source', type: 'stack' });
  has('Auszahlungen pro Quartal', undefined, { measure: 'payouts', groupBy: 'quarter' });
  has('Umsatz und Auszahlungen pro Monat', undefined, { measure: 'turnover', also: ['payouts'], groupBy: 'month' });
  has('Verkäufe nach Kunde als Liste', undefined, { measure: 'sales', groupBy: 'customer', type: 'table' });
  has('Durchschnitt pro Monat, letzte 12 Monate', undefined, { measure: 'average', period: 'last_12_months', groupBy: 'month' });
  has('als Kreis', 'umsatz', { groupBy: 'source', type: 'donut' });
  has('Umsatz nach Kunde dieses Jahr', undefined, { groupBy: 'customer', period: 'this_year' });
  assert.equal(ask('Mach es schöner', 'umsatz').error, 'not_understood');
});
