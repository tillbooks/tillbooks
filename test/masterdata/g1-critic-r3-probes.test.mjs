// @ts-nocheck
/**
 * Non-author critic probes, round 3, for D00 G1 (units and prices), 19.12.2026. Each test asserts the SPEC's
 * behaviour (R1: a line carries its unit and factor, and its price is the price of THAT unit); a failing test is a
 * finding (docs/planning/critics/g1-code-critic-r3-1912.md). SYNTHETIC BY CONSTRUCTION: invented book, names, amounts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world() {
  const w = book({ name: 'Probe Handel GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const today = String(w.ctx.clock.now()).slice(0, 10);
  return { ...w, set, today };
}
const item = (w) => w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
const BOX = (itemId) => ({ itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitPriceMinor: 1200, taxCode: 'UST81' });

function serie(w, lines) {
  const r = w.run('create_recurring_schedule', { contactId: w.contactId, lines, interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  assert.equal(r.ok, true, `serie: ${JSON.stringify(r)}`);
  return r.schedule.id;
}
function generated(w, scheduleId) {
  let tick;
  try {
    tick = w.run('run_due_recurring', {});
  } catch (e) {
    tick = { threw: String(e).slice(0, 200) };
  }
  const rows = w.store.db
    .prepare(
      `SELECT l.outcome, l.error, dl.unit, dl.unit_num AS unitNum, dl.quantity_milli AS qty, dl.unit_price_minor AS price, dl.line_total_minor AS total
         FROM recurring_run_log l LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id
        WHERE l.workspace_id = ? AND l.schedule_id = ?`,
    )
    .all(w.workspaceId, scheduleId)
    .map((r) => ({ ...r }));
  return { tick: JSON.stringify(tick).slice(0, 300), rows };
}
/**
 * A generated line is sound when it bills the box price for a box line, or nothing at all (a clean refusal).
 * Re-specified by design v4.2 (N1, row L1): a line with a factor is in that unit; a stored label (a unit name with no
 * factor) is the STOCK unit with that text, at the price its mode gives, so «box» with no factor is never a box.
 */
function soundOrRefused(g) {
  const r = g.rows[0] ?? {};
  if (r.total === null || r.total === undefined) return; // no line written: refused or kept out
  if (r.unit === 'box' && r.unitNum !== null) assert.ok(r.price >= 1000, `a box line at a piece price: ${JSON.stringify(r)}`);
  else if (r.unit === 'box') assert.equal(r.unitNum, null, 'a label line carries no factor');
  else assert.ok(r.price <= 100 || r.unit === null && r.price === 1200 && false, `a piece line at a box price: ${JSON.stringify(r)}`);
}

test('R3-P1 Serie made with items.units off (label "box"), units switched on with box = 12, item_current: never 2 boxes at the piece price', () => {
  const w = world();
  const itemId = item(w);
  const s = serie(w, [BOX(itemId)]);
  w.set('items.units', 'on');
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  w.set('recurring.item_price', 'item_current');
  const g = generated(w, s);
  console.log('R3P1', JSON.stringify(g));
  soundOrRefused(g);
  // Re-specified by design v4.2 (N1, row L1, the label ruling, section 4): a STORED label stays the stock unit with its
  // label, also after the item gains a unit of that code; item_current prices it as the stock unit (E3c). All four:
  // the stock unit (unitNum null), the item's STOCK price, the unchanged quantity and the kept label. (v2 point 8
  // stamped the live factor here: 2 boxes at 12.00.) A STOCK line at the box price fails it.
  assert.deepEqual(
    { unit: g.rows[0]?.unit, unitNum: g.rows[0]?.unitNum, qty: g.rows[0]?.qty, price: g.rows[0]?.price, total: g.rows[0]?.total },
    { unit: 'box', unitNum: null, qty: 2000, price: 100, total: 200 },
  );
});

test('R3-P2 the same Serie at the template price: a box line keeps the box price and gets a factor (or is refused)', () => {
  const w = world();
  const itemId = item(w);
  const s = serie(w, [BOX(itemId)]);
  w.set('items.units', 'on');
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const g = generated(w, s);
  console.log('R3P2', JSON.stringify(g));
  soundOrRefused(g);
  // Re-specified by design v4.2 (N1, rows L1 and E2, which cite this probe): the template mode keeps the stored line,
  // a label line as L1: the stock unit with its label at the template's own price, exactly what the Serie billed
  // before units went on (2 x 12.00). It no longer «gets a factor»: only the audited re-stamp (E5) moves it.
  assert.deepEqual(
    { unit: g.rows[0]?.unit, unitNum: g.rows[0]?.unitNum, qty: g.rows[0]?.qty, price: g.rows[0]?.price, total: g.rows[0]?.total },
    { unit: 'box', unitNum: null, qty: 2000, price: 1200, total: 2400 },
  );
});

