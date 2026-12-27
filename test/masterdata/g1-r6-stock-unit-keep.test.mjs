// @ts-nocheck
/**
 * G1 r6 (20.12.2026), the class "keep the stored line" keeps the stored line's unit STATE, including "the stock unit,
 * no triple" (`src/core/sales/lineMerge.ts`). One test per path that keeps or fills a line on update:
 *
 *  F1: a stock-unit line resent by its exact id with no unit stays in the stock unit at the same price, in
 *      `update_document` (registry, MCP twin, REST twin), `quotes_update`, `sales_order_update`,
 *      `update_recurring_schedule` and the run it bills, and a Vorschlag of that update approved by a person.
 *  F2: the stock unit may be named explicitly (`unit` = the item's stock unit, factor 1/1) on an update and on every
 *      create, units on or off, and is written exactly as a stock-unit line of today; a Serie saved while units were
 *      off (no line ids) saves again once units are on; a bare price with no unit is still refused (the extra rule).
 *  F3: two payload lines naming one stored id are refused `invalid_input` in every verb on the validator.
 *
 * The item: 1 piece = CHF 1.00 (stock unit `piece`), a box of 12, sold by the box (`unitSales = box`). A stock-unit
 * line that moved to the box at the piece price would bill 1/12 of the price. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, AT } from '../sales/so-w0-support.mjs';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';

function world({ unitsOn = true } = {}) {
  const w = book({ name: 'Getränke Lager AG' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}-${value}`) });
  if (unitsOn) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  const boxUp = () => {
    w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('u') });
    w.must('update_item', { itemId, patch: { unitSales: 'box' }, idempotencyKey: w.key('ui') });
  };
  if (unitsOn) boxUp();
  const deps = { store: w.store, clock: fixedClock(AT), ids: w.ids };
  // The agent seat (`isGovernedSeat`): only this actor is routed through the dial, so only it can draft a Vorschlag.
  // `deps` has no actor and runs ungoverned, as a direct embedder call does.
  const agent = { ...deps, actor: 'agent', embedder: true };
  return { ...w, set, itemId, boxUp, deps, agent, today: String(w.ctx.clock.now()).slice(0, 10) };
}

const docLines = (w, id) =>
  w.store.db
    .prepare('SELECT id, unit, unit_num AS n, unit_den AS d, quantity_milli AS q, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const soLines = (w, id) =>
  w.store.db
    // An order line keeps its unit in `stamp_unit` (lineWriter.ts, lineCopy.ts SO_LINE_STAMPS), keyed by `sales_order_id`
    // and ordered by `sort` (salesOrderSchema.ts); `so_line` has no `unit`, `so_id` or `position` column.
    .prepare('SELECT id, stamp_unit AS unit, unit_num AS n, unit_den AS d, qty AS q, unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort')
    .all(w.workspaceId, id)
    .map((r) => ({ ...r }));
const tpl = (w, sid) => JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid).lines_json);
const runLines = (w, sid) =>
  w.store.db
    .prepare('SELECT dl.unit, dl.unit_num AS n, dl.quantity_milli AS q, dl.unit_price_minor AS p FROM recurring_run_log l JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?')
    .all(w.workspaceId, sid)
    .map((r) => ({ ...r }));

/** A line in the stock unit, as today: no factor, the piece price. `unit` is null or the stock unit's own label. */
function assertPiece(l, q, msg) {
  assert.equal(l.n ?? null, null, `${msg}: no factor on a stock-unit line ${JSON.stringify(l)}`);
  assert.notEqual(l.unit, 'box', `${msg}: not moved to the sales unit ${JSON.stringify(l)}`);
  assert.equal(l.p, 100, `${msg}: the piece price ${JSON.stringify(l)}`);
  if (q !== undefined) assert.equal(l.q, q, `${msg}: the quantity ${JSON.stringify(l)}`);
}

/** An invoice draft with one stock-unit line written before the item was sold by the box. */
function pieceInvoice(w) {
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 5000, unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: w.key('doc') });
  return doc.document?.id ?? doc.documentId;
}

// --- F1: one test per path ----------------------------------------------------------------------

