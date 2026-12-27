// J06 §11.10, the way the Studio starts a run (OR 960c): the goods with their lower values read per place, then the same
// values given to the run. What the screen shows is what is booked. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import * as inventory from '../../dist/core/inventory/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { company, END, must } from './run-baseline-helpers.mjs';

const DAY = '2026-12-05';
const JAN = '2027-01-31';

/** 23 cartons at 44.00, 720.00 on the stock account from before. */
function cartons(options = {}) {
  const b = company(options);
  b.receive(23, 4400, DAY);
  b.manual('1200', '2000', 72000, '2026-01-01');
  const call = (name, input) => handleRest(name, { workspaceId: b.ws, ...input }, { ...b.shared, actor: 'user_1' }).body;
  const item = b.itemIds[0];
  /** What the run screens read, and the run they then draft. */
  const shown = (asOf, netRealisableValues) => must(call('inventory_valuation_preview', { asOf, valueByLocation: true, ...(netRealisableValues ? { netRealisableValues } : {}) }));
  const count = (table) => b.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(b.ws).n;
  return { ...b, call, item, shown, count };
}
const offOf = (lines, item) => lines.filter((l) => l.itemId === item).reduce((n, l) => n + l.writeDownRappen, 0);

for (const method of ['weighted_average', 'fifo', 'standard_cost']) {
  test(`${method}: the write-down on the screen is on the lines of the draft and in the entry, to the Rappen, over two places`, () => {
    const b = cartons({ method });
    const { id: warehouseId } = b.db.prepare('SELECT warehouse_id AS id FROM stock_location WHERE id = ?').get(b.locationId);
    const { location } = must(inventory.locationCreate(b.ctx, { warehouseId, code: 'FIL', name: 'Filiale', idempotencyKey: b.key() }));
    must(inventory.inventoryMove(b.ctx, { itemId: b.item, locationId: location.id, qty: 4, movementType: 'receipt', unitCostMinor: 4133, effectiveDate: DAY, idempotencyKey: b.key() }));
    const netRealisableValues = { [b.item]: 777 };
    const seen = b.shown(END, netRealisableValues);
    assert.equal(seen.items.length, 2);
    assert.ok(seen.totalWriteDownMinor > 0);
    const draft = must(b.call('inventory_valuation_create', { asOf: END, netRealisableValues, idempotencyKey: 'c' }));
    assert.equal(draft.run.totalValueRappen, seen.totalValueMinor);
    assert.equal(offOf(draft.lines, b.item), seen.totalWriteDownMinor);
    const { run } = must(b.call('inventory_valuation_post', { runId: draft.run.id, idempotencyKey: 'p' }));
    assert.equal(run.deltaRappen, seen.totalValueMinor - 72000);
    const lines = b.db.prepare('SELECT debit_minor AS d, credit_minor AS c FROM journal_line WHERE entry_id = ?').all(run.journalEntryId);
    const size = Math.abs(run.deltaRappen);
    assert.deepEqual([lines.length, lines.some((l) => l.d === size), lines.some((l) => l.c === size)], [2, true, true]);
  });
}

test('23 cartons at 38.00: 874.00 and 154.00, where the run without the value booked 1012.00 and 292.00', () => {
  const plain = cartons();
  const without = must(plain.call('inventory_valuation_create', { asOf: END, idempotencyKey: 'c' })).run;
  assert.deepEqual([without.totalValueRappen, without.deltaRappen], [101200, 29200]);

  const b = cartons();
  const netRealisableValues = { [b.item]: 3800 };
  const seen = b.shown(END, netRealisableValues);
  assert.deepEqual([seen.totalValueMinor, seen.totalWriteDownMinor, seen.givenValues[0].lowers], [87400, 13800, true]);
  const draft = must(b.call('inventory_valuation_create', { asOf: END, netRealisableValues, idempotencyKey: 'c' }));
  assert.deepEqual([draft.givenValues[0].recorded, offOf(draft.lines, b.item)], [true, 13800]);
  const posted = must(b.call('inventory_valuation_post', { runId: draft.run.id, idempotencyKey: 'p' })).run;
  assert.deepEqual([posted.totalValueRappen, posted.deltaRappen], [87400, 15400]);

  // The value stands from here on: it is in the field of the next run, which books nothing back up.
  const next = b.shown(JAN);
  assert.deepEqual([next.items[0].standingWriteDown.unitValueMinor, next.totalValueMinor], [3800, 87400]);
  assert.equal(must(b.call('inventory_valuation_create', { asOf: JAN, idempotencyKey: 'c2' })).run.deltaRappen, 0);
});

