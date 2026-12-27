// @ts-check
/**
 * D303 Insights, the engine: the starter board, the figures against A08, the drill that adds up to every value,
 * the board verbs saved on every change, the cadence, the settings and their defaults, RBAC, §H-TENANT, and that
 * every read writes nothing. Synthetic data only (`./support.mjs`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { computeIncomeStatement } from '../../dist/core/reports/index.js';
import { prefDefault } from '../../dist/core/customization/prefDefs/index.js';
import {
  insightsBoardGet,
  insightsChartData,
  insightsDrill,
  insightsSuggestions,
  readQuestion,
  STARTER_CHARTS,
  MEASURE_DEFS,
} from '../../dist/core/insights/index.js';
import { world, census } from './support.mjs';

/** Every (series, key) of a chart's data. @param {any} d */
function cells(d) {
  const out = [];
  for (const s of d.series) d.categories.forEach((/** @type {any} */ c, /** @type {number} */ i) => out.push({ series: s.key, key: c.key, value: s.values[i] }));
  return out;
}

/** Assert one drill answer adds up: each part's rows to its total, and the parts to the value. @param {any} r @param {string} unit @param {string} where */
function assertAddsUp(r, unit, where) {
  assert.equal(r.ok, true, `${where}: ${JSON.stringify(r)}`);
  for (const p of r.parts) {
    assert.equal(p.truncated, false, `${where}: raise the limit, the part was cut`);
    const sum = p.rows.reduce((/** @type {number} */ s, /** @type {any} */ row) => s + row.amountMinor, 0);
    assert.equal(sum, p.totalMinor, `${where}: the rows of '${p.role}' add up to ${sum}, the part says ${p.totalMinor}`);
  }
  if (r.value === null) return;
  if (unit === 'money') {
    assert.equal(r.parts.length, 1, where);
    assert.equal(r.parts[0].totalMinor, r.value, `${where}: the bookings add up to ${r.parts[0].totalMinor}, the chart shows ${r.value}`);
  } else {
    const [num, den] = r.parts;
    assert.equal(r.value, Math.round((num.totalMinor * 10000) / den.totalMinor), `${where}: the ratio is not its parts`);
  }
}

test('D303: the starter board has at least 12 charts, unique ids, and every one of them computes', () => {
  const w = world();
  const b = w.call('insights_board_get');
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.starter, true);
  assert.ok(b.charts.length >= 12, `${b.charts.length} charts`);
  assert.equal(b.charts.length, STARTER_CHARTS.length, 'a full-rights person sees all fourteen');
  assert.equal(new Set(b.charts.map((/** @type {any} */ c) => c.id)).size, b.charts.length);
  for (const c of b.charts) {
    const d = w.call('insights_chart_data', { chartId: c.id });
    assert.equal(d.ok, true, `${c.id}: ${JSON.stringify(d)}`);
    assert.ok(d.categories.length > 0 && d.series.length > 0, `${c.id} draws nothing`);
    for (const s of d.series) assert.equal(s.values.length, d.categories.length, `${c.id}/${s.key}`);
  }
});

test('D303: every value of every starter chart opens bookings that add up to it, in Rappen', () => {
  const w = world();
  const b = w.call('insights_board_get');
  let checked = 0;
  for (const c of b.charts) {
    const d = w.call('insights_chart_data', { chartId: c.id });
    for (const cell of cells(d)) {
      if (cell.value === null) continue;
      const r = w.call('insights_drill', { chartId: c.id, key: cell.key, series: cell.series, limit: 2000 });
      assert.equal(r.value, cell.value, `${c.id}/${cell.series}/${cell.key}: the drill answers a different value`);
      assertAddsUp(r, d.unit, `${c.id}/${cell.series}/${cell.key}`);
      checked += 1;
    }
    // The whole card: one entry per category, each adding up.
    const all = w.call('insights_drill', { chartId: c.id, limit: 2000 });
    assert.equal(all.ok, true, `${c.id}: ${JSON.stringify(all)}`);
    for (const v of all.values) assertAddsUp({ ok: true, ...v }, d.unit, `${c.id}/all/${v.key}`);
  }
  assert.ok(checked > 100, `only ${checked} values were drilled`);
});

