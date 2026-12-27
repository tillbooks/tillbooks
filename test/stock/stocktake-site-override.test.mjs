// @ts-nocheck
/**
 * D299 rule 1b on a count (G3 critic r3 LOW observation, 20.12.2026): a counted surplus on a line whose warehouse
 * refuses the item (`not_kept`, or a `refuse` purchase block) used to refuse the whole stocktake commit with no way
 * out, so the person could not book what they physically found. Now:
 *
 *  - without an override the refusal names every such line (lineId, item, location, warehouse), and the commit stays
 *    ALL OR NOTHING (today's behaviour): no line of the count books, the session stays open;
 *  - the person asks the override per line (`overrides`), decided by the ONE chokepoint (`decideSiteMovement`:
 *    `items.blocks.override`, `override_item_block`, the reason under `by_right_reason`) and recorded exactly once;
 *  - a rule firing and the agent seat cannot override;
 *  - with the keys off a book runs byte-identical (D278), the `overrides` ask included.
 *
 * Both count engines: D01 `stock_stocktake_commit` (lines by item x location) and J04 `inventory_stocktake_commit`
 * (lines by lineId). Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';

function setup({ siteRecords = 'on', notKept = true } = {}) {
  const w = book({ registered: false });
  const north = w.must('warehouse_create', { code: 'NORD', name: 'Lager Nord', idempotencyKey: w.key('wn') }).warehouse.id;
  const south = w.must('warehouse_create', { code: 'SUED', name: 'Lager Süd', idempotencyKey: w.key('ws') }).warehouse.id;
  const locNorth = w.must('location_create', { warehouseId: north, code: 'N1', name: 'Regal N1', idempotencyKey: w.key('ln') }).location.id;
  const locSouth = w.must('location_create', { warehouseId: south, code: 'S1', name: 'Regal S1', idempotencyKey: w.key('ls') }).location.id;
  const itemId = w.must('create_item', { name: 'Zählartikel', defaultUnitPriceMinor: 2500, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it') }).item.id;
  const otherId = w.must('create_item', { name: 'Zählartikel Zwei', defaultUnitPriceMinor: 900, kind: 'product', stockType: 'stocked', idempotencyKey: w.key('it2') }).item.id;
  // Stock lands while every warehouse still keeps both items; NORTH is emptied of the first item before it stops
  // keeping it (a site with stock on hand cannot turn not_kept: stock_type_in_use).
  for (const [item, loc, qty] of [[itemId, locNorth, 3], [otherId, locNorth, 2], [otherId, locSouth, 4]]) {
    w.must('stock_move', { itemId: item, locationId: loc, qty, reason: 'receipt', unitCostMinor: 1200, movedAt: '2026-07-01', idempotencyKey: w.key('rc') });
  }
  w.must('stock_move', { itemId, locationId: locNorth, qty: 3, reason: 'issue', movedAt: '2026-07-02', idempotencyKey: w.key('is') });
  w.must('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: w.key('s') });
  if (notKept) w.must('item_site_set', { itemId, warehouseId: north, stockType: 'not_kept', idempotencyKey: w.key('nk') });
  if (siteRecords !== 'on') w.must('settings_set', { key: 'items.site_records', value: siteRecords, idempotencyKey: w.key('s2') });
  return { w, north, south, locNorth, locSouth, itemId, otherId };
}
const movementRows = (w) =>
  w.store.db.prepare('SELECT item_id, location_id, qty, reason, ref_kind FROM stock_movement WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => ({ ...r }));
const overrideRows = (w) =>
  w.store.db.prepare('SELECT item_id, line_kind, line_id, scope, reason FROM item_block_override WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => ({ ...r }));
const overrideOn = (w, value = 'by_right_reason') => w.must('settings_set', { key: 'items.blocks.override', value, idempotencyKey: w.key('ov') });
const asAgent = (w, verb, input) => getAction(verb).run({ ...w.ctx, actor: 'agent' }, { workspaceId: w.workspaceId, ...input });
/** The agent seat on the built-in agent role (as the r3 probe R3-1b-seat-role sets it up): override_item_block is not in it. */
function agentSeatOnAgentRole(w) {
  w.must('invite_member', { email: 'zweite@beispiel.ch', role: 'bookkeeper', idempotencyKey: w.key('inv') });
  const seat = w.must('list_members', {}).members.find((m) => m.actorId === 'agent');
  w.must('set_role', { memberId: seat.memberId, role: 'agent' });
}