test('a value recorded in the preview is in the run started from it, with nothing given to the run', () => {
  const b = cartons();
  must(b.call('inventory_writedown_set', { itemId: b.item, asOf: END, netRealisableValueMinor: 3800, idempotencyKey: 'w' }));
  assert.equal(b.shown(END).totalWriteDownMinor, 13800);
  const { run } = must(b.call('inventory_valuation_create', { asOf: END, idempotencyKey: 'c' }));
  assert.equal(must(b.call('inventory_valuation_post', { runId: run.id, idempotencyKey: 'p' })).run.deltaRappen, 15400);
});

test('a run nothing is typed for books what the preview shows: a place keeps its own value, a value taken back is gone', () => {
  for (const method of ['weighted_average', 'fifo']) {
    const b = company({ method });
    const item = b.itemIds[0];
    let k = 0;
    const call = (name, input) => must(handleRest(name, { workspaceId: b.ws, ...input, ...(/create|post|set$|release/.test(name) ? { idempotencyKey: `k${k++}` } : {}) }, { ...b.shared, actor: 'user_1' }).body);
    const { id: warehouseId } = b.db.prepare('SELECT warehouse_id AS id FROM stock_location WHERE id = ?').get(b.locationId);
    const { location } = must(inventory.locationCreate(b.ctx, { warehouseId, code: 'FIL', name: 'Filiale', idempotencyKey: b.key() }));
    for (const locationId of [b.locationId, location.id]) {
      must(inventory.inventoryMove(b.ctx, { itemId: item, locationId, qty: 10, movementType: 'receipt', unitCostMinor: 1500, effectiveDate: DAY, idempotencyKey: b.key() }));
    }
    call('inventory_writedown_set', { itemId: item, asOf: '2026-12-10', netRealisableValueMinor: 900 });
    call('inventory_writedown_set', { itemId: item, locationId: location.id, asOf: '2026-12-15', netRealisableValueMinor: 1200, allowIncrease: true });
    const statements = () => b.db.prepare('SELECT COUNT(*) AS n FROM inventory_writedown WHERE workspace_id = ?').get(b.ws).n;
    const before = statements();
    assert.equal(call('inventory_valuation_preview', { asOf: END, itemIds: [item] }).totalValueMinor, 21000);
    const { run } = call('inventory_valuation_create', { asOf: END });
    assert.equal(call('inventory_valuation_post', { runId: run.id }).run.totalValueRappen, 21000);
    assert.equal(statements(), before, 'the run states nothing by itself');
    // Stated for the run's day, the same 9.00 would hold in the place too: why the Studio never hands over what stands.
    assert.equal(call('inventory_valuation_preview', { asOf: END, valueByLocation: true, netRealisableValues: { [item]: 900 } }).totalValueMinor, 18000);

    call('inventory_writedown_release', { itemId: item, asOf: '2027-01-15' });
    call('inventory_writedown_release', { itemId: item, locationId: location.id, asOf: '2027-01-15' });
    assert.equal(call('inventory_valuation_create', { asOf: JAN }).run.totalValueRappen, 30000);
  }
});

