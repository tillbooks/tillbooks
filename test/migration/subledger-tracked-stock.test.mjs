/**
 * G09 `inventory`, lot and serial tracked stock (D268, 10.12.2026). THE MONEY PATH.
 * Every item, lot, serial number, quantity and figure below is synthetic, invented for this file.
 *
 * The invariants (drafted by the capability author; a NON-AUTHOR critic must confirm each bites):
 *   T1 NOTHING POSTS: a committed tracked stock step adds no journal entry; the GL half is A04's one entry.
 *   T2 ZERO TOLERANCE: tracked stock one Rappen off the A04 stock line refuses the commit and leaves NOTHING,
 *      the lot and serial masters and the tracking mode included.
 *   T3 TIES PER LOT: the quantity per item, location and lot equals the file, to the unit, and the value ties
 *      to the control account at zero difference. A serial is one unit in one place.
 *   T4 IDEMPOTENT ON ROWS: the same key replays; a second plan over the same file creates no movement, no lot
 *      and no serial.
 *   T5 THE TRIAL IS DISCARDED: preview, trial load and check leave no movement, lot or serial behind.
 *   T6 §H-TENANT: a lot or serial of the same number on the same SKU in another workspace is neither matched
 *      nor moved.
 *   T7 ROLLBACK compensates on the same lot and serial, posts nothing, and a re-commit does not double.
 * Plus every refusal D268 names, the three settings, and the retired refusal `lot_tracked_item`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { grantRealBackup } from './backup-support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};
const count = (deps, wid, table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(wid).n;

function ws(seed, deps = freshDeps()) {
  const { workspaceId } = mintWorkspace(deps, `Lager ${seed} AG`, `${seed}-ws`);
  return { deps, wid: workspaceId };
}

const itemId = (deps, wid, sku) => deps.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND item_sku = ?').get(wid, sku).id;
const modeOf = (deps, wid, sku) => deps.store.db.prepare('SELECT tracking_mode AS m FROM item WHERE workspace_id = ? AND item_sku = ?').get(wid, sku).m;

/** A stockable item, tracked as `mode` (J01 `item_set_tracking_mode`; `none` leaves it untracked). */
function item(deps, wid, sku, name, mode = 'none') {
  must(call(deps, 'create_item', { workspaceId: wid, name, sku, kind: 'product', trackStock: true, defaultUnitPriceMinor: 900, idempotencyKey: `item-${sku}` }), 'create_item');
  const id = itemId(deps, wid, sku);
  if (mode !== 'none') must(call(deps, 'item_set_tracking_mode', { workspaceId: wid, itemId: id, mode, idempotencyKey: `mode-${sku}` }), 'item_set_tracking_mode');
  return id;
}

/** A04's opening entry with the stock line at `stockMinor` (the figure the sub-ledger must equal). */
function opening(deps, wid, stockMinor, key = 'ob') {
  return must(
    call(deps, 'set_opening_balances', {
      workspaceId: wid,
      asOf: '2026-01-01',
      lines: [
        { account: '1200', debitMinor: stockMinor, creditMinor: 0 },
        { account: '2800', debitMinor: 0, creditMinor: stockMinor },
      ],
      idempotencyKey: key,
    }),
    'set_opening_balances',
  );
}

function seedStep(deps, wid, seed, csv) {
  const up = must(
    call(deps, 'files_upload', { workspaceId: wid, title: `Bestand ${seed}`, filename: `${seed}.csv`, mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: `${seed}-up` }),
    'files_upload',
  );
  const planId = must(call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: `${seed}-plan` }), 'plan').planId;
  const discovered = must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const scope = must(call(deps, 'migration_set_scope', { workspaceId: wid, planId, classes: [{ dataClass: 'inventory', include: true }], idempotencyKey: `${seed}-scope` }), 'scope');
  assert.equal(scope.steps.length, 1, `the file was not routed to the inventory class: ${JSON.stringify(discovered)}`);
  return { planId, stepId: scope.steps[0].stepId, discovered };
}

const preview = (deps, wid, s) => must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview');
const trial = (deps, wid, s, key) => must(call(deps, 'migration_trial_load_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key }), 'trial');
const check = (deps, wid, s, key) => must(call(deps, 'migration_check_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, against: 'testmandant', idempotencyKey: key }), 'check');

/** The money-path commit: the first call stages, then approval bound to the check hash and a backup. */
function commitGated(deps, wid, s, key) {
  const first = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key });
  if (first.ok !== true || first.staged !== true) return first;
  grantRealBackup(deps, s.planId);
  must(call({ ...deps, actor: 'studio' }, 'migration_record_approval', { workspaceId: wid, planId: s.planId, stepId: s.stepId, checkHash: first.checkHash, idempotencyKey: `${key}-appr` }), 'approval');
  return call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key });
}

/** Everything a stock takeover could leave behind: the sub-ledger, J01's masters and the journal. */
const footprint = (deps, wid) => ({
  stock: count(deps, wid, 'stock_movement'),
  lot: count(deps, wid, 'lot'),
  serial: count(deps, wid, 'serial'),
  journal: count(deps, wid, 'journal_entry'),
  lines: deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(wid).n,
});

/** On-hand per lot and location, straight from the ledger: `{ 'L-1@Default Location': 40, ... }`. */
function byLot(deps, wid, sku) {
  const rows = deps.store.db
    .prepare(
      `SELECT l.number AS lot, s.name AS loc, SUM(m.qty) AS q
         FROM stock_movement m
         JOIN item i ON i.id = m.item_id AND i.workspace_id = m.workspace_id
         JOIN lot l ON l.id = m.lot_id AND l.workspace_id = m.workspace_id
         JOIN stock_location s ON s.id = m.location_id AND s.workspace_id = m.workspace_id
        WHERE m.workspace_id = ? AND i.item_sku = ?
        GROUP BY l.number, s.name ORDER BY l.number, s.name`,
    )
    .all(wid, sku);
  return Object.fromEntries(rows.map((r) => [`${r.lot}@${r.loc}`, r.q]));
}

