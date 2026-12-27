// @ts-nocheck
/**
 * A10 US-A10.33: saved sets of lines. Synthetic data only.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - a set is added whole or not at all: one row that no longer fits leaves the draft byte for byte as it was, and every
 *    such row is named, not the first alone;
 *  - `current` prices through the one filler (customer, day, quantity), `as_saved` takes the saved price, and a price in
 *    another currency is never carried over;
 *  - a line keeps the unit it was saved in: never pieces that turn into boxes;
 *  - the same key adds nothing twice (on rows); another workspace's set, document and order are unknown;
 *  - adding to an order leaves the lines that stand there as they are, and nothing posts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { book, confirmedOrder, lineRows } from './so-w0-support.mjs';
import { LINE_FIELDS } from '../../dist/core/sales/documentEdit.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const all = (w, table, where, ...params) => w.store.db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY rowid`).all(...params);
const dump = (w) => Object.fromEntries(['document', 'document_line', 'document_part', 'document_revision', 'sales_order', 'so_line', 'line_set', 'line_set_row', 'journal_entry'].map((t) => [t, all(w, t, 'workspace_id = ?', w.workspaceId)]));

function article(w, over = {}) {
  return w.must('create_item', { name: 'Schraube M8', defaultUnitPriceMinor: 1200, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: w.key('i'), ...over }).item.id;
}
/** The customer pays 10.00, from 100 pieces 8.00. */
function tiered(w, itemId) {
  const priceListId = w.must('price_lists_upsert', { name: 'Mengenpreise', contactId: w.contactId, idempotencyKey: w.key('pl') }).priceList.id;
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 1000, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 800, minQtyMilli: 100000, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
}
const draft = (w, type = 'invoice', lines = [], over = {}) => {
  const input = { contactId: w.contactId, lines, idempotencyKey: w.key('d'), ...over };
  return w.must(type === 'quote' ? 'quotes_create' : 'create_document', type === 'quote' ? input : { type, ...input }).document.id;
};
const save = (w, input) => w.must('line_set_save', { name: `Satz ${w.key('n')}`, idempotencyKey: w.key('ls'), ...input }).lineSet;
const add = (w, documentId, lineSetId, over = {}) => w.run('document_edit', { documentId, ops: [{ op: 'saved_lines_add', lineSetId, ...over }], idempotencyKey: w.key('add') });
const setting = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
/** A refusal of `run` that leaves every table of the workspace as it was. */
function refused(w, run) {
  const before = dump(w);
  const r = run();
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.deepEqual(dump(w), before, 'a refusal writes nothing');
  return r;
}

/** A draft invoice with a heading, an article with its own text, a free line, a subtotal and a page break. */
function fullDraft(w, itemId) {
  const documentId = draft(w, 'invoice', [{ itemId, description: 'Schrauben verzinkt', quantityMilli: 2000, unitPriceMinor: 1100, taxCode: 'UST81', supplyDate: '2026-07-01' }, { description: 'Montage', quantityMilli: 1500, unitPriceMinor: 12000, taxCode: 'UST81' }]);
  const [a, b] = w.must('get_document', { documentId }).lines.map((l) => l.id);
  w.must('document_edit', {
    documentId,
    ops: [
      { op: 'part_add', part: { kind: 'group', label: 'Material' }, after: null },
      { op: 'part_add', part: { kind: 'text', body: 'Rostfrei, Klasse A2.', bound: true }, after: a },
      { op: 'part_add', part: { kind: 'subtotal' }, after: b, ref: 's' },
      { op: 'part_add', part: { kind: 'page_break' }, after: 's' },
    ],
    idempotencyKey: w.key('parts'),
  });
  return { documentId, a, b };
}

test('the rows of a draft are kept under a name and added to another draft as one entry, which one undo takes back', () => {
  const w = book();
  const itemId = article(w);
  const from = fullDraft(w, itemId);
  const saved = w.must('line_set_save', { name: '  Montage Standard ', from: { documentId: from.documentId }, idempotencyKey: 'ls' });
  assert.equal(saved.lineSet.name, 'Montage Standard');
  assert.deepEqual(saved.left, []);
  assert.deepEqual(saved.lineSet.rows.map((r) => r.kind), ['group', 'line', 'text', 'line', 'subtotal', 'page_break']);
  assert.ok(!JSON.stringify(saved.lineSet).includes('2026-07-01'), 'the date belongs to the document it was written on');

  const to = draft(w, 'invoice', [{ description: 'Erste', unitPriceMinor: 100, taxCode: 'UST81' }, { description: 'Letzte', unitPriceMinor: 200, taxCode: 'UST81' }]);
  const first = w.must('get_document', { documentId: to }).lines[0].id;
  const before = w.must('get_document', { documentId: to });
  const r = w.must('document_edit', { documentId: to, ops: [{ op: 'saved_lines_add', lineSetId: saved.lineSet.id, after: first, ref: 'satz' }], idempotencyKey: 'add' });
  assert.deepEqual(r.lines.map((l) => l.description), ['Erste', 'Schrauben verzinkt', 'Montage', 'Letzte']);
  assert.deepEqual(r.rows.map((x) => (x.line !== undefined ? 'line' : r.parts.find((p) => p.id === x.part).kind)), ['line', 'group', 'line', 'text', 'line', 'subtotal', 'page_break', 'line']);
  assert.equal(r.refs.satz, r.rows[1].part, 'ref names the first row that was added');
  assert.equal(r.parts.find((p) => p.kind === 'text').bound, true);
  // The article is priced as today (12.00), not as on the invoice it came from (11.00); the free line keeps its price.
  assert.deepEqual(r.lines.slice(1, 3).map((l) => [l.quantityMilli, l.unitPriceMinor, l.taxCode, l.supplyDate]), [[2000, 1200, 'UST81', null], [1500, 12000, 'UST81', null]]);
  assert.equal(r.document.subtotalMinor, 100 + 2400 + 18000 + 200);
  assert.equal(all(w, 'document_revision', 'document_id = ?', to).length, 2, 'the draft and one entry');
  const back = w.must('document_undo', { documentId: to, revisionId: r.revisionId, idempotencyKey: 'undo' });
  assert.deepEqual([back.rows, back.lines, back.parts], [before.rows, before.lines, before.parts]);
  assert.equal(all(w, 'journal_entry', 'workspace_id = ?', w.workspaceId).length, 0);
});