test('reading writes nothing; the same draft and the same post again change no row; no other company sees the value', () => {
  const b = cartons();
  const other = cartons({ shared: b.shared });
  const tables = ['inventory_writedown', 'inventory_valuation_run', 'inventory_valuation_line', 'journal_entry'];
  const rows = () => tables.map(b.count);
  const netRealisableValues = { [b.item]: 3800 };
  const before = rows();
  b.shown(END, netRealisableValues);
  assert.deepEqual(rows(), before);
  const create = () => must(b.call('inventory_valuation_create', { asOf: END, netRealisableValues, idempotencyKey: 'c' }));
  const { run } = create();
  const post = () => must(b.call('inventory_valuation_post', { runId: run.id, idempotencyKey: 'p' }));
  const { run: posted } = post();
  const after = rows();
  assert.equal(create().run.id, run.id);
  assert.equal(post().run.journalEntryId, posted.journalEntryId);
  assert.deepEqual(rows(), after);
  assert.throws(() => b.db.prepare('UPDATE inventory_writedown SET unit_value_rappen = 1 WHERE workspace_id = ?').run(b.ws));
  assert.throws(() => b.db.prepare('DELETE FROM inventory_writedown WHERE workspace_id = ?').run(b.ws));

  assert.equal(other.count('inventory_writedown'), 0);
  assert.equal(other.shown(END).totalWriteDownMinor, 0);
  assert.equal(other.call('inventory_valuation_create', { asOf: END, netRealisableValues, idempotencyKey: 'x' }).error, 'not_found');
});

test('a value for a day under a later run: shown in the draft, refused at the post, nothing recorded, and booked once the later run is reversed', () => {
  const b = cartons();
  const later = must(b.call('inventory_valuation_create', { asOf: JAN, idempotencyKey: 'l' })).run;
  must(b.call('inventory_valuation_post', { runId: later.id, idempotencyKey: 'lp' }));
  const given = { asOf: END, netRealisableValues: { [b.item]: 3800 } };
  const rows = () => ['inventory_writedown', 'journal_entry'].map(b.count);

  const draft = must(b.call('inventory_valuation_create', { ...given, idempotencyKey: 'c' }));
  assert.deepEqual([draft.run.totalValueRappen, offOf(draft.lines, b.item)], [87400, 13800]);
  assert.deepEqual(draft.run.runsToReverse.map((r) => r.runId), [later.id]);
  const before = rows();
  const refused = b.call('inventory_valuation_post', { runId: draft.run.id, idempotencyKey: 'p' });
  assert.deepEqual([refused.error, refused.runsToReverse.map((r) => [r.runId, r.asOf])], ['later_run_booked', [[later.id, JAN]]]);
  assert.deepEqual(rows(), before);

  must(b.call('inventory_valuation_reverse', { runId: later.id, idempotencyKey: 'r' }));
  const seen = b.shown(END, given.netRealisableValues);
  const again = must(b.call('inventory_valuation_create', { ...given, idempotencyKey: 'c2' })).run;
  const posted = must(b.call('inventory_valuation_post', { runId: again.id, idempotencyKey: 'p2' })).run;
  assert.deepEqual([seen.totalValueMinor, posted.totalValueRappen, posted.deltaRappen], [87400, 87400, 15400]);
  // The later day is valued again and keeps the value: nothing is left over.
  const redo = must(b.call('inventory_valuation_create', { asOf: JAN, idempotencyKey: 'l2' })).run;
  assert.deepEqual([redo.totalValueRappen, redo.deltaRappen], [87400, 0]);
});

test('a company that asks for a reason: the run is refused until it has one, and keeps it with the value', () => {
  const b = cartons();
  must(settingsSet(b.ctx, { key: 'valuation.writedown_reason_required', value: 'on', idempotencyKey: b.key() }));
  const input = { asOf: END, netRealisableValues: { [b.item]: 3800 } };
  const refused = b.call('inventory_valuation_create', { ...input, idempotencyKey: 'c1' });
  assert.deepEqual([refused.error, b.count('inventory_valuation_run'), b.count('inventory_writedown')], ['reason_required', 0, 0]);
  must(b.call('inventory_valuation_create', { ...input, writeDownReason: 'Karton nass', idempotencyKey: 'c2' }));
  assert.equal(b.db.prepare('SELECT reason FROM inventory_writedown WHERE workspace_id = ?').get(b.ws).reason, 'Karton nass');
});

test('a value above the one that stands is refused for the run and in what the screen reads', () => {
  const b = cartons();
  must(b.call('inventory_writedown_set', { itemId: b.item, asOf: END, netRealisableValueMinor: 3800, idempotencyKey: 'w' }));
  for (const name of ['inventory_valuation_preview', 'inventory_valuation_create']) {
    const no = b.call(name, { asOf: END, netRealisableValues: { [b.item]: 4000 }, idempotencyKey: 'c' });
    assert.deepEqual([no.error, no.itemId], ['write_down_stands', b.item], name);
  }
});
