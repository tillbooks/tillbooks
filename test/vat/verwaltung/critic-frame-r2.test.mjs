/**
 * The independent critic of build 1 (the frame, A05 §2b.4), round 2: the repair `feba75115`. R2-1 to R2-4 are its findings, repaired; the
 * others pin mutations of the repaired lines that round 1's tests let live (`docs/planning/lane-rulings/critic-frame-r2.md`).
 * Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ACROSS_STORIES } from '../../../dist/core/vat/across/frame.js';
import { countedElsewhere, DUTY_RULES, listedYear } from '../../../dist/core/vat/dutyWindow.js';
import { SALDO_PLACERS } from '../../../dist/core/vat/saldoLine.js';
import { KEPT_SCHEMA_FILE, readKeptReturnFacts } from '../../../ops/kept-return-gate.mjs';
import { world, must } from '../paid-world.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const S1 = { periodStart: '2024-01-01', periodEnd: '2024-06-30' };

function filled(list, items, run) {
  list.push(...items);
  try {
    return run();
  } finally {
    list.splice(0, list.length);
  }
}
const lineOf = (w, entryId, n = 0) => w.store.db.prepare('SELECT id FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL ORDER BY rowid').all(entryId)[n].id;
const split = (r) => r.saldoActivities.filter((a) => a.baseMinor !== 0).map((a) => [a.activityId, a.formLine, a.rateBp, a.baseMinor]);
const fileSum = (xml) => [...xml.matchAll(/turnover>(-?[\d.]+)</g)].reduce((n, m) => n + Math.round(Number(m[1]) * 100), 0);

/** Saldo with Reparatur 6,2 % on 3200 and Verkauf 3,7 % on 3400. */
function two(more = {}) {
  const w = world({ method: 'saldo', created: '2024-01-05T08:00:00.000Z' });
  must(w.call('update_company_profile', { uid: 'CHE-107.787.577', idempotencyKey: 'uid' }));
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'two', saldoCorrection: true, saldoRates: [{ rateBp: 620 }, { rateBp: 370 }], saldoActivities: [{ activityId: 'rep', name: 'Reparatur', activityCode: '01001', rateBp: 620, accounts: ['3200'] }, { activityId: 'verk', name: 'Verkauf', activityCode: '01002', rateBp: 370, accounts: ['3400'] }], ...more }));
  return w;
}
/** A cash sale at 8,1 %; a negative net takes one back. */
const sold = (w, day, account, net) => w.book(day, ((t) => [['1000', net + t], [account, -net, 'UST81'], ['2200', -t]])(Math.round(net * 0.081)));
const REP = { activityId: 'rep', name: 'Reparatur', activityCode: '01001', position: 1 };
const VERK = { activityId: 'verk', name: 'Verkauf', activityCode: '01002', position: 2 };
const places = (w, ...rows) => [() => ({ places: new Map(rows.map(([id, code, rateBp, activity = REP]) => [lineOf(w, id), { code, rateBp, activity }])) })];


/** A period with 1'081.00 at 6,2 % and two placed lines of 540.50 that cancel in turnover: its file is refused or whole. */
function cancelling(first, second) {
  const w = two();
  sold(w, '2026-02-10', '3200', 100000);
  const [a, b] = [sold(w, '2026-02-12', '3200', 50000), sold(w, '2026-02-13', '3200', -50000)];
  filled(SALDO_PLACERS, places(w, [a, ...first], [b, ...second]), () => {
    const file = w.call('vat_export_ech0217', H1);
    if (!file.ok) return assert.equal(file.error, 'saldo_activity_id_required');
    assert.deepEqual([fileSum(file.xml), file.taxCrossCheck.reconciled], [108100, true], `${first} and ${second}`);
  });
}

test('R2-1: a Ziffer that nets to nothing on the form hides no row of the file, whichever of the two lines has no activity', () => {
  for (const [x, y] of [[REP, null], [null, REP]]) cancelling(['322', 590, x], ['322', 590, y]);
});

test('R2-1: two lines without an activity that cancel in turnover and not in tax are not left out of the file in silence', () => {
  for (const code of ['322', '323']) cancelling([code, 590, null], [code, 350, null]);
});

test('placed lines that cancel: with activities, or without any at one rate, the file is whole', () => {
  for (const code of ['322', '323']) for (const [x, y] of [[REP, REP], [REP, VERK], [null, null]]) cancelling([code, 590, x], [code, 590, y]);
  for (const code of ['322', '323']) for (const y of [REP, VERK]) cancelling([code, 590, REP], [code, 350, y]);
});