/** A D01 count of NORTH at 10.07.2026: 2 of the not_kept item found on an empty shelf (surplus), the other item 1 short. */
function d01Count(fx) {
  const { w, locNorth, itemId, otherId } = fx;
  const sessionId = w.must('stock_stocktake_open', { frozenAt: '2026-07-10', locationId: locNorth, idempotencyKey: w.key('op') }).session.id;
  w.must('stock_stocktake_count', { sessionId, itemId, locationId: locNorth, countedQty: 2 });
  w.must('stock_stocktake_count', { sessionId, itemId: otherId, locationId: locNorth, countedQty: 1 });
  return sessionId;
}

// --- D01 stock_stocktake_commit ------------------------------------------------------------------------------------

test('D01: a surplus in a not_kept warehouse is refused naming the line, item and warehouse; no line books (all or nothing)', () => {
  const fx = setup();
  const { w, north, locNorth, itemId } = fx;
  const sessionId = d01Count(fx);
  const before = movementRows(w);
  const refused = w.run('stock_stocktake_commit', { sessionId, idempotencyKey: w.key('cm') });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'item_not_kept_here');
  assert.equal(refused.sessionId, sessionId);
  assert.equal(typeof refused.lineId, 'string');
  assert.deepEqual(refused.lines, [{ lineId: refused.lineId, itemId, locationId: locNorth, warehouseId: north, error: 'item_not_kept_here' }]);
  // All or nothing: the other item's shortage did not book either, and the session is still open to fix the count.
  assert.deepEqual(movementRows(w), before);
  assert.equal(w.must('stock_stocktake_report', { sessionId }).session.status, 'open');
});

test('D01: the same count with the per-line override commits, writing the override row once; a replay adds nothing', () => {
  const fx = setup();
  const { w, locNorth, itemId, otherId } = fx;
  overrideOn(w);
  const sessionId = d01Count(fx);
  const overrides = [{ itemId, locationId: locNorth, overrideReason: 'Bei der Inventur gefunden' }];
  // Under by_right_reason the reason is required, and the refusal still names the line.
  const reasonless = w.run('stock_stocktake_commit', { sessionId, overrides: [{ itemId, locationId: locNorth }], idempotencyKey: w.key('cm0') });
  assert.equal(reasonless.error, 'reason_required');
  assert.equal(reasonless.lines[0].itemId, itemId);
  // A line that is not in the session is refused, not silently ignored.
  assert.equal(w.run('stock_stocktake_commit', { sessionId, overrides: [{ itemId: otherId, locationId: 'loc_nirgends' }], idempotencyKey: w.key('cm1') }).error, 'not_found');
  assert.deepEqual(overrideRows(w), []);

  const key = w.key('cm');
  const done = w.must('stock_stocktake_commit', { sessionId, overrides, idempotencyKey: key });
  assert.equal(done.movementsMinted, 2);
  const minted = movementRows(w).filter((m) => m.ref_kind === 'stocktake');
  assert.deepEqual(minted.map((m) => [m.item_id, m.qty]).sort(), [[itemId, 2], [otherId, -1]].sort());
  const rows = overrideRows(w);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item_id, itemId);
  assert.equal(rows[0].line_kind, 'stock_movement');
  assert.equal(rows[0].scope, 'site_stock_type');
  assert.equal(rows[0].reason, 'Bei der Inventur gefunden');
  assert.ok(done.movementIds.includes(rows[0].line_id));

  const movementsAfter = movementRows(w);
  const replay = w.must('stock_stocktake_commit', { sessionId, overrides, idempotencyKey: key });
  assert.deepEqual(replay, done);
  assert.deepEqual(movementRows(w), movementsAfter);
  assert.equal(overrideRows(w).length, 1);
});

