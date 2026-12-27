// @ts-check
/**
 * D303 point 3, the drill: every value a card shows opens bookings that add up to it, in Rappen, for every measure,
 * grouping and series, the key figure's previous year (`previous_year`, key `total`) and the months of its line
 * (`trend`) included. And the drills are the statements' own figures: the income_statement, the balance_sheet,
 * vat_return and aging_report, on a book with the edges a drill can get wrong:
 *
 * - a year-end close (2025 closed: the closing entry sweeps the result into equity, and the flows leave it out);
 * - revenue in EUR on both sides of the year edge (30.12.2025 and 03.01.2026, two rates: base columns only);
 * - one entry with a debit and a credit on the same account (3200, and 1020);
 * - a bank booking dated after the book's day (15.01.2027), and a bank chart whose window lies wholly after today;
 * - a book whose fiscal year starts on 1 May: years and quarters follow it.
 *
 * Synthetic data only, invented from scratch (`./support.mjs` and the lines below).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { computeBalanceSheet, computeIncomeStatement } from '../../dist/core/reports/index.js';
import { MEASURE_DEFS } from '../../dist/core/insights/index.js';
import { setup } from '../payments/support.mjs';
import { world, TODAY_ISO } from './support.mjs';

const TODAY = TODAY_ISO.slice(0, 10);

/** Every (series, key) a card can show: its series, a key figure's previous year and its months. @param {any} d */
function cells(d) {
  const out = [];
  for (const s of d.series) d.categories.forEach((/** @type {any} */ c, /** @type {number} */ i) => out.push({ series: s.key, key: c.key, value: s.values[i] }));
  if (d.previous !== undefined && d.previous !== null) out.push({ series: 'previous_year', key: 'total', value: d.previous });
  for (const p of d.trend ?? []) out.push({ series: 'trend', key: p.key, value: p.value });
  return out;
}

/** One drill answer adds up: each part's rows to its total, and the parts to the value. @param {any} r @param {string} unit @param {string} where */
function assertAddsUp(r, unit, where) {
  assert.equal(r.ok, true, `${where}: ${JSON.stringify(r).slice(0, 300)}`);
  for (const p of r.parts) {
    assert.equal(p.truncated, false, `${where}: raise the limit, the part was cut`);
    const sum = p.rows.reduce((/** @type {number} */ s, /** @type {any} */ row) => s + row.amountMinor, 0);
    assert.equal(sum, p.totalMinor, `${where}: the rows of '${p.role}' add up to ${sum}, the part says ${p.totalMinor}`);
  }
  if (r.value === null) return;
  if (unit === 'money') {
    assert.equal(r.parts.length, 1, where);
    assert.equal(r.parts[0].totalMinor, r.value, `${where}: the bookings add up to ${r.parts[0].totalMinor}, the card shows ${r.value}`);
  } else {
    const [num, den] = r.parts;
    assert.equal(r.value, Math.round((num.totalMinor * 10000) / den.totalMinor), `${where}: the ratio is not its parts`);
  }
}