/** The ledger's count per serial number of an item: `{ 'SN-A001': 1, ... }`. */
function bySerial(deps, wid, sku) {
  const rows = deps.store.db
    .prepare(
      `SELECT s.number AS sn, COALESCE(SUM(m.qty), 0) AS q
         FROM serial s
         JOIN item i ON i.id = s.item_id AND i.workspace_id = s.workspace_id
         LEFT JOIN stock_movement m ON m.serial_id = s.id AND m.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND i.item_sku = ?
        GROUP BY s.number ORDER BY s.number`,
    )
    .all(wid, sku);
  return Object.fromEntries(rows.map((r) => [r.sn, r.q]));
}

const reconciled = (deps, wid) => {
  const rec = must(call(deps, 'inventory_reconciliation_report', { workspaceId: wid, asOf: '2026-01-01' }), 'reconciliation');
  assert.ok(rec.accounts.length > 0, 'the reconciliation read no control account');
  return rec.accounts;
};

const setting = (deps, wid, key, value) => must(call(deps, 'settings_set', { workspaceId: wid, key, value, idempotencyKey: `set-${key}-${value}` }), `settings_set ${key}`);

/** The refusal reasons a preview names, as `row:N:reason` strings. */
const refusalsOf = (deps, wid, s) => preview(deps, wid, s).errors;

// --- lots ------------------------------------------------------------------------------------------

// HON-1 in two lots, one of them at a second location and one already past its date; SCR-1 untracked beside it.
const LOT_CSV =
  'Artikelnummer,Lagerort,Charge,Verfalldatum,Menge,Einstandspreis,Lagerwert\n' +
  'HON-1,,L-2025-11,30.06.2027,40,3.50,\n' +
  'HON-1,,L-2024-03,2025-12-31,10,,31.00\n' +
  'HON-1,Lager B,L-2025-11,,25,3.50,\n' +
  'SCR-1,,,,100,2.50,\n';
// 140.00 + 31.00 + 87.50 + 250.00 = 508.50
const LOT_TOTAL = 50850;

function lotWorld(seed) {
  const { deps, wid } = ws(seed);
  item(deps, wid, 'HON-1', 'Waldhonig 500 g', 'lot');
  item(deps, wid, 'SCR-1', 'Schraube M8');
  must(call(deps, 'inventory_ensure_default_location', { workspaceId: wid }), 'default location');
  must(call(deps, 'stock_location_upsert', { workspaceId: wid, name: 'Lager B', idempotencyKey: `${seed}-loc-b` }), 'location');
  return { deps, wid };
}

test('lots: the commit posts NOTHING (T1), the quantity per lot and location equals the file and the value ties at zero (T3), the trial left nothing (T5)', () => {
  const { deps, wid } = lotWorld('lt1');
  opening(deps, wid, LOT_TOTAL);
  const s = seedStep(deps, wid, 'lt1', LOT_CSV);

  const before = footprint(deps, wid);
  const p = preview(deps, wid, s);
  assert.deepEqual([p.willCreate, p.willSkip, p.errors], [4, 0, []], JSON.stringify(p));
  trial(deps, wid, s, 'lt1-trial');
  const checked = check(deps, wid, s, 'lt1-check');
  const stock = checked.controls.filter((c) => c.kind === 'stock_control');
  assert.equal(stock.length, 1, JSON.stringify(checked.controls));
  assert.equal(stock[0].status, 'passed', JSON.stringify(stock[0]));
  assert.deepEqual(footprint(deps, wid), before, 'T5: preview, trial and check must leave no movement, lot, serial or journal row');

  const res = must(commitGated(deps, wid, s, 'lt1-commit'), 'commit');
  assert.equal(res.created.length, 4);
  const after = footprint(deps, wid);
  assert.deepEqual([after.journal, after.lines], [before.journal, before.lines], 'T1: tracked stock must post nothing');
  assert.equal(after.stock, before.stock + 4, 'one opening movement per row');
  assert.equal(after.lot, before.lot + 2, 'two lots, each created once although one sits at two locations');

  // T3, quantity: per lot and location exactly the file.
  const loc = deps.store.db.prepare("SELECT name FROM stock_location WHERE workspace_id = ? AND code = 'DEFAULT'").get(wid).name;
  assert.deepEqual(byLot(deps, wid, 'HON-1'), { [`L-2024-03@${loc}`]: 10, 'L-2025-11@Lager B': 25, [`L-2025-11@${loc}`]: 40 });
  // J01's own read model agrees (it stores no quantity: this IS the sum of the movements).
  const onHand = must(call(deps, 'inventory_on_hand_by_lot', { workspaceId: wid, itemId: itemId(deps, wid, 'HON-1') }), 'on hand by lot');
  assert.deepEqual(
    Object.fromEntries(onHand.rows.map((r) => [`${r.lotNumber}@${r.locationName}`, r.qty])),
    { [`L-2024-03@${loc}`]: 10, 'L-2025-11@Lager B': 25, [`L-2025-11@${loc}`]: 40 },
    JSON.stringify(onHand.rows),
  );
  // T3, value: zero difference on every control account.
  assert.ok(reconciled(deps, wid).every((a) => a.deltaRappen === 0), JSON.stringify(reconciled(deps, wid)));

  // The masters carry the file's dates; a row without a date took the date its lot's other row gave.
  const lots = deps.store.db.prepare('SELECT number, expiry_date AS expiry, status FROM lot WHERE workspace_id = ? ORDER BY number').all(wid);
  assert.deepEqual(lots, [
    { number: 'L-2024-03', expiry: '2025-12-31', status: 'open' },
    { number: 'L-2025-11', expiry: '2027-06-30', status: 'open' },
  ]);
  // Every movement of the tracked item names its lot; the untracked one names none.
  const untagged = deps.store.db
    .prepare('SELECT COUNT(*) AS n FROM stock_movement m JOIN item i ON i.id = m.item_id WHERE m.workspace_id = ? AND i.item_sku = ? AND m.lot_id IS NULL')
    .get(wid, 'HON-1').n;
  assert.equal(untagged, 0, 'a movement of a lot tracked item carries no lot');
});