test('D01: with items.blocks.override off the ask is refused as without one (override: off), naming the line', () => {
  const fx = setup();
  const { w, locNorth, itemId } = fx;
  const sessionId = d01Count(fx);
  const before = movementRows(w);
  const r = w.run('stock_stocktake_commit', { sessionId, overrides: [{ itemId, locationId: locNorth, overrideReason: 'Fund' }], idempotencyKey: w.key('cm') });
  assert.equal(r.error, 'item_not_kept_here');
  assert.equal(r.override, 'off');
  assert.equal(r.lines.length, 1);
  assert.deepEqual(movementRows(w), before);
});

test('D01: the override is refused inside a rule firing (person_only) and for the agent seat; both write nothing', () => {
  const fx = setup();
  const { w, locNorth, itemId } = fx;
  overrideOn(w);
  const sessionId = d01Count(fx);
  const overrides = [{ itemId, locationId: locNorth, overrideReason: 'Fund' }];
  const before = movementRows(w);
  const fired = withinAutomationFire('automation_rule', () => w.run('stock_stocktake_commit', { sessionId, overrides, idempotencyKey: w.key('rule') }));
  assert.equal(fired.ok, false);
  assert.equal(fired.error, 'item_not_kept_here');
  assert.equal(fired.override, 'person_only');
  const agent = asAgent(w, 'stock_stocktake_commit', { sessionId, overrides, idempotencyKey: w.key('agent') });
  assert.equal(agent.ok, false);
  assert.equal(agent.error, 'person_only');
  assert.deepEqual(movementRows(w), before);
  assert.deepEqual(overrideRows(w), []);
  assert.equal(w.must('stock_stocktake_report', { sessionId }).session.status, 'open');
});

// --- J04 inventory_stocktake_commit --------------------------------------------------------------------------------

/** A J04 count of NORTH: the not_kept item found with 2 more, the other item 1 short; a person approves both. */
function j04Count(fx) {
  const { w, locNorth, itemId, otherId } = fx;
  const s = w.must('inventory_stocktake_create', { type: 'full', freezeAt: '2026-07-10', locationIds: [locNorth], includeZeroQty: true, idempotencyKey: w.key('jc') });
  w.must('inventory_stocktake_count', {
    sessionId: s.session.id,
    lines: [
      { itemId, locationId: locNorth, countedQty: 2 },
      { itemId: otherId, locationId: locNorth, countedQty: 1 },
    ],
    idempotencyKey: w.key('jn'),
  });
  w.must('inventory_stocktake_approve_lines', { sessionId: s.session.id, lineIds: 'all_review_required', idempotencyKey: w.key('ja') });
  const lines = w.must('inventory_stocktake_get', { sessionId: s.session.id }).lines;
  return { sessionId: s.session.id, surplusLine: lines.find((l) => l.itemId === itemId).id };
}