/** The drill of one value, checked against the value the card shows. @param {any} w @param {any} chart @param {string} series @param {string} key */
function drillOf(w, chart, series, key) {
  const r = w.call('insights_drill', { chart, series, key, limit: 2000 });
  assert.equal(r.ok, true, `${JSON.stringify(chart)} ${series}/${key}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}

/** The edge book: the suite's world, plus EUR revenue over the year edge, a same-account entry, a future bank booking, 2025 closed. */
function edgeWorld() {
  const w = world();
  /** @param {string} key @param {Record<string, unknown>} input */
  const post = (key, input) => {
    const r = w.call('post_entry', { source: 'manual', idempotencyKey: key, ...input });
    assert.equal(r.ok, true, `${key}: ${JSON.stringify(r)}`);
    return r.entryId;
  };
  const eurOld = post('edge-eur-1', { date: '2025-12-30', description: 'Werkbank an Kunde in der EU', currency: 'EUR', fxRate: '0.94', lines: [{ account: w.acc('1100'), debit: 250000 }, { account: w.acc('3200'), credit: 250000 }] });
  const eurNew = post('edge-eur-2', { date: '2026-01-03', description: 'Hobelbank an Kunde in der EU', currency: 'EUR', fxRate: '0.93', lines: [{ account: w.acc('1100'), debit: 180000 }, { account: w.acc('3200'), credit: 180000 }] });
  // Debit and credit on the same account in one entry: a sale less a refund on 3200, a deposit less a fee on 1020.
  const same = post('edge-same', {
    date: '2026-07-10',
    description: 'Barverkauf mit Rückerstattung',
    lines: [
      { account: w.acc('3200'), debit: 5000 },
      { account: w.acc('3200'), credit: 25000 },
      { account: w.acc('1020'), debit: 21500 },
      { account: w.acc('1020'), credit: 1500 },
    ],
  });
  const future = post('edge-future', { date: '2027-01-15', description: 'Vorauszahlung Kunde', lines: [{ account: w.acc('1020'), debit: 77700 }, { account: w.acc('3200'), credit: 77700 }] });
  // The book has no year-end EUR rate, which a year close asks about (G22 §11.6); this world closes without one.
  const closed = w.call('close_year', { year: '2025', missingRatesSeen: ['EUR'], idempotencyKey: 'edge-close' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  return { ...w, entries: { eurOld, eurNew, same, future, closing: closed.closingEntryId, carry: closed.carryEntryId } };
}

/** Every chart a measure allows, once plain and once compared, over a window that crosses the closed year edge. */
function everyChart() {
  const charts = [];
  for (const def of MEASURE_DEFS) {
    for (const groupBy of def.groupings) {
      charts.push({ measure: def.measure, groupBy });
      if (def.comparable) charts.push({ measure: def.measure, groupBy, compare: 'previous_year' });
      if (!def.asOf && def.measure !== 'vat_due') charts.push({ measure: def.measure, groupBy, period: 'custom', from: '2025-07-01', to: '2026-06-30' });
    }
  }
  return charts;
}

test('D303 point 3: every value of every kind opens bookings that add up to it, the previous year and the months included', () => {
  const w = edgeWorld();
  const seen = { trend: 0, previous_year: 0, other: 0 };
  for (const chart of everyChart()) {
    const d = w.call('insights_chart_data', { chart });
    assert.equal(d.ok, true, `${JSON.stringify(chart)}: ${JSON.stringify(d).slice(0, 300)}`);
    for (const cell of cells(d)) {
      if (cell.value === null) continue;
      const r = drillOf(w, chart, cell.series, cell.key);
      assert.equal(r.value, cell.value, `${JSON.stringify(chart)} ${cell.series}/${cell.key}: the drill answers ${r.value}, the card shows ${cell.value}`);
      assertAddsUp(r, d.unit, `${JSON.stringify(chart)} ${cell.series}/${cell.key}`);
      seen[cell.series === 'trend' ? 'trend' : cell.series === 'previous_year' ? 'previous_year' : 'other'] += 1;
    }
    // The whole card, and each of the key figure's own series: one entry per value, each adding up.
    for (const series of [undefined, ...(d.trend !== undefined ? ['trend'] : []), ...(d.previous !== undefined && d.previous !== null ? ['previous_year'] : [])]) {
      const all = w.call('insights_drill', { chart, limit: 2000, ...(series !== undefined ? { series } : {}) });
      assert.equal(all.ok, true, `${JSON.stringify(chart)} ${series}: ${JSON.stringify(all).slice(0, 300)}`);
      for (const v of all.values) assertAddsUp({ ok: true, ...v }, d.unit, `${JSON.stringify(chart)} all ${series}/${v.key}`);
    }
  }
  assert.ok(seen.trend > 100, `only ${seen.trend} trend months were drilled`);
  assert.ok(seen.previous_year >= 8, `only ${seen.previous_year} previous-year figures were drilled`);
  assert.ok(seen.other > 300, `only ${seen.other} values were drilled`);
});

test('D303 point 3: a key figure’s previous year and its months are addressable by series and key', () => {
  const w = edgeWorld();
  const chart = { measure: 'revenue', groupBy: 'none', compare: 'previous_year', period: 'ytd' };
  const d = w.call('insights_chart_data', { chart });
  assert.equal(typeof d.previous, 'number');
  const prev = drillOf(w, chart, 'previous_year', 'total');
  assert.equal(prev.value, d.previous);
  // The previous year is 2025 to 20.12.2025: the EUR sale of 30.12.2025 is not in it.
  assert.ok(prev.parts[0].rows.every((/** @type {any} */ r) => r.date >= '2025-01-01' && r.date <= '2025-12-20'));
  const month = d.trend.find((/** @type {any} */ p) => p.key === '2026-07');
  const july = drillOf(w, chart, 'trend', '2026-07');
  assert.equal(july.value, month.value);
  assert.ok(july.parts[0].rows.every((/** @type {any} */ r) => r.date.startsWith('2026-07')));
  // An unknown month, or a previous year a chart does not compare, is refused by name.
  assert.equal(w.call('insights_drill', { chart, series: 'trend', key: '2019-01' }).error, 'unknown_value');
  assert.equal(w.call('insights_drill', { chart: { measure: 'revenue', groupBy: 'none' }, series: 'previous_year', key: 'total' }).error, 'unknown_series');
  // The equity ratio and the bank balance have months too.
  for (const c of [{ measure: 'equity_ratio', groupBy: 'none' }, { measure: 'bank_balance', groupBy: 'none' }]) {
    const x = w.call('insights_chart_data', { chart: c });
    const last = x.trend[x.trend.length - 1];
    assert.equal(drillOf(w, c, 'trend', last.key).value, last.value, JSON.stringify(c));
  }
});

test('D303 anti-drift: the drills are the Erfolgsrechnung of a closed year and an open one, EUR and same-account lines included', () => {
  const w = edgeWorld();
  for (const [from, to] of /** @type {Array<[string, string]>} */ ([['2025-01-01', '2025-12-31'], ['2026-01-01', TODAY]])) {
    const stmt = /** @type {any} */ (computeIncomeStatement(w.ctx, { periodStart: from, periodEnd: to }));
    assert.equal(stmt.ok, true, JSON.stringify(stmt).slice(0, 300));
    const net = stmt.sections.find((/** @type {any} */ s) => s.key === 'netto_erloese').subtotalMinor;
    const period = { period: 'custom', from, to };
    const rev = drillOf(w, { measure: 'revenue', groupBy: 'none', ...period }, 'current', 'total');
    assert.equal(rev.value, net, `${from}: Insights revenue = income_statement Nettoerlöse`);
    assert.equal(rev.parts[0].totalMinor, net);
    const res = drillOf(w, { measure: 'result', groupBy: 'none', ...period }, 'current', 'total');
    assert.equal(res.value, stmt.reingewinnMinor, `${from}: Insights result = income_statement Reingewinn`);
    // The close is a balance move, never a flow: no row of the closing entry in a figure.
    assert.ok(!rev.parts[0].rows.some((/** @type {any} */ r) => r.entryId === w.entries.closing), 'the closing entry is not revenue');
    assert.ok(!res.parts[0].rows.some((/** @type {any} */ r) => r.entryId === w.entries.closing), 'the closing entry is not a result');
    // The waterfall ends on the same result, and its steps drill to it.
    const erChart = { measure: 'income_statement', groupBy: 'step', ...period };
    assert.equal(drillOf(w, erChart, 'current', 'result').value, stmt.reingewinnMinor);
  }
  // EUR in base: 2'500.00 EUR at 0.94 in 2025, 1'800.00 EUR at 0.93 in 2026, each on its own side of the edge.
  const rows = (/** @type {string} */ from, /** @type {string} */ to) => drillOf(w, { measure: 'revenue', groupBy: 'none', period: 'custom', from, to }, 'current', 'total').parts[0].rows;
  assert.deepEqual(rows('2025-12-01', '2025-12-31').filter((/** @type {any} */ r) => r.entryId === w.entries.eurOld).map((/** @type {any} */ r) => r.amountMinor), [235000]);
  assert.deepEqual(rows('2026-01-01', '2026-01-31').filter((/** @type {any} */ r) => r.entryId === w.entries.eurNew).map((/** @type {any} */ r) => r.amountMinor), [167400]);
  // The same account on both sides: both lines show, and they net to the sale.
  const july = rows('2026-07-01', '2026-07-31').filter((/** @type {any} */ r) => r.entryId === w.entries.same);
  assert.deepEqual(july.map((/** @type {any} */ r) => r.amountMinor).sort((a, b) => a - b), [-5000, 25000]);
  // Per year across the edge (2025 closed), the year buckets drill to the statement of each year.
  const years = { measure: 'revenue', groupBy: 'year', period: 'custom', from: '2025-01-01', to: TODAY };
  const d = w.call('insights_chart_data', { chart: years });
  assert.deepEqual(d.categories.map((/** @type {any} */ c) => c.key), ['2025', '2026']);
  const net2025 = /** @type {any} */ (computeIncomeStatement(w.ctx, { periodStart: '2025-01-01', periodEnd: '2025-12-31' })).sections.find((/** @type {any} */ s) => s.key === 'netto_erloese').subtotalMinor;
  assert.equal(drillOf(w, years, 'current', '2025').value, net2025);
});

test('D303 anti-drift: the Bilanz and the Eigenkapitalquote drill to balance_sheet, before and after the close', () => {
  const w = edgeWorld();
  for (const asOf of ['2025-12-31', '2026-06-30', TODAY]) {
    const sheet = /** @type {any} */ (computeBalanceSheet(w.ctx, { asOf }));
    assert.equal(sheet.ok, true, JSON.stringify(sheet).slice(0, 300));
    const chart = { measure: 'balance_sheet', groupBy: 'side', period: 'custom', from: `${asOf.slice(0, 4)}-01-01`, to: asOf };
    const d = w.call('insights_chart_data', { chart });
    assert.equal(d.asOf, asOf);
    for (const section of sheet.sections) {
      const s = d.series.find((/** @type {any} */ x) => x.key === section.key);
      if (section.subtotalMinor === 0) {
        assert.ok(s === undefined || s.values.every((/** @type {any} */ v) => v === null || v === 0), `${asOf} ${section.key}`);
        continue;
      }
      const r = drillOf(w, chart, section.key, section.side);
      assert.equal(r.value, section.subtotalMinor, `${asOf} ${section.key}: Insights = balance_sheet`);
      assert.equal(r.parts[0].totalMinor, section.subtotalMinor);
    }
    const eq = drillOf(w, { measure: 'equity_ratio', groupBy: 'none', period: 'custom', from: `${asOf.slice(0, 4)}-01-01`, to: asOf }, 'current', 'total');
    assert.equal(eq.parts[0].totalMinor, sheet.sections.find((/** @type {any} */ s) => s.key === 'eigenkapital').subtotalMinor, `${asOf}: equity`);
    assert.equal(eq.parts[1].totalMinor, sheet.aktivenMinor, `${asOf}: total assets`);
  }
});

test('D303 anti-drift: MWST per quarter is vat_return’s, the Debitoren are aging_report’s', () => {
  const w = edgeWorld();
  const vat = { measure: 'vat_due', groupBy: 'quarter', period: 'this_year' };
  const d = w.call('insights_chart_data', { chart: vat });
  assert.deepEqual(d.categories.map((/** @type {any} */ c) => c.key), ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']);
  let year = 0;
  for (const c of d.categories) {
    const ret = w.call('vat_return', { periodStart: c.from, periodEnd: c.to });
    assert.equal(ret.ok, true, JSON.stringify(ret).slice(0, 300));
    const due = ret.totalTaxDueMinor - ret.totalInputTaxMinor;
    assert.equal(drillOf(w, vat, 'current', c.key).value, due, `${c.key}: Insights = vat_return`);
    year += due;
  }
  assert.equal(drillOf(w, { measure: 'vat_due', groupBy: 'none', period: 'this_year' }, 'current', 'total').value, year);

  const aging = w.call('aging_report', { asOf: TODAY });
  assert.equal(aging.ok, true);
  const ar = { measure: 'ar_aging', groupBy: 'bucket' };
  for (const [bucket, minor] of Object.entries(/** @type {Record<string, number>} */ (aging.baseByBucket))) {
    assert.equal(drillOf(w, ar, 'current', bucket).value, minor, `${bucket}: Insights = aging_report`);
  }
  const total = Object.values(/** @type {Record<string, number>} */ (aging.baseByBucket)).reduce((s, v) => s + v, 0);
  assert.equal(drillOf(w, { measure: 'ar_aging', groupBy: 'none' }, 'current', 'total').value, total);
});

test('D303: a bank booking after the book’s day is not in today’s balance, and a window after today carries today', () => {
  const w = edgeWorld();
  const sheet = /** @type {any} */ (computeBalanceSheet(w.ctx, { asOf: TODAY }));
  const bank = sheet.sections.flatMap((/** @type {any} */ s) => s.lines).find((/** @type {any} */ l) => l.account.number === '1020').balanceMinor;
  const now = drillOf(w, { measure: 'bank_balance', groupBy: 'none' }, 'current', 'total');
  assert.equal(now.value, bank, 'Insights bank = balance_sheet 1020 today');
  assert.ok(now.parts[0].rows.every((/** @type {any} */ r) => r.date <= TODAY), 'nothing dated after today');
  assert.ok(!now.parts[0].rows.some((/** @type {any} */ r) => r.entryId === w.entries.future));
  // The same-account entry nets on 1020: +215.00 and -15.00 both show in July.
  const july = drillOf(w, { measure: 'bank_balance', groupBy: 'month', period: 'this_year' }, 'current', '2026-07');
  assert.deepEqual(july.parts[0].rows.filter((/** @type {any} */ r) => r.entryId === w.entries.same).map((/** @type {any} */ r) => r.amountMinor).sort((a, b) => a - b), [-1500, 21500]);
  // A window wholly after today: today's balance, carried at today and labelled today, never the 2027 booking.
  const later = { measure: 'bank_balance', groupBy: 'none', period: 'custom', from: '2027-01-01', to: '2027-03-31' };
  const d = w.call('insights_chart_data', { chart: later });
  assert.equal(d.asOf, TODAY);
  const r = drillOf(w, later, 'current', 'total');
  assert.equal(r.value, bank);
  assert.ok(r.parts[0].rows.every((/** @type {any} */ x) => x.date === TODAY), JSON.stringify(r.parts[0].rows.map((/** @type {any} */ x) => x.date)));
  const byAccount = drillOf(w, { ...later, groupBy: 'account' }, 'current', w.acc('1020'));
  assert.equal(byAccount.value, bank);
});

/** A book whose fiscal year starts on 1 May, twenty months of cash sales from May 2025. */
function mayBook() {
  const at = '2026-12-20T10:00:00.000Z';
  const t = setup({ at });
  const deps = { ...t.deps, clock: fixedClock(at), actor: 'studio' };
  const call = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input = {}) => /** @type {any} */ (getAction(name)).run(deps, { workspaceId: t.workspaceId, ...input });
  assert.equal(call('set_fiscal_config', { fiscalYearStart: '05-01' }).ok, true);
  for (let i = 0; i < 20; i += 1) {
    const day = new Date(Date.UTC(2025, 4 + i, 12)).toISOString().slice(0, 10);
    const r = call('post_entry', { date: day, description: 'Barverkauf Laden', source: 'manual', idempotencyKey: `fy-${i + 1}`, lines: [{ account: t.acc('1020'), debit: 100000 + i * 1000 }, { account: t.acc('3200'), credit: 100000 + i * 1000 }] });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return { t, call };
}

test('D303: a fiscal year from 1 May cuts the years and quarters, and «this quarter» is the fiscal one', () => {
  const { t, call } = mayBook();
  const w = { call };
  const years = { measure: 'revenue', groupBy: 'year', period: 'custom', from: '2025-05-01', to: TODAY };
  const y = call('insights_chart_data', { chart: years });
  assert.deepEqual(y.categories.map((/** @type {any} */ c) => [c.key, c.from, c.to]), [['2025', '2025-05-01', '2026-04-30'], ['2026', '2026-05-01', TODAY]]);
  const fy2025 = /** @type {any} */ (computeIncomeStatement(t.ctx, { periodStart: '2025-05-01', periodEnd: '2026-04-30' })).sections.find((/** @type {any} */ s) => s.key === 'netto_erloese').subtotalMinor;
  assert.equal(drillOf(w, years, 'current', '2025').value, fy2025, 'the fiscal year 2025/26 is income_statement’s');
  const quarters = { measure: 'revenue', groupBy: 'quarter', period: 'this_year' };
  const q = call('insights_chart_data', { chart: quarters });
  assert.deepEqual(q.categories.map((/** @type {any} */ c) => [c.key, c.from, c.to]), [
    ['2026-Q1', '2026-05-01', '2026-07-31'],
    ['2026-Q2', '2026-08-01', '2026-10-31'],
    ['2026-Q3', '2026-11-01', '2027-01-31'],
    ['2026-Q4', '2027-02-01', '2027-04-30'],
  ]);
  for (const c of q.categories) {
    const v = q.series[0].values[q.categories.indexOf(c)];
    assert.equal(drillOf(w, quarters, 'current', c.key).value, v);
  }
  const thisQuarter = call('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'none', period: 'this_quarter' } });
  assert.deepEqual([thisQuarter.from, thisQuarter.to], ['2026-11-01', '2027-01-31']);
  const lastQuarter = call('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'none', period: 'last_quarter' } });
  assert.deepEqual([lastQuarter.from, lastQuarter.to], ['2026-08-01', '2026-10-31']);
  // MWST stays on calendar quarters: the period each value files under.
  const vat = call('insights_chart_data', { chart: { measure: 'vat_due', groupBy: 'quarter', period: 'custom', from: '2026-01-01', to: '2026-06-30' } });
  assert.deepEqual(vat.categories.map((/** @type {any} */ c) => c.key), ['2026-Q1', '2026-Q2']);
});

test('D303: MWST follows the filing calendar for every period, whatever the fiscal year', () => {
  const { call } = mayBook();
  // The Steuerperiode is the calendar year and its quarters (MWSTG Art. 34 and 35): on a book whose fiscal year
  // starts on 1 May, «dieses Quartal» of a VAT chart is October to December, never November to January.
  /** @type {Record<string, [string, string, string[]]>} */
  const expected = {
    ytd: ['2026-01-01', TODAY, ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']],
    this_year: ['2026-01-01', '2026-12-31', ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']],
    last_year: ['2025-01-01', '2025-12-31', ['2025-Q1', '2025-Q2', '2025-Q3', '2025-Q4']],
    last_12_months: ['2026-01-01', TODAY, ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']],
    this_quarter: ['2026-10-01', '2026-12-31', ['2026-Q4']],
    last_quarter: ['2026-07-01', '2026-09-30', ['2026-Q3']],
    this_month: ['2026-12-01', '2026-12-31', ['2026-Q4']],
    last_90_days: ['2026-09-22', TODAY, ['2026-Q3', '2026-Q4']],
  };
  for (const [period, [from, to, quarters]] of Object.entries(expected)) {
    const chart = { measure: 'vat_due', groupBy: 'quarter', period };
    const d = call('insights_chart_data', { chart });
    assert.equal(d.ok, true, `${period}: ${JSON.stringify(d).slice(0, 200)}`);
    assert.deepEqual([d.from, d.to], [from, to], `${period}: the window`);
    assert.deepEqual(d.categories.map((/** @type {any} */ c) => c.key), quarters, `${period}: the quarters`);
    for (const c of d.categories) {
      // Each value is vat_return's for its whole calendar quarter.
      const ret = call('vat_return', { periodStart: c.from, periodEnd: c.to });
      assert.equal(ret.ok, true);
      assert.equal(Number(c.from.slice(5, 7)) % 3, 1, `${period} ${c.key} starts a calendar quarter`);
      const v = d.series[0].values[d.categories.indexOf(c)];
      assert.equal(v, ret.totalTaxDueMinor - ret.totalInputTaxMinor, `${period} ${c.key}`);
    }
    const none = call('insights_chart_data', { chart: { ...chart, groupBy: 'none' } });
    assert.deepEqual([none.from, none.to], [from, to], `${period}: the key figure's window`);
  }
  // The other measures keep the fiscal year: «dieses Quartal» of the revenue is November to January.
  const rev = call('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'none', period: 'this_quarter' } });
  assert.deepEqual([rev.from, rev.to], ['2026-11-01', '2027-01-31']);
});