test('D303: grouped, split, cumulative and compared charts drill exactly too', () => {
  const w = world();
  const charts = [
    { measure: 'revenue', groupBy: 'quarter', compare: 'previous_year', cumulative: true, period: 'this_year' },
    { measure: 'expense', groupBy: 'account', top: 2, period: 'last_12_months' },
    { measure: 'expense', groupBy: 'section' },
    { measure: 'result', groupBy: 'section', period: 'last_year' },
    { measure: 'result', groupBy: 'year', period: 'custom', from: '2025-01-01', to: '2026-12-20' },
    { measure: 'material', groupBy: 'none', compare: 'previous_year' },
    { measure: 'gross_margin', groupBy: 'quarter', compare: 'previous_year' },
    { measure: 'personnel_ratio', groupBy: 'none' },
    { measure: 'bank_balance', groupBy: 'month' },
    { measure: 'bank_balance', groupBy: 'account' },
    { measure: 'vat_due', groupBy: 'none' },
    { measure: 'ar_aging', groupBy: 'none' },
    { measure: 'revenue', groupBy: 'customer', top: 1 },
  ];
  for (const chart of charts) {
    const d = w.call('insights_chart_data', { chart });
    assert.equal(d.ok, true, `${JSON.stringify(chart)}: ${JSON.stringify(d)}`);
    for (const cell of cells(d)) {
      if (cell.value === null) continue;
      const r = w.call('insights_drill', { chart, key: cell.key, series: cell.series, limit: 2000 });
      assertAddsUp(r, d.unit, `${JSON.stringify(chart)} ${cell.series}/${cell.key}`);
    }
  }
});