test('R2-2: the gate over the kept return never reads 0 from a number it cannot see', () => {
  const real = readFileSync(new URL(`../../../${KEPT_SCHEMA_FILE}`, import.meta.url), 'utf8');
  const root = mkdtempSync(join(tmpdir(), 'kept-gate-'));
  try {
    mkdirSync(join(root, 'src/core/vat'), { recursive: true });
    for (const wrapped of ['VAT_RETURN_REVISION: number =\n  3;', 'VAT_RETURN_REVISION =\n  3;']) {
      const text = real.replace(/VAT_RETURN_REVISION: number = \d+;/, wrapped);
      assert.notEqual(text, real);
      writeFileSync(join(root, KEPT_SCHEMA_FILE), text);
      let revision = 'refused';
      try { revision = readKeptReturnFacts(root).revision; } catch { /* a loud answer is right as well */ }
      assert.ok(revision === 3 || revision === 'refused', `read ${revision} where the source says 3`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a file from 2025 carries a line of the earlier era with its activity beside the period, each Ziffer footed on its own', () => {
  const w = two();
  sold(w, '2026-02-10', '3200', 100000);
  const a = sold(w, '2026-02-12', '3200', 50000);
  filled(SALDO_PLACERS, places(w, [a, '322', 590]), () => assert.equal(fileSum(must(w.call('vat_export_ech0217', H1)).xml), 162150));
});

test('today: an activity without turnover keeps its row, and a nil period of one rate its Ziffer', () => {
  const w = two();
  sold(w, '2026-02-10', '3200', 100000);
  assert.deepEqual(must(w.call('vat_return', H1)).saldoActivities.map((a) => [a.activityId, a.baseMinor]), [['rep', 108100], ['verk', 0]]);
  const one = world({ method: 'saldo' });
  assert.deepEqual(must(one.call('vat_return', H1)).lines.filter((l) => l.code === '323').map((l) => [l.baseMinor, l.taxMinor]), [[0, 0]]);
});

test('F5: an open line stands whichever story comes first', () => {
  const w = world();
  const id = w.sale('2026-02-10', 100000);
  const story = (open) => ({ id: String(open), lines: () => [{ entryId: id, lineId: lineOf(w, id), kind: 'original', differs: 'duty', bookingDay: '2026-02-10', countingDay: '2026-02-10', originalDay: '2025-12-10', baseMinor: 100000, taxMinor: 8100, figures: {}, open, statement: null }] });
  for (const order of [[true, false], [false, true]]) filled(ACROSS_STORIES, order.map(story), () => assert.equal(w.call('vat_return', Q1).error, 'lines_across_change_open', String(order)));
});

test('F4: what two rules leave is left by both, and the year is handed on like the period', () => {
  const w = world();
  const ctx = { ...w.deps(), workspaceId: w.workspaceId };
  const [a, b] = [w.sale('2026-02-10', 10000), w.sale('2026-03-10', 20000)];
  w.sale('2026-02-20', 100000);
  filled(DUTY_RULES, [a, b].map((id) => ({ id, countedElsewhere: () => ({ takes: [], leaves: [id] }) })), () => {
    assert.deepEqual(countedElsewhere(ctx, Q1.periodStart, Q1.periodEnd), { takes: [], leaves: [a, b] });
    assert.equal(must(w.call('vat_return', Q1)).lines.find((l) => l.code === '303').baseMinor, 100000);
  });
  const without = (label) => ({ id: label, year: (_c, _y, f) => ({ ...f, periods: f.periods.filter((p) => p.label !== label) }) });
  filled(DUTY_RULES, [without('2026-Q1'), without('2026-Q4')], () => assert.deepEqual(listedYear(ctx, '2026').periods.map((p) => p.label), ['2026-Q2', '2026-Q3']));
});

test('R2-4: within one span a take wins over a leave', () => {
  const w = world();
  const id = w.sale('2026-02-10', 100000);
  filled(DUTY_RULES, [{ id: 'takes', countedElsewhere: () => ({ takes: [id], leaves: [] }) }, { id: 'leaves', countedElsewhere: () => ({ takes: [], leaves: [id] }) }], () => assert.equal(must(w.call('vat_return', Q1)).totalTaxDueMinor, 8100));
});

test('a placed line without an activity: a split of the period shows it without a name, a period without a split stays without', () => {
  const w = two();
  sold(w, '2026-02-10', '3200', 100000);
  const a = sold(w, '2026-02-12', '3200', 50000);
  filled(SALDO_PLACERS, places(w, [a, '322', 590, null]), () => assert.deepEqual(split(must(w.call('vat_return', H1))), [['rep', '323', 620, 108100], ['', '322', 590, 54050]]));
  const one = world({ method: 'saldo' });
  sold(one, '2026-02-10', '3200', 100000);
  const b = sold(one, '2026-02-12', '3200', 50000);
  filled(SALDO_PLACERS, places(one, [b, '322', 590, null]), () => assert.deepEqual(must(one.call('vat_return', H1)).saldoActivities, []));
});