test('J04: a surplus in a not_kept warehouse is refused naming the line; the override commits it once; a replay adds nothing', () => {
  const fx = setup();
  const { w, north, locNorth, itemId } = fx;
  const { sessionId, surplusLine } = j04Count(fx);
  const before = movementRows(w);
  const refused = w.run('inventory_stocktake_commit', { sessionId, idempotencyKey: w.key('jr') });
  assert.equal(refused.error, 'item_not_kept_here');
  assert.deepEqual(refused.lines, [{ lineId: surplusLine, itemId, locationId: locNorth, warehouseId: north, error: 'item_not_kept_here' }]);
  assert.deepEqual(movementRows(w), before);

  overrideOn(w);
  agentSeatOnAgentRole(w);
  const agent = asAgent(w, 'inventory_stocktake_commit', { sessionId, overrides: [{ lineId: surplusLine, overrideReason: 'Fund' }], idempotencyKey: w.key('jag') });
  assert.equal(agent.ok, false);
  const fired = withinAutomationFire('automation_rule', () =>
    w.run('inventory_stocktake_commit', { sessionId, overrides: [{ lineId: surplusLine, overrideReason: 'Fund' }], idempotencyKey: w.key('jrule') }),
  );
  assert.equal(fired.override, 'person_only');
  assert.deepEqual(movementRows(w), before);
  assert.deepEqual(overrideRows(w), []);

  const key = w.key('jok');
  const done = w.must('inventory_stocktake_commit', { sessionId, overrides: [{ lineId: surplusLine, overrideReason: 'Bei der Inventur gefunden' }], idempotencyKey: key });
  assert.equal(done.movementsMinted, 2);
  const rows = overrideRows(w);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item_id, itemId);
  assert.equal(rows[0].reason, 'Bei der Inventur gefunden');
  const after = movementRows(w);
  assert.deepEqual(w.must('inventory_stocktake_commit', { sessionId, overrides: [{ lineId: surplusLine, overrideReason: 'Bei der Inventur gefunden' }], idempotencyKey: key }), done);
  assert.deepEqual(movementRows(w), after);
  assert.equal(overrideRows(w).length, 1);
});

// --- D278: the keys off --------------------------------------------------------------------------------------------

/** Both count engines over one book; answers what a person could see change. */
function countScenario(fx, withAsk) {
  const { w, locNorth, itemId } = fx;
  const answers = [];
  const note = (r) => answers.push({ ok: r.ok, error: r.error ?? null, warnings: r.warnings ?? null, minted: r.movementsMinted ?? null });
  const s1 = w.must('stock_stocktake_open', { frozenAt: '2026-07-10', locationId: locNorth, idempotencyKey: 'k-op' }).session.id;
  w.must('stock_stocktake_count', { sessionId: s1, itemId, locationId: locNorth, countedQty: 2 });
  w.must('stock_stocktake_count', { sessionId: s1, itemId: fx.otherId, locationId: locNorth, countedQty: 1 });
  note(w.run('stock_stocktake_commit', { sessionId: s1, ...(withAsk ? { overrides: [{ itemId, locationId: locNorth, overrideReason: 'Fund' }] } : {}), idempotencyKey: 'k-cm' }));
  const s2 = w.must('inventory_stocktake_create', { type: 'full', freezeAt: '2026-07-12', locationIds: [locNorth], idempotencyKey: 'k-jc' }).session.id;
  w.must('inventory_stocktake_count', {
    sessionId: s2,
    lines: [
      { itemId, locationId: locNorth, countedQty: 7 },
      { itemId: fx.otherId, locationId: locNorth, countedQty: 1 },
    ],
    idempotencyKey: 'k-jn',
  });
  w.must('inventory_stocktake_approve_lines', { sessionId: s2, lineIds: 'all_review_required', idempotencyKey: 'k-ja' });
  const line = w.must('inventory_stocktake_get', { sessionId: s2 }).lines.find((l) => l.itemId === itemId).id;
  note(w.run('inventory_stocktake_commit', { sessionId: s2, ...(withAsk ? { overrides: [{ lineId: line, overrideReason: 'Fund' }] } : {}), idempotencyKey: 'k-jcm' }));
  const rows = movementRows(w).map(({ qty, reason, ref_kind }) => ({ qty, reason, ref_kind }));
  return JSON.stringify({ answers, rows, overrides: overrideRows(w) });
}

test('D278: with the keys off, a book with a hidden not_kept row counts byte-identical to a plain one, the override ask included', () => {
  const plain = setup({ siteRecords: 'off', notKept: false });
  const hidden = setup({ siteRecords: 'off' });
  for (const k of ['inventory.negative_by_site', 'items.blocks.override']) {
    assert.equal(hidden.w.must('settings_get', { key: k }).value ?? 'off', 'off');
  }
  const a = countScenario(plain, false);
  const b = countScenario(hidden, true);
  assert.equal(b, a);
  assert.ok(!a.includes('item_not_kept_here') && !a.includes('"ok":false') && a.includes('"overrides":[]'), a);
});