test('lots: one Rappen off the A04 stock line refuses the commit and leaves NOTHING, the lot masters included (T2)', () => {
  const { deps, wid } = lotWorld('lt2');
  opening(deps, wid, LOT_TOTAL + 1);
  const s = seedStep(deps, wid, 'lt2', LOT_CSV);
  trial(deps, wid, s, 'lt2-trial');
  const before = footprint(deps, wid);
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'lt2-commit' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.deepEqual([refused.error, refused.kind, refused.reason], ['check_failed', 'stock_control', 'stock_value_mismatch']);
  assert.deepEqual(footprint(deps, wid), before, 'T2: a refused commit must write nothing, no lot either');
});

test('lots: the same key replays and a second plan creates no movement and no lot (T4); rollback compensates per lot, posts nothing, a re-commit does not double (T7)', () => {
  const { deps, wid } = lotWorld('lt3');
  opening(deps, wid, LOT_TOTAL);
  const s = seedStep(deps, wid, 'lt3', LOT_CSV);
  trial(deps, wid, s, 'lt3-trial');
  must(commitGated(deps, wid, s, 'lt3-commit'), 'commit');
  const once = footprint(deps, wid);
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'lt3-commit' }), 'replay');
  assert.deepEqual(footprint(deps, wid), once, 'T4: a same-key replay wrote something');

  const s2 = seedStep(deps, wid, 'lt3b', LOT_CSV);
  const p2 = preview(deps, wid, s2);
  assert.deepEqual([p2.willCreate, p2.willSkip, p2.errors], [0, 4, []], JSON.stringify(p2));
  trial(deps, wid, s2, 'lt3b-trial');
  const again = must(commitGated(deps, wid, s2, 'lt3b-commit'), 'second plan');
  assert.deepEqual([again.created.length, again.skipped.length], [0, 4]);
  assert.deepEqual(footprint(deps, wid), once, 'T4: a second plan over the same file wrote something');

  // T7: the rollback takes each lot back to zero on the lot itself, and posts nothing.
  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'lt3-rb' }), 'rollback');
  const rolled = footprint(deps, wid);
  assert.deepEqual([rolled.journal, rolled.lines], [once.journal, once.lines], 'T7: a rollback posts nothing');
  assert.equal(rolled.stock, once.stock + 4, 'one compensating movement per opening');
  assert.ok(Object.values(byLot(deps, wid, 'HON-1')).every((q) => q === 0), JSON.stringify(byLot(deps, wid, 'HON-1')));
  assert.equal(rolled.lot, once.lot, 'the lot masters stay: plain master data at zero');

  // The re-commit reuses the masters and writes fresh openings, never a double.
  trial(deps, wid, s, 'lt3-trial2');
  must(commitGated(deps, wid, s, 'lt3-commit2'), 're-commit');
  assert.equal(count(deps, wid, 'lot'), once.lot, 'a re-commit made a second lot');
  const loc = deps.store.db.prepare("SELECT name FROM stock_location WHERE workspace_id = ? AND code = 'DEFAULT'").get(wid).name;
  assert.deepEqual(byLot(deps, wid, 'HON-1'), { [`L-2024-03@${loc}`]: 10, 'L-2025-11@Lager B': 25, [`L-2025-11@${loc}`]: 40 });
  assert.ok(reconciled(deps, wid).every((a) => a.deltaRappen === 0));
});

// --- serials ---------------------------------------------------------------------------------------

// A serial list has no quantity column: one row is one unit.
const SERIAL_CSV = 'Artikelnummer,Seriennummer,Einstandspreis\nLAP-1,SN-A001,1200.00\nLAP-1,SN-A002,1200.00\nLAP-1,SN-A003,1150.50\n';
const SERIAL_TOTAL = 355050;

