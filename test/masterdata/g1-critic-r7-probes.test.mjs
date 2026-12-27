// @ts-nocheck
/**
 * G1 non-author critic r7 (20.12.2026) probes, on `claude/build-artikel-g1` at `874429cd0`. Each probe asserts the
 * SOUND behaviour (design `docs/planning/critics/g1-recut-design-1912.md` v3 to v3.2), so a `not ok` is a finding.
 * Synthetic data only: an invented item (1 piece = CHF 1.00, a box of 12) and the support book's invented customer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function world({ unitsOn = true, boxSales = true } = {}) {
  const w = book({ name: 'Getränke Sieben AG' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}-${value}`) });
  if (unitsOn) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  const units = () => w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('u') });
  const salesInBox = () => w.must('update_item', { itemId, patch: { unitSales: 'box' }, idempotencyKey: w.key('ui') });
  if (unitsOn) {
    units();
    if (boxSales) salesInBox();
  }
  return { ...w, set, itemId, units, salesInBox, today: String(w.ctx.clock.now()).slice(0, 10) };
}
const changeFactor = (w, num) => w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num, den: 1, reason: 'neue Kiste', idempotencyKey: w.key('f') });
const docLines = (w, id) =>
  w.store.db
    .prepare('SELECT id, unit, unit_num AS n, quantity_milli AS q, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const soLines = (w, id) =>
  w.store.db
    .prepare('SELECT id, stamp_unit AS unit, unit_num AS n, qty AS q, unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const schedRow = (w, sid) => w.store.db.prepare('SELECT lines_json, next_only FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid);
const tpl = (w, sid) => JSON.parse(schedRow(w, sid).lines_json);
const show = (tag, x) => console.log(tag, JSON.stringify(x));
const docIdOf = (r) => r.document?.id ?? r.documentId;
const quoteIdOf = (r) => r.quote?.id ?? r.quoteId ?? r.document?.id;
const orderIdOf = (r) => r.salesOrder?.id ?? r.order?.id ?? r.id;

/** A stored piece line: no factor, not moved to the box, at the piece price. */
function assertPiece(l, msg) {
  assert.equal(l.n ?? null, null, `${msg}: no factor ${JSON.stringify(l)}`);
  assert.notEqual(l.unit, 'box', `${msg}: not moved to the sales unit ${JSON.stringify(l)}`);
}

// --- The open ruling: an exact id with fillFromItem and no unit, per update verb ------------------------------

test('R7-P1a update_document: exact id + fillFromItem, no unit, on a piece line keeps the piece (design v3.2 point 1, rule 2)', () => {
  const w = world({ boxSales: false });
  const id = docIdOf(w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 12000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('doc') }));
  w.salesInBox();
  const [l0] = docLines(w, id);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 12000, fillFromItem: true }] }, idempotencyKey: w.key('up') });
  const after = docLines(w, id);
  show('R7-P1a', { r: r.ok ? 'ok' : r.error, before: l0, after });
  if (r.ok) assertPiece(after[0], 'update_document fill by exact id');
});

test('R7-P1b quotes_update: exact id + fillFromItem, no unit, on a piece line keeps the piece', () => {
  const w = world({ boxSales: false });
  const quoteId = quoteIdOf(w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 12000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('q') }));
  w.salesInBox();
  const [l0] = docLines(w, quoteId);
  const r = w.run('quotes_update', { quoteId, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 12000, fillFromItem: true }] }, idempotencyKey: w.key('qu') });
  const after = docLines(w, quoteId);
  show('R7-P1b', { r: r.ok ? 'ok' : r.error, before: l0, after });
  if (r.ok) assertPiece(after[0], 'quotes_update fill by exact id');
});

test('R7-P1c sales_order_update (control): soLineId + fillFromItem, no unit, keeps the piece', () => {
  const w = world({ boxSales: false });
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 12000, unitPriceMinor: 100 }], idempotencyKey: w.key('so') }));
  w.salesInBox();
  const [l0] = soLines(w, orderId);
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, quantityMilli: 12000, fillFromItem: true }], idempotencyKey: w.key('sou') });
  const after = soLines(w, orderId);
  show('R7-P1c', { r: r.ok ? 'ok' : r.error, before: l0, after });
  if (r.ok) assertPiece(after[0], 'sales_order_update fill by soLineId');
});

