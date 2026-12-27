// @ts-nocheck
/**
 * D00 G1 (R1), critic round 2 of 19.12.2026 (N1, N2, N4): THE ONE LINE WRITER.
 *
 * 1. Source walk: every `INSERT INTO document_line` / `so_line`, and every UPDATE that writes a unit stamp column
 *    (`unit`, `unit_num`, `unit_den`, `stamp_unit`) or a line's item, is in `src/core/sales/lineWriter.ts`. A writer
 *    added anywhere else fails here, so a future copier or generator cannot skip the guard.
 * 2. The guard: a line in another unit without its factor, a half stamp, and a price resolved for another unit are
 *    refused `unit_stamp_missing`; a whole stamp, the stock unit and a label with `items.units` off pass (D278).
 * 3. The Serie: the run keeps the template's factor under `recurring.item_price` = `template` after the factor is
 *    changed, and reprices in the template unit with the current factor under `item_current`.
 * 4. A typed document line that names a unit takes its factor at the write, or is refused in the verb's words.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { book } from '../sales/so-w0-support.mjs';
import { assertLineStamp, PRICED_IN, UnitStampMissing } from '../../dist/core/sales/lineWriter.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WRITER = 'src/core/sales/lineWriter.ts';

function tsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const INSERT = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(document_line|so_line)\b/g;
const UPDATE = /UPDATE\s+(document_line|so_line)\s+SET\s+([\s\S]*?)\bWHERE\b/g;
const GUARDED = /(^|[\s,(])(unit|unit_num|unit_den|stamp_unit|item_id)\s*=/;

test('source walk: every line INSERT and every unit-stamp UPDATE is in the one line writer', () => {
  const outside = [];
  let inWriter = 0;
  for (const file of tsFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(INSERT)) {
      if (rel === WRITER) inWriter += 1;
      else outside.push(`${rel}: INSERT INTO ${m[1]}`);
    }
    for (const m of text.matchAll(UPDATE)) {
      if (!GUARDED.test(m[2])) continue;
      if (rel === WRITER) inWriter += 1;
      else outside.push(`${rel}: UPDATE ${m[1]} SET ${m[2].trim().slice(0, 60)}`);
    }
    // A table name built at run time would slip past the walk: no INSERT may name its line table dynamically.
    if (/INSERT\s+INTO\s+\$\{/.test(text) && /document_line|so_line/.test(text) && rel !== WRITER) {
      for (const m of text.matchAll(/INSERT\s+INTO\s+\$\{([^}]*)\}/g)) if (/line/i.test(m[1])) outside.push(`${rel}: INSERT INTO \${${m[1]}}`);
    }
  }
  assert.deepEqual(outside, [], 'write sales lines through src/core/sales/lineWriter.ts (insertDocumentLine, insertSoLine)');
  assert.ok(inWriter >= 3, `the writer holds the document_line and so_line inserts and the stamp update (found ${inWriter})`);
});

function world(units = true) {
  const w = book({ name: 'Schreiber Handel GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  if (units) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  if (units) w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  return { ...w, set, itemId, today: String(w.ctx.clock.now()).slice(0, 10) };
}

function refused(fn) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof UnitStampMissing, String(e));
    assert.equal(e.code, 'unit_stamp_missing');
    return e.detail;
  }
  assert.fail('expected unit_stamp_missing');
}

test('the guard refuses a line in another unit without its factor, a half stamp and a price for another unit', () => {
  const w = world();
  refused(() => assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'box' }, 'probe'));
  refused(() => assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'box', unitNum: 12 }, 'probe'));
  refused(() => assertLineStamp(w.ctx, { itemId: w.itemId, unitNum: 12, unitDen: 1 }, 'probe'));
  // N1's shape: priced per piece, written in boxes (and the reverse). The re-cut: the tag is the whole triple.
  refused(() => assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, [PRICED_IN]: { unit: 'piece', num: 1, den: 1 } }, 'probe'));
  refused(() => assertLineStamp(w.ctx, { itemId: w.itemId, [PRICED_IN]: { unit: 'box', num: 12, den: 1 } }, 'probe'));
  // R3-1's shape: the same NAME, another factor (a price per box of 10 on a line stamped box of 12).
  refused(() => assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, [PRICED_IN]: { unit: 'box', num: 10, den: 1 } }, 'probe'));
  assert.deepEqual(assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, [PRICED_IN]: { unit: 'box', num: 12, den: 1 } }, 'probe'), { unit: 'box', unitNum: 12, unitDen: 1 });
  assert.equal(assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'piece', [PRICED_IN]: { unit: 'piece', num: 1, den: 1 } }, 'probe'), null);
  assert.equal(assertLineStamp(w.ctx, { itemId: null, unit: 'Monat' }, 'probe'), null);
});

test('D278: with items.units off a unit label is a label and nothing is refused', () => {
  const w = world(false);
  assert.equal(assertLineStamp(w.ctx, { itemId: w.itemId, unit: 'Monat' }, 'probe'), null);
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Wartung', quantityMilli: 2000, unit: 'Monat', unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  w.must('run_due_recurring', {});
  const line = w.store.db.prepare('SELECT dl.unit, dl.unit_num, dl.line_total_minor AS total FROM recurring_run_log l JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?').get(w.workspaceId, s.schedule.id);
  assert.deepEqual({ ...line }, { unit: null, unit_num: null, total: 2400 });
});

function runLine(w, scheduleId) {
  const tick = w.run('run_due_recurring', {});
  const row = w.store.db
    .prepare(
      `SELECT l.outcome, l.error, dl.unit, dl.unit_num AS unitNum, dl.quantity_milli AS qty, dl.unit_price_minor AS price, dl.line_total_minor AS total
         FROM recurring_run_log l LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id
        WHERE l.workspace_id = ? AND l.schedule_id = ?`,
    )
    .get(w.workspaceId, scheduleId);
  return { tick, row: { ...row } };
}

test('Serie, template price: the run keeps the template factor after the factor changes (R1)', () => {
  const w = world();
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: 'f' });
  const { row } = runLine(w, s.schedule.id);
  assert.deepEqual({ unit: row.unit, unitNum: row.unitNum, total: row.total }, { unit: 'box', unitNum: 12, total: 2400 });
});

test('Serie, item_current: the run reprices in the template unit at the current factor and price', () => {
  const w = world();
  w.set('recurring.item_price', 'item_current');
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: 'f' });
  const { row } = runLine(w, s.schedule.id);
  assert.deepEqual({ unit: row.unit, unitNum: row.unitNum, price: row.price, total: row.total }, { unit: 'box', unitNum: 10, price: 1000, total: 2000 });
});

// v4.1 (row A10, ruling 20.12) re-specified the last answer: a unit name the item does not know is no refusal, it is
// the stock unit with the name kept as its text label (it was refused unit_factor_invalid before the ruling).
test('a typed document line that names a unit takes its factor at the write, an unknown unit is a label on the stock unit', () => {
  const w = world();
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: 'd' });
  const id = doc.document?.id ?? doc.documentId;
  const line = w.store.db.prepare('SELECT unit, unit_num, unit_den FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id);
  assert.deepEqual({ ...line }, { unit: 'box', unit_num: 12, unit_den: 1 });
  // A forged factor is refused (re-cut v2 point 3: kept only as stored or live, never silently replaced).
  const forged = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 1, unitDen: 1, unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: 'd2' });
  assert.equal(forged.error, 'unit_factor_invalid');
  const bad = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'crate', unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: 'd3' });
  assert.equal(bad.ok, true, JSON.stringify(bad));
  const labelled = w.store.db.prepare('SELECT unit, unit_num, unit_den, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, bad.document?.id ?? bad.documentId);
  assert.deepEqual({ ...labelled }, { unit: 'crate', unit_num: null, unit_den: null, unit_price_minor: 1200 });
});