test('serials: a list without a quantity column is routed to the class; one unit per serial, nothing posts, the value ties (T1, T3)', () => {
  const { deps, wid } = ws('sn1');
  item(deps, wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  opening(deps, wid, SERIAL_TOTAL);
  const s = seedStep(deps, wid, 'sn1', SERIAL_CSV);
  assert.ok(JSON.stringify(s.discovered).includes('inventory'), 'discovery must tag a serial list inventory');

  const before = footprint(deps, wid);
  const p = preview(deps, wid, s);
  assert.deepEqual([p.willCreate, p.errors], [3, []], JSON.stringify(p));
  trial(deps, wid, s, 'sn1-trial');
  check(deps, wid, s, 'sn1-check');
  assert.deepEqual(footprint(deps, wid), before, 'T5: the trial must leave no serial behind');

  must(commitGated(deps, wid, s, 'sn1-commit'), 'commit');
  const after = footprint(deps, wid);
  assert.deepEqual([after.journal, after.lines], [before.journal, before.lines], 'T1');
  assert.deepEqual([after.stock - before.stock, after.serial - before.serial], [3, 3]);
  assert.deepEqual(bySerial(deps, wid, 'LAP-1'), { 'SN-A001': 1, 'SN-A002': 1, 'SN-A003': 1 }, 'T3: one unit per serial');
  const projected = deps.store.db.prepare("SELECT COUNT(*) AS n FROM serial WHERE workspace_id = ? AND status = 'available' AND current_location_id IS NOT NULL").get(wid).n;
  assert.equal(projected, 3, 'J02 parks each unit at its location');
  const available = must(call(deps, 'inventory_available_serials', { workspaceId: wid, itemId: itemId(deps, wid, 'LAP-1') }), 'available serials');
  assert.equal(JSON.stringify(available).split('SN-A00').length - 1, 3, JSON.stringify(available));
  assert.ok(reconciled(deps, wid).every((a) => a.deltaRappen === 0), JSON.stringify(reconciled(deps, wid)));
});

test('serials: one Rappen off leaves no serial behind (T2); a second plan skips (T4); rollback takes each unit out and a re-commit does not double (T7)', () => {
  const { deps, wid } = ws('sn2');
  item(deps, wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  opening(deps, wid, SERIAL_TOTAL + 1);
  const bad = seedStep(deps, wid, 'sn2', SERIAL_CSV);
  trial(deps, wid, bad, 'sn2-trial');
  const before = footprint(deps, wid);
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: bad.planId, stepId: bad.stepId, idempotencyKey: 'sn2-commit' });
  assert.deepEqual([refused.ok, refused.error, refused.reason], [false, 'check_failed', 'stock_value_mismatch'], JSON.stringify(refused));
  assert.deepEqual(footprint(deps, wid), before, 'T2: no serial master may survive a refused commit');

  const good = ws('sn3');
  item(good.deps, good.wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  opening(good.deps, good.wid, SERIAL_TOTAL);
  const s = seedStep(good.deps, good.wid, 'sn3', SERIAL_CSV);
  trial(good.deps, good.wid, s, 'sn3-trial');
  must(commitGated(good.deps, good.wid, s, 'sn3-commit'), 'commit');
  const once = footprint(good.deps, good.wid);

  const s2 = seedStep(good.deps, good.wid, 'sn3b', SERIAL_CSV);
  const p2 = preview(good.deps, good.wid, s2);
  assert.deepEqual([p2.willCreate, p2.willSkip, p2.errors], [0, 3, []], JSON.stringify(p2));

  // D01 §12: undoing a takeover empties the shelf, and that is no reason to reorder.
  good.deps.store.db.prepare('UPDATE item SET reorder_point_qty = 1 WHERE workspace_id = ?').run(good.wid);
  must(call({ ...good.deps, actor: 'studio' }, 'create_automation_rule', { workspaceId: good.wid, name: 'Nachbestellen', trigger: { event: 'stock.low_stock_reached' }, action: { tool: 'tasks_create', inputTemplate: { title: 'nachbestellen', assigneeUserId: 'studio' } }, idempotencyKey: 'sn3-rule' }), 'rule');
  must(call(good.deps, 'migration_rollback_step', { workspaceId: good.wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'sn3-rb' }), 'rollback');
  assert.equal(count(good.deps, good.wid, 'automation_run'), 0, 'the low-stock rule does not run');
  assert.deepEqual(bySerial(good.deps, good.wid, 'LAP-1'), { 'SN-A001': 0, 'SN-A002': 0, 'SN-A003': 0 }, 'T7: every unit is out again');
  assert.equal(count(good.deps, good.wid, 'journal_entry'), once.journal, 'T7: a rollback posts nothing');
  trial(good.deps, good.wid, s, 'sn3-trial2');
  must(commitGated(good.deps, good.wid, s, 'sn3-commit2'), 're-commit');
  assert.deepEqual(bySerial(good.deps, good.wid, 'LAP-1'), { 'SN-A001': 1, 'SN-A002': 1, 'SN-A003': 1 }, 'a re-commit must not double a unit');
  assert.equal(count(good.deps, good.wid, 'serial'), once.serial, 'a re-commit made a second serial master');
});

test('serials: the rows a serial tracked item refuses, each by name', () => {
  const { deps, wid } = ws('sn4');
  item(deps, wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  const s = seedStep(
    deps,
    wid,
    'sn4',
    'Artikelnummer,Seriennummer,Charge,Menge,Einstandspreis\n' +
      'LAP-1,SN-B001,,1,1200.00\n' + // row 0: fine
      'LAP-1,,,1,1200.00\n' + // row 1: no serial
      'LAP-1,SN-B003,,2,1200.00\n' + // row 2: two units on one serial
      'LAP-1,sn-b001,,1,1200.00\n' + // row 3: the same serial again, in another case
      'LAP-1,SN-B005,L-1,1,1200.00\n', // row 4: a lot on a serial tracked item
  );
  assert.deepEqual(refusalsOf(deps, wid, s).sort(), ['row:1:serial_required', 'row:2:serial_quantity_not_one', 'row:3:duplicate_in_file', 'row:4:tracking_not_applicable']);
});

test('serials: a unit the ledger already holds through another movement is refused serial_already_in_stock, never received twice', () => {
  const { deps, wid } = ws('sn5');
  const id = item(deps, wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  const loc = must(call(deps, 'inventory_ensure_default_location', { workspaceId: wid }), 'default location');
  const locationId = loc.locationId ?? loc.location?.id ?? deps.store.db.prepare("SELECT id FROM stock_location WHERE workspace_id = ? AND code = 'DEFAULT'").get(wid).id;
  const sn = must(call(deps, 'serial_create', { workspaceId: wid, itemId: id, number: 'SN-A001', idempotencyKey: 'sn5-serial' }), 'serial_create');
  must(
    call(deps, 'inventory_move', { workspaceId: wid, itemId: id, locationId, qty: 1, movementType: 'receipt', unitCostMinor: 120000, serialId: sn.serial.id, effectiveDate: '2026-01-01', idempotencyKey: 'sn5-receipt' }),
    'receipt',
  );
  const s = seedStep(deps, wid, 'sn5', SERIAL_CSV);
  assert.deepEqual(refusalsOf(deps, wid, s), ['row:0:serial_already_in_stock']);
  assert.deepEqual(bySerial(deps, wid, 'LAP-1'), { 'SN-A001': 1 });
});

// --- lot and serial together -----------------------------------------------------------------------

test('lot_and_serial: each serial is created under its lot, the lot once; a serial of another lot is refused', () => {
  const { deps, wid } = ws('ls1');
  item(deps, wid, 'PMP-1', 'Dosierpumpe', 'lot_and_serial');
  const csv = 'Artikelnummer,Charge,Seriennummer,Verfalldatum,Einstandspreis\nPMP-1,CH-77,P-001,2028-03-31,410.00\nPMP-1,CH-77,P-002,2028-03-31,410.00\nPMP-1,CH-78,P-003,,395.25\n';
  opening(deps, wid, 121525);
  const s = seedStep(deps, wid, 'ls1', csv);
  trial(deps, wid, s, 'ls1-trial');
  must(commitGated(deps, wid, s, 'ls1-commit'), 'commit');
  assert.deepEqual([count(deps, wid, 'lot'), count(deps, wid, 'serial')], [2, 3]);
  const pairs = deps.store.db
    .prepare('SELECT s.number AS sn, l.number AS lot FROM serial s JOIN lot l ON l.id = s.lot_id AND l.workspace_id = s.workspace_id WHERE s.workspace_id = ? ORDER BY s.number')
    .all(wid);
  assert.deepEqual(pairs, [
    { sn: 'P-001', lot: 'CH-77' },
    { sn: 'P-002', lot: 'CH-77' },
    { sn: 'P-003', lot: 'CH-78' },
  ]);
  assert.deepEqual(bySerial(deps, wid, 'PMP-1'), { 'P-001': 1, 'P-002': 1, 'P-003': 1 });
  assert.ok(reconciled(deps, wid).every((a) => a.deltaRappen === 0));

  // P-003 belongs to CH-78: a file that puts it into CH-77 is refused, and a row without its lot too.
  const s2 = seedStep(deps, wid, 'ls1b', 'Artikelnummer,Charge,Seriennummer,Einstandspreis\nPMP-1,CH-77,P-003,395.25\nPMP-1,,P-009,395.25\n');
  assert.deepEqual(refusalsOf(deps, wid, s2).sort(), ['row:0:serial_lot_differs', 'row:1:lot_required']);
});

test('serial and lot must agree in both directions: a serial known without a lot is refused under a lot the file only now creates, and a serial that carries a lot is refused on a row without one', () => {
  // Found by the non-author critic (10.12.2026): a NEW lot has no id yet, so `null === null` let a known
  // lot-less serial through, and the movement then named a lot its serial master did not.
  const { deps, wid } = ws('ls2');
  const pump = item(deps, wid, 'PMP-1', 'Dosierpumpe', 'serial');
  must(call(deps, 'serial_create', { workspaceId: wid, itemId: pump, number: 'P-001', idempotencyKey: 'ls2-sn' }), 'serial_create');
  must(call(deps, 'item_set_tracking_mode', { workspaceId: wid, itemId: pump, mode: 'lot_and_serial', idempotencyKey: 'ls2-mode' }), 'mode lot_and_serial');
  const known = must(call(deps, 'lot_create', { workspaceId: wid, itemId: pump, number: 'CH-KNOWN', idempotencyKey: 'ls2-lot' }), 'lot_create');
  assert.equal(typeof known.lot.id, 'string');
  opening(deps, wid, 41000);
  const before = footprint(deps, wid);
  const sNew = seedStep(deps, wid, 'ls2a', 'Artikelnummer,Charge,Seriennummer,Einstandspreis\nPMP-1,CH-NEW,P-001,410.00\n');
  assert.deepEqual(refusalsOf(deps, wid, sNew), ['row:0:serial_lot_differs'], 'a lot-less serial under a NEW lot');
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: sNew.planId, stepId: sNew.stepId, idempotencyKey: 'ls2a-commit' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  const sKnown = seedStep(deps, wid, 'ls2b', 'Artikelnummer,Charge,Seriennummer,Einstandspreis\nPMP-1,CH-KNOWN,P-001,410.00\n');
  assert.deepEqual(refusalsOf(deps, wid, sKnown), ['row:0:serial_lot_differs'], 'a lot-less serial under a KNOWN lot');
  assert.deepEqual(footprint(deps, wid), before, 'a refused row writes nothing, the new lot included');
  assert.equal(deps.store.db.prepare("SELECT lot_id FROM serial WHERE workspace_id = ? AND number = 'P-001'").get(wid).lot_id, null);

  // The other direction: the serial carries a lot, the item is serial tracked now, the row has no lot.
  const o = ws('ls3');
  const vent = item(o.deps, o.wid, 'VNT-1', 'Ventil', 'lot_and_serial');
  const lot = must(call(o.deps, 'lot_create', { workspaceId: o.wid, itemId: vent, number: 'V-LOT', idempotencyKey: 'ls3-lot' }), 'lot_create');
  must(call(o.deps, 'serial_create', { workspaceId: o.wid, itemId: vent, number: 'V-001', lotId: lot.lot.id, idempotencyKey: 'ls3-sn' }), 'serial_create');
  must(call(o.deps, 'item_set_tracking_mode', { workspaceId: o.wid, itemId: vent, mode: 'serial', idempotencyKey: 'ls3-mode' }), 'mode serial');
  opening(o.deps, o.wid, 12000);
  const s3 = seedStep(o.deps, o.wid, 'ls3', 'Artikelnummer,Seriennummer,Einstandspreis\nVNT-1,V-001,120.00\n');
  assert.deepEqual(refusalsOf(o.deps, o.wid, s3), ['row:0:serial_lot_differs']);
});

test('after a rollback every master is exactly as J01 creates one (known, not received), no movement and no serial names a lot the other does not, and the item can go back to untracked', () => {
  // Found by the non-author critic (10.12.2026): a rolled-back serial reads `available` at no location.
  // That IS J01's state of a serial that was created and never received (`serial_create`), so the masters
  // are reusable by a re-commit; the way back to an untracked item is J01's own: archive them, then `none`.
  const { deps, wid } = ws('rb1');
  item(deps, wid, 'TEE-1', 'Kräutertee 100 g');
  const lap = item(deps, wid, 'LAP-9', 'Notebook 16 Zoll');
  opening(deps, wid, 204000);
  const s = seedStep(deps, wid, 'rb1', 'Artikelnummer,Charge,Seriennummer,Menge,Einstandspreis\nTEE-1,T-01,,60,4.00\nLAP-9,,SN-1,,900.00\nLAP-9,,SN-2,,900.00\n');
  trial(deps, wid, s, 'rb1-trial');
  must(commitGated(deps, wid, s, 'rb1-commit'), 'commit');
  assert.deepEqual([modeOf(deps, wid, 'TEE-1'), modeOf(deps, wid, 'LAP-9')], ['lot', 'serial']);
  // No projection disagrees: every movement that names a serial names that serial's own lot (or none).
  const disagree = deps.store.db
    .prepare('SELECT COUNT(*) AS n FROM stock_movement m JOIN serial x ON x.id = m.serial_id AND x.workspace_id = m.workspace_id WHERE m.workspace_id = ? AND COALESCE(m.lot_id, \'\') != COALESCE(x.lot_id, \'\')')
    .get(wid).n;
  assert.equal(disagree, 0);

  const journal = count(deps, wid, 'journal_entry');
  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'rb1-rb' }), 'rollback');
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'a rollback posts nothing');
  assert.deepEqual(bySerial(deps, wid, 'LAP-9'), { 'SN-1': 0, 'SN-2': 0 });
  assert.deepEqual(byLot(deps, wid, 'TEE-1'), { 'T-01@Default Location': 0 });

  const fresh = must(call(deps, 'serial_create', { workspaceId: wid, itemId: lap, number: 'SN-FRESH', idempotencyKey: 'rb1-fresh' }), 'serial_create').serial;
  const state = (number) => deps.store.db.prepare('SELECT status, current_location_id AS loc, lot_id AS lot FROM serial WHERE workspace_id = ? AND number = ?').get(wid, number);
  assert.deepEqual(state('SN-1'), state('SN-FRESH'), 'a rolled-back serial is a serial that was never received');
  assert.deepEqual(state('SN-2'), state('SN-FRESH'));
  assert.equal(deps.store.db.prepare("SELECT status FROM lot WHERE workspace_id = ? AND number = 'T-01'").get(wid).status, 'open');
  assert.deepEqual([modeOf(deps, wid, 'TEE-1'), modeOf(deps, wid, 'LAP-9')], ['lot', 'serial'], 'the tracking mode stays, so a re-commit reuses it');

  // The way back, with J01's own verbs and nothing false said about a unit: archive, then untracked.
  for (const row of deps.store.db.prepare('SELECT id FROM serial WHERE workspace_id = ?').all(wid)) {
    must(call(deps, 'serial_set_status', { workspaceId: wid, serialId: row.id, status: 'archived', idempotencyKey: `rb1-arch-${row.id}` }), 'serial_set_status archived');
  }
  for (const row of deps.store.db.prepare('SELECT id FROM lot WHERE workspace_id = ?').all(wid)) {
    must(call(deps, 'lot_archive', { workspaceId: wid, lotId: row.id, idempotencyKey: `rb1-larch-${row.id}` }), 'lot_archive');
  }
  for (const sku of ['TEE-1', 'LAP-9']) {
    must(call(deps, 'item_set_tracking_mode', { workspaceId: wid, itemId: itemId(deps, wid, sku), mode: 'none', idempotencyKey: `rb1-none-${sku}` }), `back to none ${sku}`);
  }
  assert.deepEqual([modeOf(deps, wid, 'TEE-1'), modeOf(deps, wid, 'LAP-9')], ['none', 'none']);
});

