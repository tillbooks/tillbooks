// @ts-check
/**
 * The Übersicht can open a key figure in a band under its box (`overview.figure_open = band`, not the default). The
 * band reads the figure through `insights_drill` with a chart that is not saved; the Studio builds that chart in
 * `app/src/surfaces/Uebersicht/figureChart.ts`. This suite holds the promise that file makes: for every key figure
 * that opens a band, the values of the band AND the bookings it lists add up to the number on the box, to the Rappen.
 *
 * The two sides are independent: the box is the Erfolgsrechnung (`dashboard_overview`), the band is ledger lines.
 *
 * «Debitoren offen» and «MWST fällig» have no band: their box can say another figure than the drill (second check of
 * 26.12.2026, D362 point 6). They join `FLOW` here, with worlds for a day after the book's day and for every MWST
 * rhythm and method, on the day they get one.
 *
 * The book is the invented one of the Insights suites (`support.mjs`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './support.mjs';

/** The measure of Insights a key figure is: the table of `figureChart.ts`, kept beside it by hand. */
const FLOW = { revenue: 'revenue', revenue_ltm: 'revenue', expense: 'expense', result: 'result' };

/** @param {any} tile */
const figureChart = (tile) => ({ measure: FLOW[/** @type {keyof typeof FLOW} */ (tile.tile)], groupBy: 'month', period: 'custom', from: tile.range.from, to: tile.range.to });

/** Box, values and listed bookings of every banded figure on one period. */
function held(/** @type {any} */ w, /** @type {string} */ from, /** @type {string} */ to) {
  const overview = w.call('dashboard_overview', { from, to });
  assert.equal(overview.ok, true, JSON.stringify(overview));
  const seen = [];
  for (const tile of overview.tiles) {
    if (!(tile.tile in FLOW) || tile.ok !== true) continue;
    const chart = figureChart(tile);
    const all = w.call('insights_drill', { chart });
    assert.equal(all.ok, true, `${tile.tile}: ${JSON.stringify(all).slice(0, 300)}`);
    const total = all.values.reduce((/** @type {number} */ sum, /** @type {any} */ v) => sum + v.value, 0);
    assert.equal(total, tile.valueRappen, `${tile.tile} ${from} to ${to}: the values of the band add up to the box`);
    let listed = 0;
    for (const v of all.values) {
      const one = w.call('insights_drill', { chart, key: v.key });
      assert.equal(one.ok, true, `${tile.tile} ${v.key}: ${JSON.stringify(one).slice(0, 300)}`);
      assert.equal(one.value, v.value, `${tile.tile} ${v.key}: one value read alone is the same value`);
      for (const part of one.parts) {
        assert.equal(part.truncated, false, `${tile.tile} ${v.key}: every booking is listed`);
        assert.equal(part.rows.reduce((/** @type {number} */ s, /** @type {any} */ r) => s + r.amountMinor, 0), part.totalMinor, `${tile.tile} ${v.key}: the bookings add up to their part`);
      }
      // A value of one part is that part: the listed bookings are the value.
      if (one.parts.length === 1) assert.equal(one.parts[0].totalMinor, v.value, `${tile.tile} ${v.key}: the listed bookings are the value`);
      listed += 1;
    }
    assert.ok(listed > 0, `${tile.tile}: the band lists something`);
    seen.push(tile.tile);
  }
  for (const id of Object.keys(FLOW)) assert.ok(seen.includes(id), `${id} was checked on ${from} to ${to} (saw ${seen.join(', ')})`);
}

for (const [from, to, why] of [
  ['2026-11-01', '2026-11-30', 'a month'],
  ['2026-07-01', '2026-09-30', 'a quarter'],
  ['2026-01-01', '2026-12-31', 'a year that ends after the book\'s day'],
  ['2025-01-01', '2025-12-31', 'the year before'],
  ['2025-07-01', '2026-06-30', 'a period over the year end'],
  ['2026-05-17', '2026-08-09', 'a period cut inside two months'],
]) {
  test(`the band of a key figure adds up to its box: ${why}, ${from} to ${to}`, () => held(world(), String(from), String(to)));
}

test('a booking dated after the book\'s day is in the box and in the band alike', () => {
  const w = world();
  const r = w.call('post_entry', { date: '2026-12-28', description: 'Barverkauf nach dem Buchungstag', source: 'manual', idempotencyKey: 'agree-ahead', lines: [{ account: w.acc('1020'), debit: 333300 }, { account: w.acc('3200'), credit: 333300 }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  held(w, '2026-12-01', '2026-12-31');
});