test('R7-P1d update_recurring_schedule (control): template id + fillFromItem, no unit, keeps the piece', () => {
  const w = world({ boxSales: false });
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 12000, unitPriceMinor: 100, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  w.salesInBox();
  const [t0] = tpl(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ id: t0.id, itemId: w.itemId, quantityMilli: 12000, fillFromItem: true, taxCode: 'UST81' }] }, idempotencyKey: w.key('ru') });
  const [t1] = tpl(w, sid);
  show('R7-P1d', { r: r.ok ? 'ok' : r.error, t0, t1 });
  if (r.ok) {
    assert.notEqual(t1.unit, 'box', `template not moved to the sales unit ${JSON.stringify(t1)}`);
    assert.equal(t1.unitNum ?? null, null, JSON.stringify(t1));
  }
});

// --- A kept stock-unit line keeps its stored price when the client names the stock unit at 1/1 ---------------

test('R7-P2a sales_order_update, the Studio payload after the r6 fix (soLineId, stock unit 1/1, no price) keeps the negotiated price', () => {
  const w = world();
  // A negotiated piece price (80, not the item's 100), written in the stock unit.
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 5000, unitPriceMinor: 80 }], idempotencyKey: w.key('so') }));
  const [l0] = soLines(w, orderId);
  assert.equal(l0.p, 80, `setup: the negotiated price is stored ${JSON.stringify(l0)}`);
  // `SalesOrders.tsx` `create`: { soLineId, itemId, ...lineUnitTriple(stamp, stockUnit), quantityMilli, taxCode } (no price).
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 6000, taxCode: 'UST81' }], idempotencyKey: w.key('sou') });
  const after = soLines(w, orderId);
  show('R7-P2a', { r: r.ok ? 'ok' : r.error, before: l0, after });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(after[0].p, 80, `a draft's kept line keeps its frozen price: ${JSON.stringify(after[0])}`);
});

test('R7-P2b sales_order_update control: the r6-era payload (soLineId, no unit, no price) keeps the negotiated price', () => {
  const w = world();
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 5000, unitPriceMinor: 80 }], idempotencyKey: w.key('so') }));
  const [l0] = soLines(w, orderId);
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, quantityMilli: 6000, taxCode: 'UST81' }], idempotencyKey: w.key('sou') });
  const after = soLines(w, orderId);
  show('R7-P2b', { r: r.ok ? 'ok' : r.error, after });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(after[0].p, 80, JSON.stringify(after[0]));
});

