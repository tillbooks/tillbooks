// @ts-nocheck
/**
 * D00 G1 (US-D00.37), critic round 2 of 19.12.2026 (N3): THE IN-USE CHECK IS SCHEMA-DRIVEN.
 *
 * Every column of the live schema that stores a unit code, and every JSON column that stores lines, is named in
 * `UNIT_COLUMNS` (`src/core/sales/itemUnits.ts`) with the probe `unitUses` runs or the reason it is no use of an
 * item unit. A new unit column, or a new line store, that nobody classified fails here: it is a use the in-use
 * check would not see (the Serie template was one). Each probe also runs against the schema, and the register's
 * probes are exactly what `unitUses` reads. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { UNIT_COLUMNS, unitUses } from '../../dist/core/sales/itemUnits.js';

/** A column that stores a unit code: a TEXT column whose name has `unit` or `uom` as a word part. */
const UNIT_NAME = /(^|_)(unit|uom)(_|$)/;
/** A column that stores document lines as JSON (a template, a snapshot, a pending change, the next run's lines). */
const LINE_STORE = /(^|_)lines(_json|_snapshot)?$|^next_only$|^pending_change$/;

function schemaColumns(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const out = [];
  for (const table of tables) for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) out.push({ table, column: c.name, type: String(c.type).toUpperCase() });
  return out;
}

test('every unit column and every line store of the schema is in the register (a probe or a reason)', () => {
  const w = book({ name: 'Register Handel GmbH' });
  const listed = new Set(UNIT_COLUMNS.map((c) => `${c.table}.${c.column}`));
  const missing = schemaColumns(w.store.db)
    .filter((c) => c.type === 'TEXT' && (UNIT_NAME.test(c.column) || LINE_STORE.test(c.column)))
    .map((c) => `${c.table}.${c.column}`)
    .filter((k) => !listed.has(k));
  assert.deepEqual(missing, [], 'name each new unit column or line store in UNIT_COLUMNS (src/core/sales/itemUnits.ts): its probe, or why it is no use');
  for (const c of UNIT_COLUMNS) {
    assert.ok((c.use === undefined) !== (c.waived === undefined), `${c.table}.${c.column}: a probe or a reason, not both`);
    if (c.waived !== undefined) assert.ok(c.waived.trim().length > 10, `${c.table}.${c.column}: the reason says why`);
  }
});

test('every table that stores how many one of its unit are is in the register, whatever its unit column is called', () => {
  const w = book({ name: 'Register Grössen GmbH' });
  const tables = new Set(UNIT_COLUMNS.map((c) => c.table));
  const sized = schemaColumns(w.store.db).filter((c) => c.type === 'INTEGER' && /(^|_)(unit_num|factor)$/.test(c.column));
  assert.ok(sized.some((c) => c.table === 'requisition_line' && c.column === 'uom_factor'));
  assert.deepEqual(sized.filter((c) => !tables.has(c.table)).map((c) => `${c.table}.${c.column}`), []);
  // A use on such a table, and one in a store of lines, keeps the size of the line: it says so, or `item_unit_set` calls it a follower.
  const own = new Set(sized.map((c) => c.table));
  assert.deepEqual(UNIT_COLUMNS.filter((c) => c.use !== undefined && (own.has(c.table) || LINE_STORE.test(c.column)) && c.stamped !== true).map((c) => `${c.table}.${c.column}`), []);
});

test('every probe runs against the schema, and unitUses reads exactly the register', () => {
  const w = book({ name: 'Register Probe GmbH' });
  for (const c of UNIT_COLUMNS.filter((x) => x.use !== undefined)) {
    assert.doesNotThrow(() => w.store.db.prepare(c.use.sql).get(w.workspaceId, 'item_none', 'box'), `${c.table}.${c.column}`);
  }
  // Every column a probe names exists (a register row for a dropped column would read nothing for ever).
  const columns = new Set(schemaColumns(w.store.db).map((c) => `${c.table}.${c.column}`));
  for (const c of UNIT_COLUMNS) assert.ok(columns.has(`${c.table}.${c.column}`), `${c.table}.${c.column} exists`);
  assert.deepEqual(unitUses(w.ctx, 'item_none', 'box'), []);
});

test('a Serie template and its next-run lines count as uses until the Serie ends', () => {
  const w = book({ name: 'Register Serie GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  w.must('item_unit_set', { itemId, unit: 'pal', num: 480, den: 1, idempotencyKey: 'u2' });
  const today = String(w.ctx.clock.now()).slice(0, 10);
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli: 1000, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: today, dueDays: 30, idempotencyKey: 's' });
  assert.deepEqual(unitUses(w.ctx, itemId, 'box'), ['recurring_schedule']);
  // v4.4 (A7u, A5): `nextOnly` is an update with no stored lines, so a priced line in another unit names its factor
  // (without it, `unit_factor_required`; the Studio sends the factor it read, shape 3).
  w.must('update_recurring_schedule', { scheduleId: s.schedule.id, patch: {}, nextOnly: [{ itemId, description: 'Palette', quantityMilli: 1000, unit: 'pal', unitNum: 480, unitDen: 1, unitPriceMinor: 48000, taxCode: 'UST81' }], idempotencyKey: 'n' });
  assert.deepEqual(unitUses(w.ctx, itemId, 'pal'), ['recurring_schedule.next_only']);
  w.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, s.schedule.id);
  assert.deepEqual(unitUses(w.ctx, itemId, 'box'), [], 'an ended Serie bills nothing more');
  // A corrupt template reads as no lines, never as a thrown driver error.
  w.store.db.prepare("UPDATE recurring_schedule SET status = 'active', lines_json = 'nicht json' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, s.schedule.id);
  assert.deepEqual(unitUses(w.ctx, itemId, 'box'), []);
});

test('a line of an agreement counts as a use of its unit, also while the agreement is closed', () => {
  const w = book({ name: 'Register Rahmen GmbH' });
  w.must('settings_set', { key: 'sales_orders.call_off', value: 'on', idempotencyKey: w.key('set-c') });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const a = w.must('sales_agreement_save', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 100000, unit: 'box', unitPriceRappen: 1200 }], idempotencyKey: 'a' });
  assert.deepEqual(unitUses(w.ctx, itemId, 'box'), ['sales_agreement_line']);
  w.must('sales_agreement_close', { agreementId: a.agreement.id, reason: 'Ende', idempotencyKey: 'c' });
  assert.deepEqual(unitUses(w.ctx, itemId, 'box'), ['sales_agreement_line'], 'it can be opened again');
});