// --- tracking from the file (migration.stock_tracking_from_file) -----------------------------------

const UNTRACKED_LOT_CSV = 'Artikelnummer,Charge,Verfalldatum,Menge,Einstandspreis\nTEE-1,T-01,2027-01-31,60,4.00\nTEE-1,T-02,2027-09-30,20,4.00\n';
const UNTRACKED_TOTAL = 32000;

test('tracking from the file: by default a row with a lot turns lot tracking on for an untracked item, says so in the preview, and nothing changes before the commit', () => {
  const { deps, wid } = ws('tf1');
  item(deps, wid, 'TEE-1', 'Kräutertee 100 g');
  opening(deps, wid, UNTRACKED_TOTAL);
  const s = seedStep(deps, wid, 'tf1', UNTRACKED_LOT_CSV);
  const p = preview(deps, wid, s);
  assert.deepEqual([p.willCreate, p.errors], [2, []], JSON.stringify(p));
  assert.ok(p.warnings.includes('row:0:tracking_enabled:lot'), JSON.stringify(p.warnings));
  trial(deps, wid, s, 'tf1-trial');
  check(deps, wid, s, 'tf1-check');
  assert.equal(modeOf(deps, wid, 'TEE-1'), 'none', 'T5: the trial must not turn tracking on');

  must(commitGated(deps, wid, s, 'tf1-commit'), 'commit');
  assert.equal(modeOf(deps, wid, 'TEE-1'), 'lot');
  const loc = deps.store.db.prepare("SELECT name FROM stock_location WHERE workspace_id = ? AND code = 'DEFAULT'").get(wid).name;
  assert.deepEqual(byLot(deps, wid, 'TEE-1'), { [`T-01@${loc}`]: 60, [`T-02@${loc}`]: 20 });
  assert.ok(reconciled(deps, wid).every((a) => a.deltaRappen === 0));
});