test('R7-P2c quotes_update: exact id + the stock unit at 1/1 and no price keeps the stored price (as exact id with no unit does)', () => {
  const w = world();
  const quoteId = quoteIdOf(w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 5000, unitPriceMinor: 80, taxCode: 'UST81' }], idempotencyKey: w.key('q') }));
  const [l0] = docLines(w, quoteId);
  const r = w.run('quotes_update', { quoteId, patch: { lines: [{ id: l0.id, itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 6000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  const after = docLines(w, quoteId);
  show('R7-P2c', { r: r.ok ? 'ok' : r.error, before: l0, after });
  if (r.ok) assert.equal(after[0].p, 80, JSON.stringify(after[0]));
});

// --- Replays --------------------------------------------------------------------------------------------------

test('R7-P3a update_document replay with the same key (units on, line ids) answers the first result and writes nothing', () => {
  const w = world();
  const id = docIdOf(w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: w.key('doc') }));
  const [l0] = docLines(w, id);
  const input = { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' }] }, idempotencyKey: 'replay-doc-1' };
  const first = w.run('update_document', input);
  const mid = docLines(w, id);
  const second = w.run('update_document', input);
  const end = docLines(w, id);
  show('R7-P3a', { first: first.ok ? 'ok' : first.error, second: second.ok ? 'ok' : second.error, mid, end });
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
  assert.equal(second.ok, true, `the replay answers the first result: ${JSON.stringify(second).slice(0, 300)}`);
  assert.deepEqual(end, mid, 'the replay writes nothing');
});

test('R7-P3b update_recurring_schedule replay with the same key (units on, template ids) answers the first result and writes nothing', () => {
  const w = world();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  const [t0] = tpl(w, sid);
  const input = { scheduleId: sid, patch: { lines: [{ id: t0.id, itemId: w.itemId, description: 'Mineral', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' }] }, idempotencyKey: 'replay-rs-1' };
  const first = w.run('update_recurring_schedule', input);
  const mid = tpl(w, sid);
  const second = w.run('update_recurring_schedule', input);
  const end = tpl(w, sid);
  show('R7-P3b', { first: first.ok ? 'ok' : first.error, second: second.ok ? 'ok' : second.error, mid, end });
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
  assert.equal(second.ok, true, `the replay answers the first result: ${JSON.stringify(second).slice(0, 300)}`);
  assert.deepEqual(end, mid, 'the replay writes nothing');
});

// --- Next-only lines: an old factor without an id ---------------------------------------------------------------

test('R7-P4 update_recurring_schedule nextOnly: an old triple (box 12) after the factor moved to 10 is refused or kept whole, never re-stamped under the old price', () => {
  const w = world();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  changeFactor(w, 10);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: {}, nextOnly: [{ itemId: w.itemId, description: 'Mineral extra', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'UST81' }], idempotencyKey: w.key('no') });
  const row = schedRow(w, sid);
  const next = row.next_only === null ? [] : JSON.parse(row.next_only);
  show('R7-P4', { r: r.ok ? 'ok' : r.error, next });
  for (const l of next) {
    if (l.unit === 'box') assert.ok(l.unitPriceMinor === 100 * l.unitNum, `the price fits the stamp: ${JSON.stringify(l)}`);
  }
});

// --- A label-only Serie (units off) saved by the Studio after units went on -------------------------------------

test('R7-P5 update_recurring_schedule: a Serie line holding only a unit label, saved by the Studio after that label became a unit, is not a dead end', () => {
  const w = world({ unitsOn: false });
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', unit: 'box', quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' }).schedule.id;
  w.set('items.units', 'on');
  w.units();
  const [t0] = tpl(w, sid);
  // Re-specified by design v4 (F4, row A5; section 5): the Serie EDITOR sends the live factor it read (shape 3), so
  // the person's save is A5, the box at 12/1 for 12.00, `ok`. The engine never infers a factor for an update: the raw
  // MCP shape with no factor (A7u) stays refused `unit_factor_required`, and the answer names the field to send and
  // `item_unit_list`, so it is no dead end.
  const raw = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ itemId: w.itemId, description: 'Mineral', unit: 'box', quantityMilli: 3000, unitPriceMinor: 1200, taxCode: 'UST81' }] }, idempotencyKey: w.key('ru-raw') });
  assert.equal(raw.error, 'unit_factor_required', JSON.stringify(raw));
  assert.match(raw.field, /unitNum/);
  assert.match(raw.reason, /item_unit_list/);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ itemId: w.itemId, description: 'Mineral', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 3000, unitPriceMinor: 1200, taxCode: 'UST81' }] }, idempotencyKey: w.key('ru') });
  const [t1] = tpl(w, sid);
  show('R7-P5', { r: r.ok ? 'ok' : r.error, reason: r.ok ? null : r.reason ?? r.details?.reason ?? null, t0, t1 });
  assert.equal(r.ok, true, `design F4: the editor's payload (A5) saves: ${JSON.stringify(r).slice(0, 300)}`);
  assert.deepEqual({ unit: t1.unit, unitNum: t1.unitNum, unitDen: t1.unitDen, price: t1.unitPriceMinor, qty: t1.quantityMilli }, { unit: 'box', unitNum: 12, unitDen: 1, price: 1200, qty: 3000 });
});

// --- Creates: a bare price with no unit on an item sold by the box ----------------------------------------------

test('R7-P6 quotes_create: a bare price with no unit on an item sold by the box is not written as a box at the piece price', () => {
  const w = world();
  const r = w.run('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 5000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('q') });
  const after = r.ok ? docLines(w, quoteIdOf(r)) : [];
  const docR = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 5000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('d') });
  const docAfter = docR.ok ? docLines(w, docIdOf(docR)) : [];
  show('R7-P6', { quote: r.ok ? 'ok' : r.error, after, invoice: docR.ok ? 'ok' : docR.error, docAfter });
  for (const l of after) assert.ok(!(l.unit === 'box' && l.p === 100), `quote line: ${JSON.stringify(l)}`);
});

// --- D278 control: units off, every touched update verb with the Studio's stock triple ---------------------------

test('R7-P7 D278: units off, the Studio stock triple on a sales order draft keeps the price and writes no unit', () => {
  const w = world({ unitsOn: false });
  const orderId = orderIdOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 5000, unitPriceMinor: 80 }], idempotencyKey: w.key('so') }));
  const [l0] = soLines(w, orderId);
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 6000, taxCode: 'UST81' }], idempotencyKey: w.key('sou') });
  const after = soLines(w, orderId);
  show('R7-P7', { r: r.ok ? 'ok' : r.error, before: l0, after });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  assert.equal(after[0].p, 80, JSON.stringify(after[0]));
  assert.equal(after[0].n ?? null, null, JSON.stringify(after[0]));
});