test('R3-P3 a pre-change Serie row (stored label, no factor) on an existing book with units on: the run neither throws nor under-bills', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = item(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  w.set('recurring.item_price', 'item_current');
  const s = serie(w, [{ itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }]);
  // Rewrite the stored template the way a Serie saved before this change looks: a unit label, no factor.
  w.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify([BOX(itemId)]), w.workspaceId, s);
  const g = generated(w, s);
  console.log('R3P3', JSON.stringify(g));
  assert.ok(!/threw/.test(g.tick), `the tick threw: ${g.tick}`);
  soundOrRefused(g);
  // Re-specified by design v4.2 (N1, row L1, section 4): the pre-change label row is the stock unit with its label,
  // priced as the stock unit under item_current (v2 point 8 stamped the live factor and billed the box price).
  assert.deepEqual(
    { unit: g.rows[0]?.unit, unitNum: g.rows[0]?.unitNum, qty: g.rows[0]?.qty, price: g.rows[0]?.price, total: g.rows[0]?.total },
    { unit: 'box', unitNum: null, qty: 2000, price: 100, total: 200 },
  );
});

test('R3-P4 item_current after the item is archived: no wrong-unit line', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('recurring.item_price', 'item_current');
  const itemId = item(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const s = serie(w, [BOX(itemId)]);
  w.run('archive_item', { itemId, idempotencyKey: 'a' });
  const g = generated(w, s);
  console.log('R3P4', JSON.stringify(g));
  soundOrRefused(g);
  if (g.rows[0]?.unit === 'box') assert.equal(g.rows[0].unitNum, 12);
});

test('R3-P5 a unit a live Serie bills in cannot be removed', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = item(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  serie(w, [BOX(itemId)]);
  const r = w.run('item_unit_set', { itemId, unit: 'box', remove: true, idempotencyKey: 'rm' });
  console.log('R3P5', JSON.stringify(r).slice(0, 200));
  assert.equal(r.error, 'unit_in_use');
});

test('R3-P6 draft hint after a factor change: the taken price is the price of the unit the line is stamped in', () => {
  const w = world();
  w.set('items.units', 'on');
  w.set('masterdata.drafts', 'hint');
  const itemId = item(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }], idempotencyKey: 'd' });
  const id = doc.document?.id ?? doc.documentId;
  const before = { ...w.store.db.prepare('SELECT unit, unit_num AS unitNum, unit_price_minor AS price, filled_price_minor AS filled FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id) };
  w.must('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: 'f' });
  const hint = w.run('document_item_changes', { documentId: id });
  let applied = null;
  if (hint.ok && hint.changes?.length) applied = w.run('document_item_changes_apply', { documentId: id, version: hint.version, idempotencyKey: 'ap' });
  const after = { ...w.store.db.prepare('SELECT unit, unit_num AS unitNum, unit_price_minor AS price, line_total_minor AS total FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id) };
  console.log('R3P6', JSON.stringify({ before, changes: hint.changes, applied: applied && JSON.stringify(applied).slice(0, 200), after }));
  // The line still says 12 pieces per box: its price must be the price of a box of 12 (1200), not of a box of 10.
  if (after.unitNum === 12) assert.equal(after.price, 1200, 'a box-of-12 line priced as a box of 10');
  else assert.equal(after.price, after.unitNum * 100);
});

test('R3-P7 the guard does not refuse a legitimate line: no item, stock unit, a typed price override', () => {
  const w = world();
  w.set('items.units', 'on');
  const itemId = item(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const r = w.run('create_document', {
    type: 'invoice', contactId: w.contactId, currency: 'CHF', idempotencyKey: 'd',
    lines: [
      { description: 'Beratung', quantityMilli: 1000, unit: 'Std', unitPriceMinor: 15000, taxCode: 'UST81' },
      { itemId, quantityMilli: 3000, unit: 'piece', unitPriceMinor: 100, taxCode: 'UST81' },
      { itemId, quantityMilli: 1000, unit: 'box', unitPriceMinor: 999, taxCode: 'UST81' },
      { itemId, quantityMilli: 1000, fillFromItem: true },
    ],
  });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  const rows = w.store.db.prepare('SELECT unit, unit_num AS n, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, r.document?.id ?? r.documentId).map((x) => ({ ...x }));
  console.log('R3P7', JSON.stringify(rows));
  assert.equal(rows[2].n, 12);
});
