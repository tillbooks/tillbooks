// @ts-nocheck
/**
 * The UTC bounds of a book day (engine-book-day, 12.12.2026). SQL on stored instants compares `x >= fromDayUtc(day)`
 * and `x < throughDayUtc(day)` instead of `substr(x, 1, 10) >= / <= day`. In a UTC book the two must select the same
 * rows for EVERY value a caller can send (a real day, a sentinel, a month, an impossible day, an instant, junk); in a
 * Zurich book they select the instants whose local day is in range, across both DST switches.
 *
 * SYNTHETIC BY CONSTRUCTION.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { fromDayUtc, throughDayUtc, yearBoundsUtc, bookDayOf, dayInZone } from '../../dist/core/time/day.js';

function ctxFor(zone) {
  const clock = { now: () => '2026-11-02T09:00:00.000Z' };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name: 'Bounds', idempotencyKey: 'ws' }).workspaceId;
  if (zone !== undefined) {
    store.db
      .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, 'time.zone', JSON.stringify(zone), '2026-11-02T09:00:00.000Z', 'owner');
  }
  return wiredContext(deps, workspaceId);
}

const INSTANTS = [];
for (const base of ['2026-03-28', '2026-03-29', '2026-10-24', '2026-10-25', '2026-12-31', '2027-01-01', '2026-02-28', '2026-03-01']) {
  for (const t of ['00:00:00.000', '00:59:59.999', '01:00:00.000', '21:59:59.999', '22:00:00.000', '22:59:59.999', '23:00:00.000', '23:59:59.999']) INSTANTS.push(`${base}T${t}Z`);
}
const VALUES = ['2026-12-31', '2027-01-01', '2026-03-29', '2026-10-25', '2026-02-28', '0000-01-01', '9999-12-31', '2026-12', '2026', '2026-02-31', '2026-13-01', '2026-12-31T10:00:00Z', '2026-12-31x', 'abc', ''];

test('UTC book: the bounds select exactly what substr(x, 1, 10) >= / <= selected, for every value', () => {
  const ctx = ctxFor('UTC');
  for (const v of VALUES) {
    const from = fromDayUtc(ctx, v);
    const through = throughDayUtc(ctx, v);
    for (const x of INSTANTS) {
      const c = x.slice(0, 10);
      assert.equal(x >= from, c >= v, `from ${JSON.stringify(v)} at ${x}`);
      assert.equal(x < through, c <= v, `through ${JSON.stringify(v)} at ${x}`);
    }
  }
  for (const year of ['2026', '2027']) {
    const { from, to } = yearBoundsUtc(ctx, year);
    for (const x of INSTANTS) assert.equal(x >= from && x < to, x.slice(0, 4) === year, `year ${year} at ${x}`);
  }
});

test('Zurich book: the bounds select the instants whose local day is in range, across both DST switches', () => {
  const ctx = ctxFor(undefined);
  for (const v of ['2026-12-31', '2027-01-01', '2026-03-29', '2026-10-25', '2026-02-28', '2026-03-28', '2026-10-24']) {
    const from = fromDayUtc(ctx, v);
    const through = throughDayUtc(ctx, v);
    for (const x of INSTANTS) {
      const local = dayInZone('Europe/Zurich', x);
      assert.equal(local, bookDayOf(ctx, x));
      assert.equal(x >= from, local >= v, `from ${v} at ${x} (local ${local})`);
      assert.equal(x < through, local <= v, `through ${v} at ${x} (local ${local})`);
    }
  }
  const { from, to } = yearBoundsUtc(ctx, '2027');
  for (const x of INSTANTS) assert.equal(x >= from && x < to, dayInZone('Europe/Zurich', x).startsWith('2027'), `year 2027 at ${x}`);
});