test('chosen rows: a line brings the texts that belong to it, a text without its line is free, an unknown row is refused', () => {
  const w = book();
  const from = fullDraft(w, article(w));
  const parts = w.must('get_document', { documentId: from.documentId }).parts;
  const text = parts.find((p) => p.kind === 'text').id;
  assert.deepEqual(save(w, { from: { documentId: from.documentId, rowIds: [from.a] } }).rows.map((r) => [r.kind, r.bound ?? false]), [['line', false], ['text', true]]);
  assert.deepEqual(save(w, { from: { documentId: from.documentId, rowIds: [text, from.b] } }).rows.map((r) => [r.kind, r.bound ?? false]), [['text', false], ['line', false]]);
  const r = refused(w, () => w.run('line_set_save', { name: 'x', from: { documentId: from.documentId, rowIds: [from.a, 'docline_fremd'] }, idempotencyKey: 'u' }));
  assert.deepEqual([r.error, r.ids], ['row_not_found', ['docline_fremd']]);
});

test('current asks the price list for this customer and quantity, as_saved takes the saved price, prices decides once', () => {
  const w = book();
  const itemId = article(w);
  tiered(w, itemId);
  const set = save(w, { rows: [{ itemId, quantityMilli: 150000, unitPriceMinor: 990, taxCode: 'UST81', description: 'Schrauben' }, { description: 'Pauschale', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  const prices = (r) => (assert.ok(r.ok, JSON.stringify(r)), r.lines.map((l) => [l.unitPriceMinor, l.priceOrigin]));
  assert.deepEqual(prices(add(w, draft(w), set.id)), [[800, 'calculated'], [5000, 'typed']]);
  assert.deepEqual(prices(add(w, draft(w, 'quote'), set.id, { prices: 'as_saved' })), [[990, 'typed'], [5000, 'typed']]);
  setting(w, 'documents.line_set_prices', 'as_saved');
  assert.deepEqual(prices(add(w, draft(w, 'order'), set.id)), [[990, 'typed'], [5000, 'typed']]);
  assert.deepEqual(prices(add(w, draft(w), set.id, { prices: 'current' })), [[800, 'calculated'], [5000, 'typed']]);
  // Another customer pays the item's own price, also when the customer is changed in the same call.
  const other = w.must('create_contact', { partyRole: 'customer', name: 'Schreinerei Ahorn', idempotencyKey: 'c2' }).contact.id;
  const r = w.must('document_edit', { documentId: draft(w), ops: [{ op: 'set', fields: { contactId: other } }, { op: 'saved_lines_add', lineSetId: set.id, prices: 'current' }], idempotencyKey: 'both' });
  assert.equal(r.lines[0].unitPriceMinor, 1200);
  const last = draft(w);
  assert.equal(refused(w, () => add(w, last, set.id, { prices: 'cheap' })).error, 'invalid_input');
});

test('a price not known yet stays open on a document, and is refused by name on a sales order', () => {
  const w = book();
  const itemId = article(w);
  const set = save(w, { rows: [{ itemId, unitPriceMinor: null, taxCode: 'UST81' }, { description: 'Nach Aufwand', unitPriceMinor: null, taxCode: 'UST81' }] });
  assert.deepEqual(add(w, draft(w), set.id).lines.map((l) => [l.unitPriceMinor, l.priceOpen]), [[1200, false], [0, true]]);
  const saved = add(w, draft(w), set.id, { prices: 'as_saved' });
  assert.deepEqual(saved.lines.map((l) => [l.unitPriceMinor, l.priceOpen, l.description]), [[0, true, 'Schraube M8'], [0, true, 'Nach Aufwand']]);
  const order = w.must('sales_order_create', { contactId: w.contactId, lines: [], idempotencyKey: 'o' }).salesOrder.id;
  const r = refused(w, () => w.run('sales_order_add_line_set', { salesOrderId: order, lineSetId: set.id, idempotencyKey: 'a' }));
  assert.deepEqual([r.error, r.problems.map((p) => [p.row, p.error])], ['line_set_not_addable', [[2, 'line_without_price']]]);
});

test('every row that no longer fits is named at once and the draft stays as it was', () => {
  const w = book();
  setting(w, 'items.units', 'on');
  const archived = article(w, { name: 'Dübel' });
  const box = article(w, { name: 'Nagel' });
  const fine = article(w, { name: 'Leim' });
  const gone = article(w, { name: 'Kitt' });
  w.must('item_unit_set', { itemId: box, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const set = save(w, {
    rows: [
      { itemId: archived, unitPriceMinor: 100, taxCode: 'UST81' },
      { itemId: box, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 900, taxCode: 'UST81' },
      { itemId: fine, unitPriceMinor: 700, taxCode: 'UST81' },
      { itemId: gone, unitPriceMinor: 700, taxCode: 'UST81', description: 'Kitt weiss' },
      { description: 'Alter Satz', unitPriceMinor: 700, taxCode: 'UST26' },
      { description: 'Wahl', unitPriceMinor: 700, taxCode: 'UST81', optional: true },
    ],
  });
  w.must('archive_item', { itemId: archived, idempotencyKey: 'ar' });
  w.must('item_unit_set', { itemId: box, unit: 'box', num: 10, den: 1, idempotencyKey: 'u2' });
  w.must('delete_item', { itemId: gone, idempotencyKey: 'del' });
  w.store.db.prepare("UPDATE tax_code SET active = 0 WHERE workspace_id = ? AND code = 'UST26'").run(w.workspaceId);
  const to = draft(w, 'invoice', [{ description: 'Steht schon', unitPriceMinor: 100, taxCode: 'UST81' }]);
  const r = refused(w, () => add(w, to, set.id));
  assert.equal(r.error, 'line_set_not_addable');
  assert.equal(r.op, 0);
  assert.deepEqual(r.problems.map((p) => [p.row, p.description, p.error]), [
    [1, 'Dübel', 'item_archived'],
    [2, 'Nagel', 'unit_factor_changed'],
    [4, 'Kitt weiss', 'unknown_item'],
    [5, 'Alter Satz', 'archived_tax_code'],
    [6, 'Wahl', 'invalid_input'],
  ]);
  assert.equal(refused(w, () => add(w, to, set.id, { prices: 'as_saved' })).problems.length, 5);
});

test('a line keeps the unit it was saved in, whatever unit the article is sold in later', () => {
  const w = book();
  setting(w, 'items.units', 'on');
  const itemId = article(w);
  const set = save(w, { rows: [{ itemId, quantityMilli: 3000, unitPriceMinor: 1200, taxCode: 'UST81' }, { itemId, unit: 'Muster', quantityMilli: 1000, unitPriceMinor: 0, taxCode: 'UST81' }] });
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  w.must('update_item', { itemId, patch: { unitSales: 'box' }, idempotencyKey: 'us' });
  for (const prices of ['current', 'as_saved']) {
    const r = add(w, draft(w), set.id, { prices });
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual([r.lines[0].unit ?? null, r.lines[0].quantityMilli, r.lines[0].unitPriceMinor], [null, 3000, 1200], `${prices}: 3 pieces, not 3 boxes`);
    assert.equal(r.lines[1].unitLabel, 'Muster');
  }
  // The article learns the word as a unit of its own: the words of the line stay words.
  w.must('item_unit_set', { itemId, unit: 'Muster', num: 5, den: 1, idempotencyKey: 'm' });
  assert.equal(add(w, draft(w), set.id).lines[1].unitLabel, 'Muster');
  // In boxes it stays in boxes, and with units off it is refused, not turned into pieces.
  const boxes = save(w, { rows: [{ itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 14000, taxCode: 'UST81' }] });
  const r = add(w, draft(w), boxes.id, { prices: 'as_saved' });
  assert.deepEqual([r.lines[0].unit, r.lines[0].unitNum, r.lines[0].unitPriceMinor], ['box', 12, 14000]);
  assert.equal(add(w, draft(w), boxes.id).lines[0].unitPriceMinor, 14400);
  setting(w, 'items.units', 'off');
  const to = draft(w);
  assert.equal(refused(w, () => add(w, to, boxes.id)).problems[0].error, 'unit_factor_invalid');
  assert.deepEqual(refused(w, () => add(w, to, set.id)).problems.map((p) => [p.row, p.error, p.setting]), [[2, 'setting_off', 'items.units']]);
});

test('a main unit that was changed since is named: 5 pieces never become 5 metres', () => {
  const w = book();
  setting(w, 'items.units', 'on');
  const itemId = article(w);
  const set = save(w, { rows: [{ itemId, quantityMilli: 5000, unitPriceMinor: 1200, taxCode: 'UST81' }] });
  w.must('update_item', { itemId, patch: { unit: 'm' }, idempotencyKey: 'm' });
  const to = draft(w);
  const r = refused(w, () => add(w, to, set.id));
  assert.deepEqual([r.problems[0].error, r.problems[0].unit, r.problems[0].live], ['unit_factor_changed', 'piece', 'm']);
});

test('a saved price is never carried into another currency', () => {
  const w = book();
  const itemId = article(w);
  const set = save(w, { rows: [{ itemId, unitPriceMinor: 1100, taxCode: 'UST81' }, { description: 'Montage', unitPriceMinor: 5000, taxCode: 'UST81' }, { description: 'Gratis dazu', unitPriceMinor: 0, taxCode: 'UST81' }] });
  assert.equal(set.currency, 'CHF');
  const to = draft(w, 'invoice', [], { currency: 'EUR' });
  assert.deepEqual(refused(w, () => add(w, to, set.id, { prices: 'as_saved' })).problems.map((p) => [p.row, p.error]), [[1, 'currency_mismatch'], [2, 'currency_mismatch']]);
  assert.deepEqual(refused(w, () => add(w, to, set.id)).problems.map((p) => [p.row, p.error]), [[1, 'currency_mismatch'], [2, 'currency_mismatch']]);
  // Changed in the same call, the draft is judged in its new currency.
  assert.ok(w.run('document_edit', { documentId: to, ops: [{ op: 'set', fields: { currency: 'CHF' } }, { op: 'saved_lines_add', lineSetId: set.id }], idempotencyKey: 'chf' }).ok);
});

test('a sales order: the lines are appended, the ones that stand there stay as they are', () => {
  const w = book();
  const itemId = article(w);
  tiered(w, itemId);
  const orderId = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 1000 }], idempotencyKey: 'o' }).salesOrder.id;
  const stood = lineRows(w, orderId);
  const set = save(w, { rows: [{ itemId, quantityMilli: 200000, unitPriceMinor: 1, taxCode: 'UST81' }, { description: 'Montage', quantityMilli: 1500, unitPriceMinor: 12000, taxCode: 'UST81' }] });
  const r = w.must('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, idempotencyKey: 'a' });
  const now = lineRows(w, orderId);
  assert.deepEqual(now.slice(0, 1), stood);
  assert.deepEqual(now.slice(1).map((l) => [l.id, l.description, l.qty, l.unit_price_rappen, l.tax_code, l.sort]), [[r.addedLineIds[0], 'Schraube M8', 200000, 800, 'UST81', 2], [r.addedLineIds[1], 'Montage', 1500, 12000, 'UST81', 3]]);
  assert.equal(now[1].stamp_name, 'Schraube M8', 'the printed name is stamped as on every order line');
  // The same key adds nothing again, on rows.
  assert.deepEqual(w.must('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, idempotencyKey: 'a' }).addedLineIds, r.addedLineIds);
  assert.equal(lineRows(w, orderId).length, 3);
  assert.equal(w.must('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, prices: 'as_saved', idempotencyKey: 'b' }).lines[3].unitPriceMinor, 1);
  // Not a draft any more: refused.
  const sent = confirmedOrder(w, [{ description: 'Fix', unitPriceMinor: 100, taxCode: 'UST81' }]);
  assert.equal(refused(w, () => w.run('sales_order_add_line_set', { salesOrderId: sent, lineSetId: set.id, idempotencyKey: 'c' })).error, 'invalid_transition');
});

test('a sales order has no headings and texts: they are named, and left out only when the call says so', () => {
  const w = book();
  const from = fullDraft(w, article(w));
  const set = save(w, { from: { documentId: from.documentId } });
  const orderId = w.must('sales_order_create', { contactId: w.contactId, lines: [], idempotencyKey: 'o' }).salesOrder.id;
  const r = refused(w, () => w.run('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, idempotencyKey: 'a' }));
  assert.equal(r.error, 'rows_not_on_order');
  assert.deepEqual(r.rows.map((x) => [x.row, x.kind, x.text]), [[1, 'group', 'Material'], [3, 'text', 'Rostfrei, Klasse A2.'], [5, 'subtotal', null], [6, 'page_break', null]]);
  assert.equal(w.must('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, withoutTexts: true, idempotencyKey: 'a' }).lines.length, 2);
});

test('saved from a sales order: the ordered quantity and unit, and a shipping charge is named as left behind', () => {
  const w = book();
  setting(w, 'items.units', 'on');
  const itemId = article(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, unit: 'box', quantityMilli: 2000, taxCode: 'UST81' }, { itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200, taxCode: 'UST81' }, { description: 'Versand', unitPriceMinor: 900, ancillary: true }], idempotencyKey: 'o' });
  const r = w.must('line_set_save', { name: 'Aus Auftrag', from: { salesOrderId: o.salesOrder.id }, idempotencyKey: 's' });
  assert.deepEqual(r.lineSet.rows.map((x) => [x.quantityMilli, x.unit ?? null, x.unitNum ?? null]), [[2000, 'box', 12], [1000, null, null]], 'the article\'s own unit is printed on the order and is no label');
  assert.deepEqual(r.left.map((l) => [l.what, l.description]), [['charge_line', 'Versand']]);
  const one = w.must('line_set_save', { name: 'Eine', from: { salesOrderId: o.salesOrder.id, soLineIds: [o.lines[1].id] }, idempotencyKey: 's2' });
  assert.equal(one.lineSet.rows.length, 1);
  const none = refused(w, () => w.run('line_set_save', { name: 'Nur Versand', from: { salesOrderId: o.salesOrder.id, soLineIds: [o.lines[2].id] }, idempotencyKey: 's3' }));
  assert.deepEqual([none.error, none.left[0].what], ['invalid_input', 'charge_line']);
});

test('names, customers and the order of the list', () => {
  const w = book();
  const other = w.must('create_contact', { partyRole: 'customer', name: 'Schreinerei Ahorn', idempotencyKey: 'c2' }).contact.id;
  const rows = [{ description: 'Zeile', unitPriceMinor: 100, taxCode: 'UST81' }];
  const general = save(w, { name: 'Service', rows });
  const taken = refused(w, () => w.run('line_set_save', { name: 'service', rows, idempotencyKey: 't' }));
  assert.deepEqual([taken.error, taken.lineSetId], ['name_taken', general.id]);
  const own = save(w, { name: 'Service', contactId: w.contactId, rows });
  save(w, { name: 'Ahorn', contactId: other, rows });
  const list = (contactId) => w.must('line_sets_list', contactId === undefined ? {} : { contactId }).lineSets.map((s) => [s.name, s.contactName, s.forCustomer]);
  assert.deepEqual(list(w.contactId), [['Service', 'Bäckerei Moser AG', true], ['Service', null, false], ['Ahorn', 'Schreinerei Ahorn', false]]);
  assert.deepEqual(list(other)[0], ['Ahorn', 'Schreinerei Ahorn', true]);
  assert.deepEqual(list().map((x) => x[1]), [null, 'Schreinerei Ahorn', 'Bäckerei Moser AG']);
  // A customer's set is usable for everybody.
  assert.ok(add(w, draft(w, 'invoice', [], { contactId: other }), own.id).ok);
  // A changed set keeps what the call leaves out.
  const renamed = w.must('line_set_save', { lineSetId: own.id, name: 'Wartung', idempotencyKey: 'r' }).lineSet;
  assert.deepEqual([renamed.id, renamed.name, renamed.contactId, renamed.rows], [own.id, 'Wartung', w.contactId, own.rows]);
  const rewritten = w.must('line_set_save', { lineSetId: own.id, contactId: null, rows: [...own.rows, { kind: 'text', body: 'Danke.' }], idempotencyKey: 'r2' }).lineSet;
  assert.deepEqual([rewritten.contactId, rewritten.rows.length], [null, 2]);
  // What the read answers is what the save takes back.
  assert.deepEqual(w.must('line_set_save', { lineSetId: own.id, rows: rewritten.rows, idempotencyKey: 'r3' }).lineSet.rows, rewritten.rows);
  w.must('line_set_delete', { lineSetId: own.id, idempotencyKey: 'x' });
  assert.equal(w.run('line_set_get', { lineSetId: own.id }).error, 'not_found');
  assert.equal(all(w, 'line_set_row', 'line_set_id = ?', own.id).length, 0);
});

test('the list for a draft says what each set comes to there, and that is what its lines come to once they are added', () => {
  const w = book();
  const itemId = article(w);
  tiered(w, itemId);
  const other = w.must('create_contact', { partyRole: 'customer', name: 'Zweite Muster AG', idempotencyKey: 'c2' }).contact.id;
  const priced = save(w, { name: 'A', rows: [{ itemId, quantityMilli: 100000, taxCode: 'UST81', unitPriceMinor: 1500, discount: { percentBp: 1000 } }, { description: 'Montage', quantityMilli: 1500, unitPriceMinor: 9999, taxCode: 'UST81' }] });
  const open = save(w, { name: 'B', rows: [{ description: 'Anfahrt', quantityMilli: 1000, taxCode: 'UST81' }] });
  const optional = save(w, { name: 'C', rows: [{ description: 'Fest', unitPriceMinor: 5000, taxCode: 'UST81' }, { description: 'Wahl', unitPriceMinor: 700, taxCode: 'UST81', optional: true }] });
  const list = (documentId) => w.must('line_sets_list', { documentId }).lineSets.map((s) => [s.id, s.addable, s.totalMinor]);
  const to = draft(w);
  // The newest first.
  assert.deepEqual(list(to), [[optional.id, false, null], [open.id, true, null], [priced.id, true, 72000 + 14999]], '100 at 8.00 less 10 percent, 1.5 at 99.99');
  assert.equal(add(w, to, priced.id).ok, true);
  assert.equal(w.must('get_document', { documentId: to }).lines.reduce((a, l) => a + l.lineTotalMinor, 0), 72000 + 14999);
  assert.deepEqual(list(draft(w, 'quote')).at(0), [optional.id, true, 5000], 'an option is not in the sum of an offer');
  assert.equal(list(draft(w, 'invoice', [], { contactId: other })).at(-1)[2], 108000 + 14999, 'another customer, the price of the article');
  w.must('issue_invoice', { invoiceId: to, idempotencyKey: 'out' });
  assert.deepEqual(list(to).map((s) => s.slice(1)), [[false, null], [false, null], [false, null]], 'an issued one takes no lines');
  const euro = w.must('line_sets_list', { documentId: draft(w, 'invoice', [], { currency: 'EUR' }) });
  assert.deepEqual([euro.documentCurrency, euro.lineSets[0].addable], ['EUR', false]);
  assert.equal(refused(w, () => w.run('line_sets_list', { documentId: 'document_none' })).error, 'not_found');
  assert.equal(refused(w, () => w.run('line_sets_list', { documentId: to, contactId: other })).error, 'invalid_input');
});

test('what cannot be a set is refused by name', () => {
  const w = book();
  const itemId = article(w);
  const line = { description: 'Zeile', unitPriceMinor: 100, taxCode: 'UST81' };
  const no = (input) => {
    const r = refused(w, () => w.run('line_set_save', { name: 'x', idempotencyKey: w.key('no'), ...input }));
    return [r.error, r.field ?? null];
  };
  assert.deepEqual(no({}), ['invalid_input', 'from']);
  assert.deepEqual(no({ rows: [] }), ['invalid_input', 'rows']);
  assert.deepEqual(no({ rows: [{ kind: 'group', label: 'Nur Titel' }] }), ['invalid_input', 'rows']);
  assert.deepEqual(no({ name: ' ', rows: [line] }), ['invalid_input', 'name']);
  assert.deepEqual(no({ rows: [{ unitPriceMinor: 100 }] }), ['invalid_input', 'rows[0].description']);
  assert.deepEqual(no({ rows: [line, { ...line, unitPriceMinor: -5 }] }), ['invalid_input', 'rows[1].unitPriceMinor']);
  assert.deepEqual(no({ rows: [{ ...line, taxCode: 'GIBTSNICHT' }] }), ['invalid_reference', 'rows[0].taxCode']);
  assert.deepEqual(no({ rows: [{ ...line, unit: 'box' }] }), ['invalid_input', 'rows[0].unit']);
  assert.deepEqual(no({ rows: [{ itemId, unit: 'box' }] }), ['setting_off', 'rows[0].unit']);
  assert.deepEqual(no({ rows: [{ itemId: 'item_fremd' }] }), ['invalid_reference', 'rows[0].itemId']);
  assert.deepEqual(no({ rows: [{ kind: 'text', body: 'x', bound: true }, line] }), ['invalid_input', 'rows[0].bound']);
  assert.deepEqual(no({ rows: [line], contactId: 'contact_fremd' }), ['invalid_reference', 'contactId']);
  assert.equal(no({ rows: [line], from: { documentId: 'x' } })[0], 'invalid_input');
  assert.equal(no({ rows: Array.from({ length: 501 }, () => line) })[0], 'invalid_input');
  // A credit note's lines are those of its invoice, on both ways.
  const note = w.must('create_document', { type: 'credit_note', contactId: w.contactId, lines: [line], idempotencyKey: 'cn' }).document.id;
  assert.equal(no({ from: { documentId: note } })[0], 'not_available');
  const set = save(w, { rows: [line] });
  assert.equal(refused(w, () => add(w, note, set.id)).error, 'not_available');
  const to = draft(w);
  assert.equal(refused(w, () => add(w, to, 'lineset_fremd')).error, 'not_found');
});

test('a source heading stays behind and is named; the lines below it bill nothing twice', () => {
  const w = book();
  const itemId = article(w);
  const orderId = confirmedOrder(w, [{ itemId, quantityMilli: 5000 }]);
  setting(w, 'sales_orders.invoicing_policy', 'ordered');
  const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: 'inv' });
  const documentId = inv.document?.id ?? inv.invoice?.id ?? inv.documentId ?? inv.invoiceId;
  w.store.db.prepare("INSERT INTO document_part (id, workspace_id, document_id, kind, place, seq, label, source_kind, source_id, created_at) VALUES ('dpart_head', ?, ?, 'group', 'lines', 0, 'Auftrag', 'order', ?, '2026-07-16')").run(w.workspaceId, documentId, orderId);
  const r = w.must('line_set_save', { name: 'Aus Rechnung', from: { documentId }, idempotencyKey: 's' });
  assert.deepEqual(r.left.map((l) => [l.what, l.label]), [['source_head', 'Auftrag']]);
  const links = () => all(w, 'so_line_invoice', 'workspace_id = ?', w.workspaceId).length;
  const before = links();
  assert.ok(add(w, draft(w), r.lineSet.id).ok);
  assert.equal(links(), before);
});

test('a preview shows what a set would bring and stores nothing; the same key adds it once', () => {
  const w = book();
  const set = save(w, { rows: [{ description: 'Montage', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  const documentId = draft(w);
  const before = dump(w);
  const seen = w.must('document_edit', { documentId, ops: [{ op: 'saved_lines_add', lineSetId: set.id }], preview: true });
  assert.deepEqual(seen.changes.map((c) => c.what), ['line_added']);
  assert.deepEqual(dump(w), before);
  const once = { documentId, ops: [{ op: 'saved_lines_add', lineSetId: set.id }], idempotencyKey: 'k' };
  w.must('document_edit', once);
  w.must('document_edit', once);
  assert.equal(all(w, 'document_line', 'document_id = ?', documentId).length, 1);
  // An issued invoice takes nothing.
  w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: 'issue' });
  assert.equal(refused(w, () => add(w, documentId, set.id)).error, 'document_immutable');
});

test('another workspace knows neither the set nor what it is made of', () => {
  const clock = fixedClock('2026-07-16T00:00:00.000Z');
  const store = new SqliteStore({ clock });
  const ids = sequenceIdGen();
  const a = book({ store, ids });
  const b = book({ store, ids, name: 'Werkstatt Birke' });
  const set = save(a, { rows: [{ description: 'Montage', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  const documentId = draft(a, 'invoice', [{ description: 'Geheim', unitPriceMinor: 100, taxCode: 'UST81' }]);
  assert.equal(b.run('line_set_get', { lineSetId: set.id }).error, 'not_found');
  assert.deepEqual(b.must('line_sets_list', {}).lineSets, []);
  for (const run of [
    () => add(b, draft(b), set.id),
    () => b.run('line_set_delete', { lineSetId: set.id, idempotencyKey: 'x' }),
    () => b.run('line_set_save', { lineSetId: set.id, name: 'Meins', idempotencyKey: 'y' }),
    () => b.run('line_set_save', { name: 'Meins', from: { documentId }, idempotencyKey: 'z' }),
  ]) {
    const before = dump(a);
    assert.equal(run().error, 'not_found');
    assert.deepEqual(dump(a), before);
  }
  assert.equal(b.run('line_set_save', { name: 'Meins', contactId: a.contactId, rows: [{ description: 'x', unitPriceMinor: 1 }], idempotencyKey: 'v' }).error, 'invalid_reference');
});

test('a merged customer brings the sets along, an erased one takes them away', () => {
  const w = book();
  const mk = (name) => w.must('create_contact', { partyRole: 'customer', name, idempotencyKey: w.key('c') }).contact.id;
  const old = mk('Tobler Doppelt');
  const kept = mk('Tobler Dachbau');
  const rows = [{ description: 'Für Frau Tobler persönlich', unitPriceMinor: 100, taxCode: 'UST81' }];
  save(w, { name: 'Dach', contactId: old, rows });
  const twin = save(w, { name: 'Dach', contactId: kept, rows });
  const general = save(w, { name: 'Dach', rows: [{ description: 'Reinigung', unitPriceMinor: 100, taxCode: 'UST81' }] });
  w.must('contacts_merge', { sourceId: old, targetId: kept, idempotencyKey: 'm' });
  assert.deepEqual(w.must('line_sets_list', { contactId: kept }).lineSets.map((s) => s.forCustomer), [true, true, false]);
  assert.deepEqual(w.must('line_sets_list', { contactId: old }).lineSets.map((s) => s.forCustomer), [true, true, false], 'asked by the record that was merged away');
  // Two sets of one name stand side by side now, and each can still be changed.
  assert.ok(w.run('line_set_save', { lineSetId: twin.id, rows, idempotencyKey: 'edit' }).ok);
  const gone = w.must('contacts_anonymise', { contactId: kept, idempotencyKey: 'an' });
  assert.equal(gone.lineSetsDeleted, 2);
  assert.deepEqual(all(w, 'line_set', 'workspace_id = ?', w.workspaceId).map((s) => s.id), [general.id]);
  assert.deepEqual([...new Set(all(w, 'line_set_row', 'workspace_id = ?', w.workspaceId).map((r) => r.line_set_id))], [general.id]);
});

test('a restored copy of the book has the sets under its own ids, and they are added there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-line-sets-'));
  try {
    const w = book();
    const itemId = article(w);
    const set = save(w, { name: 'Dach', contactId: w.contactId, rows: [{ kind: 'group', label: 'Material' }, { itemId, quantityMilli: 2000, unitPriceMinor: 900, taxCode: 'UST81' }] });
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1', backupDir: dir };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    assert.ok(backup.ok, JSON.stringify(backup));
    const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.ok(copy.ok, JSON.stringify(copy));
    const inCopy = (verb, input) => w.must(verb, { ...input, workspaceId: copy.workspaceId });
    const there = inCopy('line_sets_list', {}).lineSets;
    assert.deepEqual(there.map((s) => [s.name, s.contactName, s.rowCount]), [['Dach', 'Bäckerei Moser AG', 2]]);
    assert.notEqual(there[0].id, set.id);
    const row = inCopy('line_set_get', { lineSetId: there[0].id }).lineSet.rows[1];
    assert.notEqual(row.itemId, itemId);
    assert.equal(w.store.db.prepare('SELECT workspace_id FROM item WHERE id = ?').get(row.itemId).workspace_id, copy.workspaceId, 'the row names the article of the copy');
    const doc = inCopy('create_document', { type: 'invoice', contactId: there[0].contactId, lines: [], idempotencyKey: 'd' }).document.id;
    assert.equal(inCopy('document_edit', { documentId: doc, ops: [{ op: 'saved_lines_add', lineSetId: there[0].id }], idempotencyKey: 'e' }).lines[0].unitPriceMinor, 1200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the census: a new column of a line is named here as kept or as left ----------------------------------------------

const DOC_KEPT = { item_id: 1, description: 1, quantity_milli: 1, unit_price_minor: 1, tax_code: 1, optional: 1, price_open: 1, unit: 1, unit_num: 1, unit_den: 1, cost_center_id: 1, discount_kind: 1, discount_value: 1, discount_qty: 1 };
const DOC_LEFT = {
  id: 'its own row', document_id: 'one document', workspace_id: 'the tenant', position: 'the draft numbers its lines', line_total_minor: 'derived',
  supply_date: 'the date of one supply', supply_period_end: 'the date of one supply', credited_line_position: 'a credit of one invoice', source_line_position: 'one conversion',
  revenue_account_id: 'stamped at issue', written_account_id: 'the account of the item on the day this draft was written', skonto_minor: 'the Skonto one credit note took over', account_override_id: 'written by the billing of hours', filled_from_item_at: 'filled anew when added', filled_price_minor: 'filled anew', filled_tax_code: 'filled anew', filled_account_id: 'filled anew',
  price_row_id: 'the price list row of that day', price_origin: 'decided anew: calculated or typed', price_trace_id: 'how one price was made, for one customer and one day: a fresh price gets its own, a saved one has none', set_basis: 'frozen at issue', cost_price_minor: 'the cost of that day', cost_source: 'the cost of that day',
  agreed_price_minor: 'agreed for one document', agreed_unit: 'agreed for one document', agreed_unit_num: 'agreed for one document', agreed_unit_den: 'agreed for one document', agreed_deviation_reason: 'agreed for one document',
};
const SO_KEPT = { item_id: 1, description: 1, qty: 1, closed_qty: 1, unit_price_rappen: 1, tax_code: 1, stamp_unit: 1, unit_num: 1, unit_den: 1, discount_kind: 1, discount_value: 1, discount_qty: 1 };
const SO_LEFT = {
  id: 'its own row', workspace_id: 'the tenant', sales_order_id: 'one order', sort: 'the order numbers its lines', created_at: 'its own day', supply_date: 'the date of one supply', supply_period_end: 'the date of one supply',
  unit_price_base_rappen: 'the rate of that day', fx_rate: 'the rate of that day', delivered_qty: 'what became of one order', backorder_qty: 'what became of one order', invoiced_qty: 'what became of one order',
  source_line_position: 'one conversion', ancillary: 'a charge stays behind and is named', price_row_id: 'the price list row of that day', price_trace_id: 'as on a document line', stamp_name: 'the printed name of that day', cost_price_minor: 'the cost of that day', cost_source: 'the cost of that day',
  price_origin: 'said again: asked now, or typed for a saved price', from_offer: 'no line of a set came from the offer of this order',
  written_account_id: 'as on a document line', agreement_line_id: 'one agreement of one customer', promised_on: 'the day of one delivery', wanted_on: 'the day of one delivery',
};

test('every column of a document line and of an order line is named as kept in a set or left, with the reason', () => {
  const w = book();
  for (const [table, kept, left] of [['document_line', DOC_KEPT, DOC_LEFT], ['so_line', SO_KEPT, SO_LEFT]]) {
    const columns = w.store.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).sort();
    assert.deepEqual([...Object.keys(kept), ...Object.keys(left)].sort(), columns, `${table}: a new column says here whether a saved set keeps it (src/core/sales/lineSets.ts)`);
  }
});

test('a unit that counts another number from a day on («gilt ab»): the set goes in for a day before it and is refused for one after', () => {
  const w = book();
  setting(w, 'items.units', 'on');
  const itemId = article(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const setId = save(w, { rows: [{ itemId, quantityMilli: 2000, unit: 'box', unitPriceMinor: 9000, taxCode: 'UST81' }], currency: 'CHF' }).id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, validFrom: '2026-09-01', idempotencyKey: 'u2' });

  const order = (supplyDate, key) => w.must('sales_order_create', { contactId: w.contactId, supplyDate, lines: [], idempotencyKey: key }).salesOrder.id;
  const july = order('2026-08-31', 'before');
  for (const [prices, key] of [['as_saved', 'a1'], ['current', 'a2']]) w.must('sales_order_add_line_set', { salesOrderId: july, lineSetId: setId, prices, idempotencyKey: key });
  assert.deepEqual(lineRows(w, july).map((l) => [l.unit_num, l.price_origin, l.from_offer]), [[12, 'typed', 0], [12, 'calculated', 0]]);
  const later = order('2026-09-01', 'after');
  const no = refused(w, () => w.run('sales_order_add_line_set', { salesOrderId: later, lineSetId: setId, idempotencyKey: 'a3' }));
  assert.match(JSON.stringify(no), /unit_factor_changed/);

  assert.ok(add(w, draft(w, 'invoice', [], { supplyDate: '2026-08-31' }), setId).ok);
  const invoice = draft(w, 'invoice', [], { supplyDate: '2026-09-01' });
  assert.match(JSON.stringify(refused(w, () => add(w, invoice, setId))), /unit_factor_changed/);
});

/** What a caller may say about a line (`document_edit`), and what a set makes of it. */
const FIELD_KEPT = { itemId: 'item_id', description: 'description', quantityMilli: 'quantity_milli', unitPriceMinor: 'unit_price_minor', taxCode: 'tax_code', optional: 'optional', unit: 'unit', unitNum: 'unit_num', unitDen: 'unit_den', costCenterId: 'cost_center_id', discount: 'discount_value' };
const FIELD_LEFT = { price: 'a word for one edit: ask the price again or leave it open', supplyDate: 'the date of one supply', supplyPeriodEnd: 'the date of one supply', fillFromItem: 'how one edit fills its line' };

test('every field a line can be given is named as kept in a set or left', () => {
  assert.deepEqual([...Object.keys(FIELD_KEPT), ...Object.keys(FIELD_LEFT)].sort(), [...LINE_FIELDS].sort(), 'a new field of a line says here whether a saved set keeps it (src/core/sales/lineSets.ts)');
  for (const column of Object.values(FIELD_KEPT)) assert.ok(column in DOC_KEPT, `${column} is a kept column`);
});

test('what is named as kept arrives: each kept column, filled with something, is the same after saving and adding', () => {
  const w = book();
  setting(w, 'items.units', 'on');
  const itemId = article(w);
  w.must('item_unit_set', { itemId, unit: 'box', num: 25, den: 2, idempotencyKey: 'u' });
  // Two lines: a line whose price is open has none to keep. A column added to DOC_KEPT needs a value here.
  const lines = [
    { itemId, description: 'Schrauben verzinkt', quantityMilli: 2500, unit: 'box', unitNum: 25, unitDen: 2, unitPriceMinor: 9990, taxCode: 'UST26', optional: true, costCenterId: centre(w, 'A'), discount: { amountMinor: 150, grows: true, quantityMilli: 2000 } },
    { description: 'Nach Aufwand', quantityMilli: 1500, unitPriceMinor: null, taxCode: 'UST81' },
  ];
  const from = draft(w, 'quote');
  w.must('document_edit', { documentId: from, ops: lines.map((line) => ({ op: 'line_add', line })), idempotencyKey: 'open' });
  const to = draft(w, 'quote');
  assert.ok(add(w, to, save(w, { from: { documentId: from } }).id, { prices: 'as_saved' }).ok);
  const plain = w.store.db.prepare('SELECT name, dflt_value AS d FROM pragma_table_info(?)');
  const defaults = Object.fromEntries(plain.all('document_line').map((c) => [c.name, c.d]));
  const [was, now] = [from, to].map((id) => all(w, 'document_line', 'workspace_id = ? AND document_id = ? ', w.workspaceId, id));
  for (const column of Object.keys(DOC_KEPT)) {
    assert.ok(was.some((l) => l[column] !== null && String(l[column]) !== defaults[column]), `${column} is filled on the source, else this test says nothing about it`);
    assert.deepEqual(now.map((l) => l[column]), was.map((l) => l[column]), `${column} is kept`);
  }

  const order = (rows, key) => w.must('sales_order_create', { contactId: w.contactId, lines: rows, idempotencyKey: key }).salesOrder.id;
  const { optional: _quoteOnly, costCenterId: _none, ...orderLine } = lines[0];
  const source = order([orderLine], 'from');
  const target = order([], 'to');
  w.must('sales_order_add_line_set', { salesOrderId: target, lineSetId: save(w, { from: { salesOrderId: source } }).id, prices: 'as_saved', idempotencyKey: 'a' });
  const [[a], [b]] = [lineRows(w, source), lineRows(w, target)];
  for (const column of Object.keys(SO_KEPT)) {
    // The struck remainder is kept inside the quantity: a set holds what was ordered.
    if (column === 'closed_qty') continue;
    assert.notEqual(a[column], null, `${column} is filled on the source`);
    assert.equal(b[column], a[column], `${column} is kept`);
  }
});

test('a price asked when a set is added keeps how it was made, on a document and on an order; a saved price has none', () => {
  const w = book();
  const itemId = article(w);
  tiered(w, itemId);
  const from = draft(w, 'invoice', [{ itemId, quantityMilli: 1000, fillFromItem: true }]);
  const [stood] = all(w, 'document_line', 'document_id = ?', from);
  assert.ok(stood.price_trace_id, 'the line the set is saved from has a trace');
  const set = save(w, { from: { documentId: from } });
  const steps = (id) => w.store.db.prepare('SELECT price_minor AS price, currency FROM price_trace WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
  const orderId = w.must('sales_order_create', { contactId: w.contactId, lines: [], idempotencyKey: 'o' }).salesOrder.id;
  const line = {
    document: (prices) => {
      const to = draft(w);
      assert.ok(add(w, to, set.id, { prices }).ok);
      return all(w, 'document_line', 'document_id = ?', to)[0];
    },
    order: (prices) => {
      w.must('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, prices, idempotencyKey: prices });
      return lineRows(w, orderId).at(-1);
    },
  };
  for (const [where, added] of Object.entries(line)) {
    assert.deepEqual({ ...steps(added('current').price_trace_id) }, { price: 1000, currency: 'CHF' }, `${where}: the price of the list, with its steps`);
    assert.equal(added('as_saved').price_trace_id, null, `${where}: a saved price was not worked out here`);
  }
});

// --- the discount and the cost centre of a line -------------------------------------------------------------------------

const centre = (w, code) => w.must('create_cost_center', { code, name: `Bereich ${code}`, idempotencyKey: w.key('cc') }).costCenterId;
const lineOf = (w, documentId) => all(w, 'document_line', 'workspace_id = ? AND document_id = ?', w.workspaceId, documentId);
const figures = (l) => [l.discount_kind, l.discount_value, l.discount_qty, l.line_total_minor];

test('a discount is kept as it was agreed: a percent, an amount and one that grows, whatever the setting says later', () => {
  const w = book();
  const itemId = article(w);
  const from = draft(w, 'invoice', [
    { itemId, quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { percentBp: 1000 } },
    { description: 'Montage', quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81', discount: { amountMinor: 700, grows: false } },
    { description: 'Miete', quantityMilli: 4000, unitPriceMinor: 2500, taxCode: 'UST81', discount: { amountMinor: 200, grows: true, quantityMilli: 1000 } },
  ]);
  assert.deepEqual(lineOf(w, from).map(figures), [['percent', 1000, null, 2700], ['amount', 700, null, 9300], ['amount_grows', 200, 1000, 9200]]);
  const set = save(w, { from: { documentId: from } });
  assert.deepEqual(set.rows.map((r) => r.discount), [{ percentBp: 1000 }, { amountMinor: 700, grows: false }, { amountMinor: 200, grows: true, quantityMilli: 1000 }]);
  setting(w, 'documents.discount_on_quantity', 'grows');
  const saved = draft(w);
  assert.ok(add(w, saved, set.id, { prices: 'as_saved' }).ok);
  assert.deepEqual(lineOf(w, saved).map(figures), lineOf(w, from).map(figures));
  const today = draft(w);
  assert.ok(add(w, today, set.id).ok);
  assert.deepEqual(figures(lineOf(w, today)[0]), ['percent', 1000, null, 3240], 'ten percent off the price of today: 3 x 12.00');
  // What the read answers can be sent back as it is.
  const again = w.must('line_set_save', { lineSetId: set.id, rows: set.rows, currency: 'CHF', idempotencyKey: w.key('back') }).lineSet;
  assert.deepEqual(again.rows, set.rows);
});

test('a discount above the line, and an amount off in another currency, are named and nothing is added', () => {
  const w = book();
  const itemId = article(w);
  const set = save(w, { rows: [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81', discount: { amountMinor: 3000 } }, { itemId, quantityMilli: 1000, taxCode: 'UST81', discount: { percentBp: 500 } }], currency: 'CHF' });
  const to = draft(w);
  const r = refused(w, () => add(w, to, set.id));
  assert.deepEqual(r.problems.map((p) => [p.row, p.error, p.grossMinor, p.discountMinor]), [[1, 'discount_above_line', 1200, 3000]], 'the article costs 12.00 today');
  const euro = draft(w, 'invoice', [], { currency: 'EUR' });
  const f = refused(w, () => add(w, euro, set.id));
  assert.ok(f.problems.some((p) => p.row === 1 && p.error === 'currency_mismatch' && p.field === 'discount'), JSON.stringify(f.problems));
  for (const [discount, field] of [[{ amountMinor: 6000 }, 'rows[0].discount'], [{ percentBp: 1000, amountMinor: 1 }, 'rows[0].discount'], [{ percentBp: 20000 }, 'rows[0].discount.percentBp']]) {
    const said = refused(w, () => w.run('line_set_save', { name: 'x', rows: [{ itemId, unitPriceMinor: 5000, discount }], idempotencyKey: w.key('bad') }));
    assert.equal(said.field, field, JSON.stringify(said));
    assert.equal(said.position, undefined, 'the row is said once, in the field');
  }
});

test('an order gives its discount for the ordered quantity, and an order line gets the saved one', () => {
  const w = book();
  const itemId = article(w);
  const order = (lines) => w.must('sales_order_create', { contactId: w.contactId, lines, idempotencyKey: w.key('o') }).salesOrder.id;
  const from = order([
    { itemId, quantityMilli: 5000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { amountMinor: 450, grows: false } },
    { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81', discount: { percentBp: 250 } },
  ]);
  const set = save(w, { from: { salesOrderId: from } });
  assert.deepEqual(set.rows.map((r) => r.discount), [{ amountMinor: 450, grows: false }, { percentBp: 250 }]);
  const to = order([]);
  const answer = w.must('sales_order_add_line_set', { salesOrderId: to, lineSetId: set.id, prices: 'as_saved', idempotencyKey: w.key('a') });
  assert.deepEqual(answer.left, []);
  const d = (id) => lineRows(w, id).map((l) => [l.discount_kind, l.discount_value, l.discount_qty]);
  assert.deepEqual(d(to), [['amount', 450, 5000], ['percent', 250, null]]);
  assert.deepEqual(d(to), d(from));
  const invoice = draft(w);
  assert.ok(add(w, invoice, set.id, { prices: 'as_saved' }).ok);
  assert.deepEqual(lineOf(w, invoice).map((l) => l.line_total_minor), [4550, 8775]);
});

test('the cost centre of a line is kept, an archived one is named, an order names it as left, and archiving moves it', () => {
  const w = book();
  const [a, b, head] = [centre(w, 'A'), centre(w, 'B'), centre(w, 'K')];
  const from = draft(w, 'invoice', [{ description: 'Montage', unitPriceMinor: 5000, taxCode: 'UST81', costCenterId: a }, { description: 'Fahrt', unitPriceMinor: 900, taxCode: 'UST81' }], { costCenterId: head });
  const set = save(w, { from: { documentId: from } });
  assert.deepEqual(set.rows.map((r) => r.costCenterId), [a, undefined], 'the one of the document stays with the document');
  const to = draft(w);
  assert.ok(add(w, to, set.id).ok);
  assert.deepEqual(lineOf(w, to).map((l) => l.cost_center_id), [a, null]);
  const orderId = w.must('sales_order_create', { contactId: w.contactId, lines: [], idempotencyKey: 'o' }).salesOrder.id;
  assert.deepEqual(w.must('sales_order_add_line_set', { salesOrderId: orderId, lineSetId: set.id, idempotencyKey: 'oa' }).left, [{ what: 'cost_center', row: 1, costCenterId: a }]);

  const still = save(w, { from: { documentId: from } });
  w.must('archive_cost_center', { costCenterId: a, replaceWithCostCenterId: b, idempotencyKey: 'arch' });
  assert.deepEqual(w.must('line_set_get', { lineSetId: still.id }).lineSet.rows.map((r) => r.costCenterId), [b, undefined]);
  w.must('archive_cost_center', { costCenterId: b, idempotencyKey: 'arch2' });
  const late = draft(w);
  const r = refused(w, () => add(w, late, set.id));
  assert.deepEqual(r.problems.map((p) => [p.row, p.error, p.costCenterId]), [[1, 'invalid_reference', b]]);
  // The set can still be edited around it; a line of a new set takes no archived cost centre.
  const rows = w.must('line_set_get', { lineSetId: set.id }).lineSet.rows;
  w.must('line_set_save', { lineSetId: set.id, rows, idempotencyKey: w.key('same') });
  assert.equal(refused(w, () => w.run('line_set_save', { name: 'neu', rows, idempotencyKey: w.key('new') })).field, 'rows[0].costCenterId');
});

test('another workspace neither gives a cost centre to a set nor sees its own moved', () => {
  const w = book();
  const other = book();
  const foreign = centre(other, 'F');
  assert.equal(refused(w, () => w.run('line_set_save', { name: 'x', rows: [{ description: 'Montage', unitPriceMinor: 1, costCenterId: foreign }], idempotencyKey: 'f' })).error, 'invalid_reference');
});
