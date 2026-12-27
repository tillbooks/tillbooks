// Shared by the tests of the fourth write-down (docs/specs/critic/writedown-v4.md): a synthetic book, and runs as a version
// without statements booked them. Everything goes through the REST twin, the door the Studio uses.
import assert from 'node:assert/strict';

import { freshCtx, must, rest, seedItem, locationOf, gl } from './writedown-helpers.mjs';
import * as inv from '../../dist/core/inventory/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';

let ms = Date.parse('2027-02-10T08:00:00.000Z');
/** Every reading is a second later, so «recorded after» is a fact and not a tie. */
export const ticking = { now: () => new Date((ms += 1000)).toISOString() };
let k = 0;
export const key = (p = 'k') => `${p}-${(k += 1)}`;

export function world(method = 'weighted_average', over = {}) {
  const w = freshCtx(over.name ?? 'Muster AG', { deps: over.deps ?? { store: new SqliteStore({ clock: ticking }), clock: ticking, ids: systemIdGen } });
  const itemId = seedItem(w.ctx, over.item ?? 'kabel');
  if (method === 'fifo') must(inv.inventoryValuationSetDefault(w.ctx, { method, effectiveFrom: '2025-01-01', idempotencyKey: key('m') }), 'method');
  if (method === 'standard_cost') {
    must(inv.inventoryValuationMethodSetEnabled(w.ctx, { method, enabled: true, idempotencyKey: key('en') }), 'enable');
    must(inv.inventoryValuationSetItemMethod(w.ctx, { itemId, method, standardCostMinor: over.standard ?? 1000, effectiveFrom: '2025-01-01', idempotencyKey: key('sc') }), 'std');
  }
  const B = must(upsertStockLocation(w.ctx, { name: 'Halle B', idempotencyKey: key('l') }), 'B').location.id;
  return { ...w, method, itemId, A: locationOf(w.ctx), B };
}

export const buy = (w, at, qty, unit, date, over = {}) =>
  must(inv.inventoryMove(w.ctx, { itemId: w.itemId, locationId: at, qty, movementType: 'receipt', unitCostMinor: unit, effectiveDate: date, idempotencyKey: key('in'), ...over }), 'buy');
export const sell = (w, at, qty, date, over = {}) =>
  must(inv.inventoryMove(w.ctx, { itemId: w.itemId, locationId: at, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: key('out'), ...over }), 'sell');
export const move = (w, from, to, qty, date, over = {}) =>
  must(inv.inventoryTransfer(w.ctx, { itemId: w.itemId, fromLocationId: from, toLocationId: to, qty, effectiveDate: date, idempotencyKey: key('tr'), ...over }), 'move');

export const set = (w, value, asOf, over = {}) => rest(w, 'inventory_writedown_set', { itemId: w.itemId, asOf, netRealisableValueMinor: value, idempotencyKey: key('s'), ...over });
export const release = (w, asOf, over = {}) => rest(w, 'inventory_writedown_release', { itemId: w.itemId, asOf, idempotencyKey: key('r'), ...over });
export const shown = (w, asOf, over = {}) => must(rest(w, 'inventory_valuation_preview', { asOf, ...over }), 'preview').totalValueMinor;
export const create = (w, asOf, over = {}) => rest(w, 'inventory_valuation_create', { asOf, idempotencyKey: key('c'), ...over });
export const post = (w, runId) => rest(w, 'inventory_valuation_post', { runId, idempotencyKey: key('p') });
export const back = (w, runId) => rest(w, 'inventory_valuation_reverse', { runId, idempotencyKey: key('v') });
export const ledger = (w, asOf = '9999-12-31') => gl(w.ctx, '1200', asOf);

/** Draft and post one run: its value and what it booked. A refusal comes back as it is. */
export function run(w, asOf, over = {}) {
  const draft = create(w, asOf, over);
  if (draft.ok !== true) return draft;
  const out = post(w, draft.run.id);
  return out.ok === true ? { ...out, id: out.run.id, value: out.run.totalValueRappen, delta: out.run.deltaRappen } : out;
}