for (const surface of ['registry', 'mcp', 'rest']) {
  test(`F1 update_document (${surface}): a stock-unit line resent by its exact id with no unit stays in the stock unit at the same price`, () => {
    const w = world();
    const id = pieceInvoice(w);
    const [l0] = docLines(w, id);
    assertPiece(l0, 5000, 'before');
    const input = { workspaceId: w.workspaceId, documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 6000, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') };
    const r =
      surface === 'registry'
        ? w.run('update_document', input)
        : surface === 'mcp'
          ? JSON.parse(callTool(w.deps, 'update_document', input).content[0].text)
          : handleRest('update_document', input, w.deps).body;
    assert.equal(r.ok, true, JSON.stringify(r));
    const after = docLines(w, id);
    assert.equal(after.length, 1);
    assertPiece(after[0], 6000, surface);
  });
}

test('F1 update_document: the same id with the stored price sent back (the Studio save) stays in the stock unit too', () => {
  const w = world();
  const id = pieceInvoice(w);
  const [l0] = docLines(w, id);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, description: 'Mineral 1 l', quantityMilli: 5000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assertPiece(docLines(w, id)[0], 5000, 'studio save');
});

test('F1 quotes_update: a stock-unit line resent by its exact id with no unit stays in the stock unit at the same price', () => {
  const w = world();
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, unit: 'piece', quantityMilli: 5000, fillFromItem: true }], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.quoteId ?? q.document?.id;
  const [l0] = docLines(w, quoteId);
  assertPiece(l0, 5000, 'before');
  const r = w.run('quotes_update', { quoteId, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 6000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assertPiece(docLines(w, quoteId)[0], 6000, 'quote');
});

test('F1 sales_order_update: a stock-unit draft line resent by its soLineId with no unit stays in the stock unit at the same price', () => {
  const w = world();
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'piece', quantityMilli: 5000, fillFromItem: true }], idempotencyKey: w.key('so') });
  const orderId = so.salesOrder?.id ?? so.order?.id ?? so.id;
  const [l0] = soLines(w, orderId);
  assertPiece(l0, 5000, 'before');
  const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ soLineId: l0.id, itemId: w.itemId, quantityMilli: 6000 }], idempotencyKey: w.key('sou') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assertPiece(soLines(w, orderId)[0], 6000, 'order');
});

test('F1 update_recurring_schedule: a stock-unit template line resent by its id (with its price, no unit) stays in the stock unit, and the run bills it so', () => {
  const w = world();
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const sid = s.schedule.id;
  const [t0] = tpl(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ id: t0.id, itemId: w.itemId, description: 'Mineral', quantityMilli: 3000, taxCode: 'UST81' }] }, idempotencyKey: w.key('ru') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const [t1] = tpl(w, sid);
  assert.equal(t1.unitNum ?? null, null, JSON.stringify(t1));
  assert.notEqual(t1.unit, 'box', JSON.stringify(t1));
  assert.equal(t1.unitPriceMinor, 100, 'the stored price is kept with the stock unit');
  w.must('run_due_recurring', {});
  const billed = runLines(w, sid);
  assert.equal(billed.length, 1, JSON.stringify(billed));
  assertPiece(billed[0], 3000, 'run');
});

test('F1 Vorschlag apply: an agent update of an auto-issuing Serie, drafted and approved by a person, keeps the stock-unit line', () => {
  const w = world();
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, autoIssue: true, idempotencyKey: 's' });
  const sid = s.schedule.id;
  const [t0] = tpl(w, sid);
  const drafted = JSON.parse(
    callTool(w.agent, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: sid, patch: { lines: [{ id: t0.id, itemId: w.itemId, description: 'Mineral', quantityMilli: 4000, taxCode: 'UST81' }] }, idempotencyKey: w.key('agent') }).content[0].text,
  );
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.equal(drafted.drafted, true, 'the lines of an auto-issuing Serie are a Vorschlag for the agent');
  const approved = getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId: drafted.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const [t1] = tpl(w, sid);
  assert.equal(t1.quantityMilli, 4000, 'the approved update ran');
  assert.equal(t1.unitNum ?? null, null, JSON.stringify(t1));
  assert.notEqual(t1.unit, 'box', JSON.stringify(t1));
  assert.equal(t1.unitPriceMinor, 100);
});

// --- F2: the stock unit named explicitly --------------------------------------------------------

test('F2 a Serie saved while units were off (no line ids) saves again with the stock-unit triple once units are on; the bare price is still refused', () => {
  const w = world({ unitsOn: false });
  const line = { itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' };
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [line], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const sid = s.schedule.id;
  assert.equal('id' in tpl(w, sid)[0], false, 'units off: no id (D278)');
  w.set('items.units', 'on');
  w.boxUp();
  const bare = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [line] }, idempotencyKey: w.key('bare') });
  assert.equal(bare.ok, false, 'a price that names no unit stays refused (R4-P9, R5)');
  assert.equal(bare.error, 'unit_factor_required');
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ ...line, unit: 'piece', unitNum: 1, unitDen: 1 }] }, idempotencyKey: w.key('ru') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const [t1] = tpl(w, sid);
  assert.equal(t1.unitNum ?? null, null, `written as a stock-unit line of today: ${JSON.stringify(t1)}`);
  assert.equal(t1.unit ?? null, null, JSON.stringify(t1));
  assert.equal(t1.unitPriceMinor, 100);
  w.must('run_due_recurring', {});
  assertPiece(runLines(w, sid)[0], 2000, 'run');
});