test('D303 anti-drift: the revenue and the result are the Erfolgsrechnung’s own figures', () => {
  const w = world();
  const stmt = computeIncomeStatement(w.ctx, { periodStart: '2026-01-01', periodEnd: '2026-12-20' });
  assert.equal(stmt.ok, true);
  const net = /** @type {any} */ (stmt).sections.find((/** @type {any} */ s) => s.key === 'netto_erloese').subtotalMinor;
  const rev = w.call('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'none', period: 'ytd' } });
  assert.equal(rev.series[0].values[0], net, 'Insights revenue = income_statement Nettoerlöse');
  const res = w.call('insights_chart_data', { chart: { measure: 'result', groupBy: 'none', period: 'ytd' } });
  assert.equal(res.series[0].values[0], /** @type {any} */ (stmt).reingewinnMinor, 'Insights result = income_statement Reingewinn');
  // The months add up to the year, and the customers add up to the revenue (Ohne Kunde included).
  const months = w.call('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'month', period: 'ytd' } });
  assert.equal(months.series[0].values.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0), net);
  const byCustomer = w.call('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'customer', period: 'ytd' } });
  assert.equal(byCustomer.series[0].values.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0), net);
  assert.ok(byCustomer.categories.some((/** @type {any} */ c) => c.key === 'none'), 'cash sales are Ohne Kunde');
  assert.ok(byCustomer.categories.some((/** @type {any} */ c) => c.label['de-CH'] === 'Velowerk Rhein AG'));
  // The waterfall ends on the result.
  const er = w.call('insights_chart_data', { chartId: 'er' });
  const result = er.series[0].values[er.categories.findIndex((/** @type {any} */ c) => c.key === 'result')];
  assert.equal(result, /** @type {any} */ (stmt).reingewinnMinor);
  // The Bilanz foots: Aktiven = Passiven.
  const bil = w.call('insights_chart_data', { chartId: 'bilanz' });
  const side = (/** @type {number} */ i) => bil.series.reduce((/** @type {number} */ s, /** @type {any} */ x) => s + (x.values[i] ?? 0), 0);
  assert.equal(side(0), side(1));
});

test('D303: the reversal nets to nothing in its month, and the drill shows both lines', () => {
  const w = world();
  const d = w.call('insights_drill', { chart: { measure: 'material', groupBy: 'month', period: 'ytd' }, key: '2026-03' });
  const wrong = d.parts[0].rows.filter((/** @type {any} */ r) => Math.abs(r.amountMinor) === 99900);
  assert.equal(wrong.length, 2, 'the booking and its reversal');
  assert.equal(wrong[0].amountMinor + wrong[1].amountMinor, 0);
});

test('D303: the settings carry the owner’s picks of 20.12.2026 as defaults', () => {
  const expect = {
    'insights.data_open': 'band',
    'insights.agent_edit': 'popover',
    'insights.refresh_show': 'counter',
    'insights.refresh': 'weekly',
    'insights.refresh_days': 7,
    'insights.refresh_only_new': 'on',
    'insights.refresh_effort': 'low',
    'insights.resize': 'drag',
    'insights.role': 'owner',
    'appearance.chart_palette': 'geldfluss',
  };
  for (const [key, value] of Object.entries(expect)) assert.deepEqual(prefDefault(key), value, key);
  const w = world();
  const b = w.call('insights_board_get');
  for (const [key, value] of Object.entries(expect)) assert.deepEqual(b.settings[key], value, `board_get settings ${key}`);
  const r = w.call('prefs_set', { key: 'insights.refresh', value: 'off' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(w.call('insights_board_get').settings['insights.refresh'], 'off');
});

test('D303: add, change, remove, arrange and reset each save the board at once, and answer the way back', () => {
  const w = world();
  const row = () => /** @type {{ value_json: string }} */ (w.store.db.prepare("SELECT value_json FROM person_workspace_pref WHERE key = 'insights.board' AND workspace_id = ?").get(w.workspaceId));
  assert.equal(row(), undefined, 'nothing stored while the board is the starter');

  const added = /** @type {any} */ (w.call('insights_chart_add', { chart: { measure: 'personnel', groupBy: 'quarter', title: 'Personalaufwand pro Quartal' } }));
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.position, 0);
  assert.equal(added.added, true);
  const stored = JSON.parse(row().value_json);
  assert.equal(stored.length, STARTER_CHARTS.length + 1, 'the starter board is stored with the change');
  assert.equal(stored[0].id, added.chart.id);
  const again = /** @type {any} */ (w.call('insights_chart_add', { chart: { measure: 'personnel', groupBy: 'quarter', title: 'Personalaufwand pro Quartal' } }));
  assert.equal(again.added, false, 'the same chart twice is there once');
  assert.equal(JSON.parse(row().value_json).length, STARTER_CHARTS.length + 1);

  const changed = w.call('insights_chart_update', { chartId: 'umsatz', changes: { groupBy: 'quarter', type: 'line' } });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(changed.previous.groupBy, 'month');
  assert.equal(changed.chart.groupBy, 'quarter');
  const undo = w.call('insights_chart_update', { chartId: 'umsatz', changes: { groupBy: changed.previous.groupBy, type: changed.previous.type } });
  assert.equal(undo.chart.groupBy, 'month', 'Rückgängig sends previous back');

  const bad = w.call('insights_chart_update', { chartId: 'umsatz', changes: { groupBy: 'side' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_chart');
  assert.equal(bad.field, 'groupBy');
  assert.equal(w.call('insights_chart_update', { chartId: 'umsatz', changes: { colour: 'red' } }).field, 'colour', 'an unknown field is named, never ignored');

  const removed = w.call('insights_chart_remove', { chartId: 'bilanz' });
  assert.equal(removed.removed, true);
  assert.equal(w.call('insights_chart_remove', { chartId: 'bilanz' }).removed, false, 'a chart already gone removes nothing');
  const back = w.call('insights_chart_add', { chart: removed.chart, position: removed.position });
  assert.equal(back.position, removed.position, 'Rückgängig puts it back where it was');

  const ids = w.call('insights_board_get').charts.map((/** @type {any} */ c) => c.id);
  const order = [...ids].reverse();
  const arranged = w.call('insights_board_arrange', { order, sizes: [{ chartId: 'ekq', w: 6, h: 2 }] });
  assert.equal(arranged.ok, true, JSON.stringify(arranged));
  const after = w.call('insights_board_get').charts;
  assert.deepEqual(after.map((/** @type {any} */ c) => c.id), order);
  const ekq = after.find((/** @type {any} */ c) => c.id === 'ekq');
  assert.equal(ekq.w, 6);
  assert.equal(ekq.h, 2);
  assert.equal(w.call('insights_board_arrange', { order: ids.slice(1) }).error, 'invalid_order');
  assert.equal(w.call('insights_board_arrange', { sizes: [{ chartId: 'ekq', w: 13 }] }).field, 'w');

  const reset = w.call('insights_board_reset');
  assert.equal(reset.reset, true);
  assert.equal(row(), undefined);
  assert.equal(w.call('insights_board_get').starter, true);
});

test('D303 point 5: an agent cannot hide its own change, whatever mark or origin it sends', () => {
  const w = world();
  const agent = { ...w.deps, actor: 'agent' };
  const asAgent = (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run(agent, { workspaceId: w.workspaceId, forPerson: 'studio', ...input });
  // An add that claims to be the person's own, unmarked: still marked new, still the agent's.
  const added = asAgent('insights_chart_add', { chart: { measure: 'liquidity', title: 'Versteckt', mark: null, origin: 'person' } });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.chart.mark, 'new');
  assert.equal(added.chart.origin, 'agent');
  // An update that sends mark null or a person origin: still marked changed, the origin untouched.
  const changed = asAgent('insights_chart_update', { chartId: 'marge', changes: { type: 'bar', mark: null, origin: 'agent' } });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(changed.chart.mark, 'changed');
  assert.notEqual(changed.chart.origin, 'agent', 'the origin is the chart\'s own, not what the caller sends');
  // An update of its own new chart keeps it new.
  const again = asAgent('insights_chart_update', { chartId: added.chart.id, changes: { title: 'Noch neu', mark: null } });
  assert.equal(again.chart.mark, 'new');
  // Only the person has seen: the agent cannot clear the marks, neither with forPerson nor without.
  const clear = asAgent('insights_marks_clear', {});
  assert.equal(clear.ok, false);
  assert.equal(clear.error, 'pref_not_yours');
  const bare = /** @type {any} */ (getAction('insights_marks_clear')).run(agent, { workspaceId: w.workspaceId });
  assert.equal(bare.ok, false);
  assert.deepEqual(w.call('insights_board_get').marks, { new: 1, changed: 1 });
  // A move or resize by the agent is marked too; its own new chart stays new.
  const arranged = asAgent('insights_board_arrange', { sizes: [{ chartId: 'umsatz', w: 12, h: 3 }, { chartId: added.chart.id, w: 4 }] });
  assert.equal(arranged.ok, true, JSON.stringify(arranged));
  const board = w.call('insights_board_get');
  assert.equal(board.charts.find((/** @type {any} */ c) => c.id === 'umsatz').mark, 'changed');
  assert.equal(board.charts.find((/** @type {any} */ c) => c.id === added.chart.id).mark, 'new');
  assert.deepEqual(board.marks, { new: 1, changed: 2 });
  // X and «Zurück auf Standard» are the person's: the agent cannot make a chart vanish unmarked...
  const gone = asAgent('insights_chart_remove', { chartId: 'bilanz' });
  assert.equal(gone.ok, false);
  assert.equal(gone.error, 'pref_not_yours');
  const reset = asAgent('insights_board_reset', {});
  assert.equal(reset.ok, false);
  assert.equal(reset.error, 'pref_not_yours');
  // ...but it takes back its own draft the person has not seen (the Rückgängig of its add).
  assert.equal(asAgent('insights_chart_remove', { chartId: added.chart.id }).removed, true);
  // The person clears.
  assert.equal(w.call('insights_marks_clear').cleared, 2);
  assert.deepEqual(w.call('insights_board_get').marks, { new: 0, changed: 0 });
});

test('D303: the agent’s charts are marked new or changed until seen; the counter counts them', () => {
  const w = world();
  const agent = { ...w.deps, actor: 'agent' };
  const asAgent = (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run(agent, { workspaceId: w.workspaceId, forPerson: 'studio', ...input });
  const added = asAgent('insights_chart_add', { chart: { measure: 'liquidity' , title: 'Liquidität neu' } });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.chart.mark, 'new');
  assert.equal(added.chart.origin, 'agent');
  const changed = asAgent('insights_chart_update', { chartId: 'marge', changes: { type: 'bar' } });
  assert.equal(changed.chart.mark, 'changed');
  const b = w.call('insights_board_get');
  assert.deepEqual(b.marks, { new: 1, changed: 1 });
  // An agent cannot write its own board: it names the person.
  const own = /** @type {any} */ (getAction('insights_chart_add')).run(agent, { workspaceId: w.workspaceId, chart: { measure: 'revenue' } });
  assert.equal(own.ok, false);
  assert.equal(own.error, 'pref_not_yours');
  // The person's own change clears the mark; «gesehen» clears the rest.
  assert.equal(w.call('insights_chart_update', { chartId: 'marge', changes: { type: 'line' } }).chart.mark, undefined);
  const cleared = w.call('insights_marks_clear');
  assert.equal(cleared.cleared, 1);
  assert.deepEqual(w.call('insights_board_get').marks, { new: 0, changed: 0 });
});

test('D303: the cadence is a setting; due follows it and the bookings the agent has not seen', () => {
  const w = world();
  const s0 = w.call('insights_refresh_status');
  assert.equal(s0.ok, true, JSON.stringify(s0));
  assert.equal(s0.cadence, 'weekly');
  assert.equal(s0.due, true);
  assert.equal(s0.reason, 'never_looked');
  assert.ok(s0.newBookings > 0);
  const m = w.call('insights_refresh_mark');
  assert.equal(m.ok, true, JSON.stringify(m));
  const s1 = w.call('insights_refresh_status');
  assert.equal(s1.due, false);
  assert.equal(s1.reason, 'no_new_bookings');
  assert.equal(s1.newBookings, 0);
  w.call('prefs_set', { key: 'insights.refresh_only_new', value: 'off' });
  const s2 = w.call('insights_refresh_status');
  assert.equal(s2.due, false);
  assert.equal(s2.reason, 'not_yet');
  assert.equal(s2.nextDueOn, '2026-12-27');
  w.call('prefs_set', { key: 'insights.refresh', value: 'on_start' });
  assert.equal(w.call('insights_refresh_status').due, true, 'every start counts');
  w.call('prefs_set', { key: 'insights.refresh', value: 'off' });
  const s3 = w.call('insights_refresh_status');
  assert.equal(s3.due, false);
  assert.equal(s3.reason, 'off');
  w.call('prefs_set', { key: 'insights.refresh', value: 'custom' });
  w.call('prefs_set', { key: 'insights.refresh_days', value: 3 });
  assert.equal(w.call('insights_refresh_status').nextDueOn, '2026-12-23');
});

test('D303: role proposals, three drafted questions, and the word reader', () => {
  const w = world();
  for (const role of ['owner', 'accounting', 'sales']) {
    const s = w.call('insights_suggestions', { role });
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.ok(s.charts.length >= 5, `${role}: ${s.charts.length}`);
    for (const c of s.charts) assert.equal(w.call('insights_chart_data', { chart: c }).ok, true, `${role}/${c.id}`);
  }
  const s = w.call('insights_suggestions');
  assert.equal(s.role, 'owner');
  assert.equal(s.questions.length, 3);
  assert.deepEqual(s.questions.map((/** @type {any} */ q) => q.question), ['Personalaufwand pro Quartal', 'Aufwand pro Monat nach KMU-Gruppe', 'Umsatz nach Kunde als Kreis']);
  assert.equal(s.measures.length, MEASURE_DEFS.length);
  const q2 = s.questions[1].chart;
  assert.equal(q2.measure, 'expense');
  assert.equal(q2.groupBy, 'month');
  assert.equal(q2.split, 'section');
  const q3 = s.questions[2].chart;
  assert.equal(q3.groupBy, 'customer');
  assert.equal(q3.type, 'donut');

  const asked = w.call('insights_ask', { question: 'pro Quartal, als Linie', chartId: 'umsatz' });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.chart.measure, 'revenue', 'only what the sentence names changes');
  assert.equal(asked.chart.groupBy, 'quarter');
  assert.equal(asked.chart.type, 'line');
  assert.equal(asked.chart.compare, 'previous_year');
  assert.equal(asked.previous.groupBy, 'month');
  const none = w.call('insights_ask', { question: 'Wie ist das Wetter?' });
  assert.equal(none.error, 'not_understood');
  const en = readQuestion('expenses by account as a pie', undefined, { id: 'x', palette: 'geldfluss' });
  assert.equal(en.chart?.groupBy, 'account');
  assert.equal(en.chart?.type, 'donut');
});

test('D303 RBAC: a role without read_books gets no ledger chart, on the board or by the data verbs', () => {
  const w = world();
  const narrow = { ...w.ctx, capabilities: { assert: (/** @type {string} */ cap) => (cap === 'read_books' ? { ok: false, error: 'permission_denied' } : { ok: true }) } };
  const b = insightsBoardGet(/** @type {any} */ (narrow));
  assert.equal(b.ok, true);
  const measures = /** @type {any} */ (b).charts.map((/** @type {any} */ c) => c.measure);
  assert.deepEqual([...new Set(measures)].sort(), ['ar_aging', 'vat_due'], 'only the charts whose sources the role may read');
  const d = insightsChartData(/** @type {any} */ (narrow), { chart: { measure: 'revenue' } });
  assert.equal(d.ok, false);
  assert.equal(/** @type {any} */ (d).error, 'permission_denied');
  const r = insightsDrill(/** @type {any} */ (narrow), { chart: { measure: 'revenue' }, key: 'total' });
  assert.equal(r.ok, false);
  const s = insightsSuggestions(/** @type {any} */ (narrow), { role: 'owner' });
  assert.ok(/** @type {any} */ (s).charts.every((/** @type {any} */ c) => c.measure === 'ar_aging' || c.measure === 'vat_due'));
  // A customer grouping needs read_sales on top of read_books.
  const noSales = { ...w.ctx, capabilities: { assert: (/** @type {string} */ cap) => (cap === 'read_sales' ? { ok: false, error: 'permission_denied' } : { ok: true }) } };
  assert.equal(/** @type {any} */ (insightsChartData(/** @type {any} */ (noSales), { chart: { measure: 'revenue', groupBy: 'customer' } })).error, 'permission_denied');
});

test('D303 §H-TENANT: another book’s figures, rows and board never show', () => {
  const a = world();
  const otherWs = /** @type {any} */ (getAction('create_workspace')).run(a.deps, { name: 'Nachbar GmbH', idempotencyKey: 'ins-other' });
  assert.equal(otherWs.ok, true, JSON.stringify(otherWs));
  const callB = (/** @type {string} */ name, /** @type {any} */ input = {}) => /** @type {any} */ (getAction(name)).run(a.deps, { workspaceId: otherWs.workspaceId, ...input });
  const rev = callB('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'month' } });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.ok(rev.series[0].values.every((/** @type {number} */ v) => v === 0), 'the neighbour’s revenue is not ours');
  const drill = callB('insights_drill', { chart: { measure: 'expense', groupBy: 'none' }, key: 'total' });
  assert.equal(drill.parts[0].rows.length, 0);
  const cust = callB('insights_chart_data', { chart: { measure: 'revenue', groupBy: 'customer' } });
  assert.equal(cust.categories.length, 0);
  // The board is per person PER BOOK.
  a.call('insights_chart_remove', { chartId: 'bilanz' });
  assert.equal(callB('insights_board_get').starter, true);
  assert.ok(callB('insights_board_get').charts.some((/** @type {any} */ c) => c.id === 'bilanz'));
});

test('D303: every read verb writes nothing', () => {
  const w = world();
  w.call('insights_chart_add', { chart: { measure: 'revenue', groupBy: 'year' } });
  const before = census(w.store);
  const snap = () => JSON.stringify(w.store.db.prepare('SELECT key, value_json, updated_at FROM person_workspace_pref ORDER BY key').all());
  const prefs = snap();
  w.call('insights_board_get');
  w.call('insights_chart_data', { chartId: 'umsatz' });
  w.call('insights_drill', { chartId: 'umsatz', key: '2026-03' });
  w.call('insights_drill', { chartId: 'deb' });
  w.call('insights_drill', { chartId: 'mwst' });
  w.call('insights_drill', { chartId: 'liq' });
  w.call('insights_suggestions');
  w.call('insights_ask', { question: 'Umsatz pro Quartal' });
  w.call('insights_refresh_status');
  assert.equal(census(w.store), before);
  assert.equal(snap(), prefs);
});

test('D303: bad input is a structured refusal, never a throw', () => {
  const w = world();
  assert.equal(w.call('insights_chart_data', {}).error, 'invalid_input');
  assert.equal(w.call('insights_chart_data', { chartId: 'nope' }).error, 'chart_not_found');
  assert.equal(w.call('insights_chart_data', { chart: { measure: 'weather' } }).error, 'invalid_chart');
  assert.equal(w.call('insights_chart_data', { chart: { measure: 'revenue', period: 'custom', from: '2026-02-30', to: '2026-03-01' } }).field, 'from');
  assert.equal(w.call('insights_drill', { chartId: 'umsatz', key: '1999-01' }).error, 'unknown_value');
  assert.equal(w.call('insights_drill', { chartId: 'umsatz', key: '2026-01', series: 'x' }).error, 'unknown_series');
  assert.equal(w.call('insights_drill', { chartId: 'umsatz', limit: 0 }).error, 'invalid_input');
  assert.equal(w.call('insights_suggestions', { role: 'ceo' }).error, 'invalid_input');
  assert.equal(w.call('insights_chart_update', { chartId: 'umsatz', changes: { id: 'other' } }).error, 'invalid_input');
  const big = w.call('insights_chart_data', { chart: { measure: 'revenue', title: 'x'.repeat(81) } });
  assert.equal(big.field, 'title');
});