test('tracking from the file: refuse refuses item_not_tracked; rows that disagree are tracking_inconsistent; an untracked item that holds stock is never switched', () => {
  const a = ws('tf2');
  item(a.deps, a.wid, 'TEE-1', 'Kräutertee 100 g');
  setting(a.deps, a.wid, 'migration.stock_tracking_from_file', 'refuse');
  const s = seedStep(a.deps, a.wid, 'tf2', UNTRACKED_LOT_CSV);
  assert.deepEqual(refusalsOf(a.deps, a.wid, s), ['row:0:item_not_tracked', 'row:1:item_not_tracked']);
  assert.equal(modeOf(a.deps, a.wid, 'TEE-1'), 'none');

  const b = ws('tf3');
  item(b.deps, b.wid, 'TEE-1', 'Kräutertee 100 g');
  const mixed = seedStep(b.deps, b.wid, 'tf3', 'Artikelnummer,Charge,Menge,Einstandspreis\nTEE-1,T-01,60,4.00\nTEE-1,,20,4.00\n');
  assert.deepEqual(refusalsOf(b.deps, b.wid, mixed), ['row:0:tracking_inconsistent', 'row:1:tracking_inconsistent']);

  // J01: tracking is never turned on while the item holds stock (the quantity would be untraceable).
  const c = ws('tf4');
  const id = item(c.deps, c.wid, 'TEE-1', 'Kräutertee 100 g');
  must(call(c.deps, 'inventory_ensure_default_location', { workspaceId: c.wid }), 'default location');
  const locationId = c.deps.store.db.prepare("SELECT id FROM stock_location WHERE workspace_id = ? AND code = 'DEFAULT'").get(c.wid).id;
  must(call(c.deps, 'inventory_move', { workspaceId: c.wid, itemId: id, locationId, qty: 5, movementType: 'receipt', unitCostMinor: 400, effectiveDate: '2026-01-01', idempotencyKey: 'tf4-receipt' }), 'receipt');
  const held = seedStep(c.deps, c.wid, 'tf4', UNTRACKED_LOT_CSV);
  assert.deepEqual(refusalsOf(c.deps, c.wid, held), ['row:0:item_not_tracked', 'row:1:item_not_tracked']);
  assert.equal(modeOf(c.deps, c.wid, 'TEE-1'), 'none');
});