test('F2 update_document and quotes_update: the stock-unit triple on a line with no id is the stock unit, written with no factor', () => {
  const w = world();
  const id = pieceInvoice(w);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ itemId: w.itemId, quantityMilli: 7000, unitPriceMinor: 100, taxCode: 'UST81', unit: 'piece', unitNum: 1, unitDen: 1 }] }, idempotencyKey: w.key('up') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const [l] = docLines(w, id);
  assertPiece(l, 7000, 'document');
  assert.equal(l.unit, null, 'no stamp, no label: exactly a stock-unit line of today');
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81', unit: 'piece', unitNum: 1, unitDen: 1 }], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.quoteId ?? q.document?.id;
  const qu = w.run('quotes_update', { quoteId, patch: { lines: [{ itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81', unit: 'piece', unitNum: 1, unitDen: 1 }] }, idempotencyKey: w.key('qu') });
  assert.equal(qu.ok, true, JSON.stringify(qu));
  assertPiece(docLines(w, quoteId)[0], 2000, 'quote');
});

test('F2 the stock unit with another factor than 1/1 is refused unit_factor_changed', () => {
  const w = world();
  const id = pieceInvoice(w);
  const [l0] = docLines(w, id);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81', unit: 'piece', unitNum: 2, unitDen: 1 }] }, idempotencyKey: w.key('up') });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'unit_factor_changed');
  assertPiece(docLines(w, id)[0], 5000, 'unchanged');
});

for (const unitsOn of [true, false]) {
  test(`F2 every create takes the stock-unit triple and writes a stock-unit line of today (units ${unitsOn ? 'on' : 'off'})`, () => {
    const w = world({ unitsOn });
    const triple = { unit: 'piece', unitNum: 1, unitDen: 1 };
    const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81', ...triple }], idempotencyKey: w.key('doc') });
    const [dl] = docLines(w, doc.document?.id ?? doc.documentId);
    assertPiece(dl, 3000, 'create_document');
    assert.equal(dl.unit, null);
    const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81', ...triple }], idempotencyKey: w.key('q') });
    const [ql] = docLines(w, q.quote?.id ?? q.quoteId ?? q.document?.id);
    assertPiece(ql, 3000, 'quotes_create');
    const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81', ...triple }], idempotencyKey: w.key('so') });
    const [sl] = soLines(w, so.salesOrder?.id ?? so.order?.id ?? so.id);
    assertPiece(sl, 3000, 'sales_order_create');
    const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 3000, unitPriceMinor: 100, taxCode: 'UST81', ...triple }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: w.key('s') });
    const [t] = tpl(w, s.schedule.id);
    assert.equal(t.unitNum ?? null, null, JSON.stringify(t));
    assert.equal(t.unit ?? null, null, JSON.stringify(t));
  });
}

// --- F3: one stored id, one payload line --------------------------------------------------------

test('F3 a duplicated id is refused invalid_input in update_document, quotes_update and update_recurring_schedule', () => {
  const w = world();
  const id = pieceInvoice(w);
  const [l0] = docLines(w, id);
  const dup = (extra) => [{ id: l0.id, itemId: w.itemId, quantityMilli: 1000, taxCode: 'UST81', ...extra }, { id: l0.id, itemId: w.itemId, quantityMilli: 4000, taxCode: 'UST81', ...extra }];
  const d = w.run('update_document', { documentId: id, patch: { lines: dup() }, idempotencyKey: w.key('up') });
  assert.equal(d.ok, false, JSON.stringify(d));
  assert.equal(d.error, 'invalid_input');
  assert.equal(docLines(w, id).length, 1, 'nothing written');

  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81', unit: 'piece', unitNum: 1, unitDen: 1 }], idempotencyKey: w.key('q') });
  const quoteId = q.quote?.id ?? q.quoteId ?? q.document?.id;
  const [q0] = docLines(w, quoteId);
  const qu = w.run('quotes_update', { quoteId, patch: { lines: [{ id: q0.id, itemId: w.itemId, quantityMilli: 1000, taxCode: 'UST81' }, { id: q0.id, itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }] }, idempotencyKey: w.key('qu') });
  assert.equal(qu.ok, false, JSON.stringify(qu));
  assert.equal(qu.error, 'invalid_input');

  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }], interval: 'monthly', anchorDate: w.today, dueDays: 30, idempotencyKey: 's' });
  const [t0] = tpl(w, s.schedule.id);
  const line = { id: t0.id, itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' };
  const ru = w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: [line, { ...line, quantityMilli: 3000 }] }, idempotencyKey: w.key('ru') });
  assert.equal(ru.ok, false, JSON.stringify(ru));
  assert.equal(ru.error, 'invalid_input');
});

test('F3: with units off a repeated id is refused too: one stored line cannot be two (A10 US-A10.31)', () => {
  const w = world({ unitsOn: false });
  const id = pieceInvoice(w);
  const [l0] = docLines(w, id);
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: l0.id, itemId: w.itemId, quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }, { id: l0.id, itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 100, taxCode: 'UST81' }] }, idempotencyKey: w.key('up') });
  // Until 22.12.2026 both lines passed as new ones; ids are stable since D315, so the save would have to pick one.
  assert.equal(r.error, 'invalid_input', JSON.stringify(r));
  assert.deepEqual(docLines(w, id).map((l) => l.id), [l0.id]);
});