/** What a run booked, as [value, change]; fails when it was refused. */
export function booked(w, asOf, over = {}) {
  const out = must(run(w, asOf, over), `run ${asOf}`);
  assert.equal(shown(w, asOf), out.value, 'what the preview shows is what was booked');
  return [out.value, out.delta];
}

export const ask = (w, asOf, lines) => rest(w, 'inventory_writedown_takeover_preview', { asOf, ...(lines === undefined ? {} : { lines }) });
/** Answer for the one item: a value in Rappen, or 'cost'. Looks first, as a person does. */
export function answer(w, asOf, value, over = {}) {
  const seen = must(ask(w, asOf), 'the question').seen;
  return rest(w, 'inventory_writedown_takeover', { asOf, lines: [{ itemId: over.itemId ?? w.itemId, ...(value === 'cost' ? { atCost: true } : { netRealisableValueMinor: value }) }], seen, idempotencyKey: over.key ?? key('t') });
}

export const lock = (w, period) =>
  w.ctx.store.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, ?, 'hard', '2027-02-01', 'u', 'year_close')").run(w.workspaceId, period);

/**
 * A run as a version without statements booked it: it compared the item with the one value it was given (weighted average,
 * standard cost) or each place (FIFO), wrote the mark on its lines and nothing anywhere else. Acts recorded before are put
 * aside while it books and come back after, because that version did not know them.
 */
export function oldRun(w, asOf, value) {
  const db = w.ctx.store.db;
  db.exec('DROP TRIGGER IF EXISTS inventory_writedown_no_delete; DROP TRIGGER IF EXISTS inventory_valuation_line_no_update;');
  const acts = db.prepare('SELECT * FROM inventory_writedown').all();
  const old = db.prepare('SELECT id FROM inventory_valuation_line WHERE write_down_rappen IS NULL').all().map((l) => l.id);
  db.exec('DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = 0 WHERE write_down_rappen IS NULL;');
  const values = value === undefined ? {} : typeof value === 'number' ? { [w.itemId]: value } : value;
  for (const [itemId, v] of Object.entries(values)) {
    const places = w.method === 'fifo' ? db.prepare('SELECT DISTINCT location_id AS id FROM stock_movement WHERE item_id = ? AND moved_at <= ?').all(itemId, asOf).map((p) => ({ locationId: p.id })) : [{}];
    for (const at of places) {
      const out = inv.inventoryWriteDownSet(w.ctx, { itemId, asOf, netRealisableValueMinor: v, idempotencyKey: key('old'), ...at });
      if (!out.ok) assert.ok(['value_not_below_cost', 'nothing_to_write_down'].includes(out.error), JSON.stringify(out));
    }
  }
  const draft = must(inv.inventoryValuationCreate(w.ctx, { asOf, idempotencyKey: key('oc') }), 'old draft');
  const out = must(inv.inventoryValuationPost(w.ctx, { runId: draft.run.id, idempotencyKey: key('op') }), 'old post');
  db.exec('DELETE FROM inventory_writedown;');
  const line = db.prepare('UPDATE inventory_valuation_line SET write_down_rappen = NULL WHERE id = ?');
  for (const id of old) line.run(id);
  db.prepare('UPDATE inventory_valuation_line SET write_down_rappen = NULL WHERE run_id = ?').run(out.run.id);
  db.prepare("UPDATE inventory_valuation_run SET ledger_fingerprint = substr(ledger_fingerprint, 1, instr(ledger_fingerprint || '|', '|') - 1) WHERE id = ?").run(out.run.id);
  for (const a of acts) {
    const cols = Object.keys(a);
    db.prepare(`INSERT INTO inventory_writedown (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(a));
  }
  return { id: out.run.id, value: out.run.totalValueRappen, delta: out.run.deltaRappen };
}

/** W of the paper: 100 at 10.00 in one place. */
export function W(over) {
  const w = world('weighted_average', over);
  buy(w, w.A, 100, 1000, '2025-03-02');
  return w;
}
/** F of the paper: FIFO, A 100 at 10.00, B 100 at 2.00. */
export function F(over) {
  const w = world('fifo', over);
  buy(w, w.A, 100, 1000, '2025-03-02');
  buy(w, w.B, 100, 200, '2025-03-02');
  return w;
}