// --- the lot master: dates, status, missing masters ------------------------------------------------

test('lots: the rows a lot tracked item refuses, each by name; lot_tracked_item is retired', () => {
  const { deps, wid } = ws('lr1');
  const id = item(deps, wid, 'HON-1', 'Waldhonig 500 g', 'lot');
  const closed = must(call(deps, 'lot_create', { workspaceId: wid, itemId: id, number: 'L-ALT', status: 'closed', idempotencyKey: 'lr1-closed' }), 'lot_create closed');
  assert.equal(closed.lot.status, 'closed');
  must(call(deps, 'lot_create', { workspaceId: wid, itemId: id, number: 'L-DA', expiryDate: '2027-01-31', idempotencyKey: 'lr1-known' }), 'lot_create known');
  const s = seedStep(
    deps,
    wid,
    'lr1',
    'Artikelnummer,Charge,Seriennummer,Verfalldatum,Menge,Einstandspreis\n' +
      'HON-1,,,,10,3.50\n' + // row 0: no lot
      'HON-1,L-1,SN-9,,10,3.50\n' + // row 1: a serial on a lot tracked item
      'HON-1,L-2,,31.02.2027,10,3.50\n' + // row 2: no such day
      'HON-1,L-3,,2027-05-31,10,3.50\n' + // row 3: fine
      'HON-1,l-3,,2027-05-31,10,3.50\n' + // row 4: the same lot at the same location again
      'HON-1,L-ALT,,,10,3.50\n' + // row 5: a closed lot
      'HON-1,L-DA,,2027-02-28,10,3.50\n', // row 6: the lot exists with another date
  );
  const errors = refusalsOf(deps, wid, s).sort();
  assert.deepEqual(errors, ['row:0:lot_required', 'row:1:tracking_not_applicable', 'row:2:invalid_expiry', 'row:4:duplicate_in_file', 'row:5:lot_closed', 'row:6:lot_expiry_differs']);
  assert.ok(!JSON.stringify(errors).includes('lot_tracked_item'), 'the retired refusal came back');

  // One lot, two dates, in one file (two locations so the rows are not duplicates).
  must(call(deps, 'inventory_ensure_default_location', { workspaceId: wid }), 'default location');
  must(call(deps, 'stock_location_upsert', { workspaceId: wid, name: 'Lager B', idempotencyKey: 'lr1-loc-b' }), 'location');
  const two = seedStep(deps, wid, 'lr1b', 'Artikelnummer,Lagerort,Charge,Verfalldatum,Menge,Einstandspreis\nHON-1,,L-7,2027-05-31,10,3.50\nHON-1,Lager B,L-7,2027-06-30,10,3.50\n');
  assert.deepEqual(refusalsOf(deps, wid, two), ['row:1:lot_expiry_conflict']);
});

test('settings: stock_lot_expiry keep_existing keeps the lot master date and says so; stock_missing_masters refuse names the unknown lot and serial', () => {
  const { deps, wid } = ws('se1');
  const id = item(deps, wid, 'HON-1', 'Waldhonig 500 g', 'lot');
  must(call(deps, 'lot_create', { workspaceId: wid, itemId: id, number: 'L-DA', expiryDate: '2027-01-31', idempotencyKey: 'se1-known' }), 'lot_create');
  setting(deps, wid, 'migration.stock_lot_expiry', 'keep_existing');
  opening(deps, wid, 3500);
  const s = seedStep(deps, wid, 'se1', 'Artikelnummer,Charge,Verfalldatum,Menge,Einstandspreis\nHON-1,L-DA,2027-02-28,10,3.50\n');
  const p = preview(deps, wid, s);
  assert.deepEqual([p.willCreate, p.errors], [1, []], JSON.stringify(p));
  assert.ok(p.warnings.includes('row:0:lot_expiry_kept'), JSON.stringify(p.warnings));
  trial(deps, wid, s, 'se1-trial');
  must(commitGated(deps, wid, s, 'se1-commit'), 'commit');
  assert.equal(deps.store.db.prepare("SELECT expiry_date AS d FROM lot WHERE workspace_id = ? AND number = 'L-DA'").get(wid).d, '2027-01-31', 'the master date must stand');
  assert.equal(count(deps, wid, 'lot'), 1, 'the known lot is reused, never doubled');

  const b = ws('se2');
  item(b.deps, b.wid, 'HON-1', 'Waldhonig 500 g', 'lot');
  item(b.deps, b.wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  setting(b.deps, b.wid, 'migration.stock_missing_masters', 'refuse');
  const strict = seedStep(b.deps, b.wid, 'se2', 'Artikelnummer,Charge,Seriennummer,Menge,Einstandspreis\nHON-1,L-NEU,,10,3.50\nLAP-1,,SN-NEU,1,1200.00\n');
  assert.deepEqual(refusalsOf(b.deps, b.wid, strict), ['row:0:lot_unmapped', 'row:1:serial_unmapped']);
  assert.deepEqual([count(b.deps, b.wid, 'lot'), count(b.deps, b.wid, 'serial')], [0, 0]);
});

// --- §H-TENANT -------------------------------------------------------------------------------------

test('§H-TENANT (T6): the same SKU, lot and serial numbers in another workspace are neither matched nor moved', () => {
  const deps = freshDeps();
  const other = ws('tn-other', deps);
  const here = ws('tn-here', deps);

  // The other workspace already holds HON-1 lot L-2025-11 (with ANOTHER date) and LAP-1 serial SN-A001.
  const otherHon = item(other.deps, other.wid, 'HON-1', 'Waldhonig 500 g', 'lot');
  const otherLap = item(other.deps, other.wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  must(call(deps, 'inventory_ensure_default_location', { workspaceId: other.wid }), 'default location');
  const otherLoc = deps.store.db.prepare("SELECT id FROM stock_location WHERE workspace_id = ? AND code = 'DEFAULT'").get(other.wid).id;
  const otherLot = must(call(deps, 'lot_create', { workspaceId: other.wid, itemId: otherHon, number: 'L-2025-11', expiryDate: '2030-01-01', idempotencyKey: 'tn-lot' }), 'lot_create');
  const otherSn = must(call(deps, 'serial_create', { workspaceId: other.wid, itemId: otherLap, number: 'SN-A001', idempotencyKey: 'tn-sn' }), 'serial_create');
  must(call(deps, 'inventory_move', { workspaceId: other.wid, itemId: otherHon, locationId: otherLoc, qty: 7, movementType: 'receipt', unitCostMinor: 350, lotId: otherLot.lot.id, effectiveDate: '2026-01-01', idempotencyKey: 'tn-r1' }), 'receipt lot');
  must(call(deps, 'inventory_move', { workspaceId: other.wid, itemId: otherLap, locationId: otherLoc, qty: 1, movementType: 'receipt', unitCostMinor: 120000, serialId: otherSn.serial.id, effectiveDate: '2026-01-01', idempotencyKey: 'tn-r2' }), 'receipt serial');
  const otherBefore = footprint(deps, other.wid);

  item(here.deps, here.wid, 'HON-1', 'Waldhonig 500 g', 'lot');
  item(here.deps, here.wid, 'LAP-1', 'Notebook 14 Zoll', 'serial');
  opening(deps, here.wid, 14000 + 120000);
  const s = seedStep(deps, here.wid, 'tn', 'Artikelnummer,Charge,Seriennummer,Verfalldatum,Menge,Einstandspreis\nHON-1,L-2025-11,,2027-06-30,40,3.50\nLAP-1,,SN-A001,,1,1200.00\n');
  // Neither the foreign lot's other date (lot_expiry_differs) nor the foreign unit (serial_already_in_stock) is seen.
  const p = preview(deps, here.wid, s);
  assert.deepEqual([p.willCreate, p.willSkip, p.errors], [2, 0, []], JSON.stringify(p));
  trial(deps, here.wid, s, 'tn-trial');
  must(commitGated(deps, here.wid, s, 'tn-commit'), 'commit');

  assert.deepEqual(footprint(deps, other.wid), otherBefore, 'T6: the other workspace moved');
  assert.equal(deps.store.db.prepare('SELECT expiry_date AS d FROM lot WHERE workspace_id = ? AND id = ?').get(other.wid, otherLot.lot.id).d, '2030-01-01');
  assert.deepEqual([count(deps, here.wid, 'lot'), count(deps, here.wid, 'serial')], [1, 1], 'this workspace made its own masters');
  const foreign = deps.store.db
    .prepare('SELECT COUNT(*) AS n FROM stock_movement m WHERE m.workspace_id = ? AND (m.lot_id = ? OR m.serial_id = ?)')
    .get(here.wid, otherLot.lot.id, otherSn.serial.id).n;
  assert.equal(foreign, 0, 'T6: a movement here names a master of the other workspace');
});

test('an opening an older book holds on a day that does not exist is taken back on that day, per lot', () => {
  const { deps, wid } = lotWorld('od');
  opening(deps, wid, LOT_TOTAL);
  const s = seedStep(deps, wid, 'od', LOT_CSV);
  trial(deps, wid, s, 'od-trial');
  must(commitGated(deps, wid, s, 'od-commit'), 'commit');
  const db = deps.store.db;
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'stock_movement'").all()) db.exec(`DROP TRIGGER ${name}`);
  db.prepare("UPDATE stock_movement SET moved_at = '2026-02-30'").run();
  must(call(deps, 'migration_rollback_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, confirmed: true, idempotencyKey: 'od-rb' }), 'rollback');
  assert.deepEqual(db.prepare('SELECT DISTINCT moved_at AS day FROM stock_movement').all().map((r) => r.day), ['2026-02-30']);
  const left = db.prepare('SELECT COUNT(*) AS n, SUM(qty) AS q FROM stock_movement GROUP BY lot_id').all();
  assert.equal(left.length > 1 && left.every((r) => r.n % 2 === 0 && r.q === 0), true, JSON.stringify(left));
});
