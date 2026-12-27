// @ts-nocheck
/**
 * D315 (A10 US-A10.26 to US-A10.30): a draft stored entry by entry. Synthetic data only.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - a refused act writes nothing: no line, no part, no revision, no total;
 *  - a replayed key changes nothing and answers the first result;
 *  - a calculated price follows its quantity, a typed and a source price never do; undo brings back price and origin;
 *  - an issued document takes no edit, no undo and no restore; its stored states are emptied;
 *  - another workspace's document, line and revision are unknown.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';

const rowId = (r) => r.line ?? r.part;
const count = (w, table, documentId) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND document_id = ?`).get(w.workspaceId, documentId).n;
const dump = (w, documentId) => ({
  doc: w.store.db.prepare('SELECT * FROM document WHERE id = ?').get(documentId),
  lines: w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId),
  parts: w.store.db.prepare('SELECT * FROM document_part WHERE document_id = ? ORDER BY id').all(documentId),
  revisions: w.store.db.prepare('SELECT * FROM document_revision WHERE document_id = ? ORDER BY seq').all(documentId),
});

/** A draft, and `edit` / `undo` on it. */
function draft(type = 'invoice', lines = [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12000, taxCode: 'UST81' }, { description: 'Fahrt', unitPriceMinor: 5000, taxCode: 'UST81' }], w = book()) {
  const r = type === 'quote'
    ? w.must('quotes_create', { contactId: w.contactId, lines, idempotencyKey: w.key('q') })
    : w.must('create_document', { type, contactId: w.contactId, lines, idempotencyKey: w.key('d') });
  const documentId = r.document.id;
  return {
    w,
    documentId,
    ids: r.lines.map((l) => l.id),
    read: () => w.must('get_document', { documentId }),
    edit: (...ops) => w.must('document_edit', { documentId, ops, idempotencyKey: w.key('e') }),
    refused: (...ops) => {
      const before = dump(w, documentId);
      const r2 = w.run('document_edit', { documentId, ops, idempotencyKey: w.key('e') });
      assert.equal(r2.ok, false, JSON.stringify(r2));
      assert.deepEqual(dump(w, documentId), before, 'a refusal writes nothing');
      return r2;
    },
    undo: (revisionId) => w.must('document_undo', { documentId, revisionId, idempotencyKey: w.key('u') }),
    history: () => w.must('document_history', { documentId }),
  };
}

/** An item at 10.00, 8.00 from 100 pieces, on the customer's own list. */
function tiered(w) {
  const item = w.must('create_item', { name: 'Schraube M8', defaultUnitPriceMinor: 1200, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: w.key('i') });
  const itemId = item.item.id;
  const list = w.must('price_lists_upsert', { name: 'Mengenpreise', contactId: w.contactId, idempotencyKey: w.key('pl') });
  const priceListId = list.priceList.id;
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 1000, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 800, minQtyMilli: 100000, validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  return itemId;
}

test('one act changes one thing, is stored at once, and answers the whole draft', () => {
  const d = draft();
  const [a, b] = d.ids;
  const r = d.edit({ op: 'line_set', lineId: b, fields: { description: 'Fahrt\n\nHin und zurück', unitPriceMinor: 6000 } });
  assert.equal(r.lines[1].id, b);
  assert.equal(r.lines[1].description, 'Fahrt\n\nHin und zurück');
  assert.equal(r.lines[0].id, a);
  assert.equal(r.document.subtotalMinor, 30000);
  assert.ok(r.revisionId);
  assert.deepEqual(r.rows, [{ line: a }, { line: b }]);
  // Nothing changed: no revision.
  assert.equal(d.edit({ op: 'line_set', lineId: b, fields: { unitPriceMinor: 6000 } }).revisionId, null);
  assert.equal(count(d.w, 'document_revision', d.documentId), 2);
});

test('several acts are one change; a ref names what an earlier act added', () => {
  const d = draft();
  const [a, b] = d.ids;
  const r = d.edit(
    { op: 'line_add', line: { description: 'Material', unitPriceMinor: 2500, taxCode: 'UST81' }, after: a, ref: 'neu' },
    { op: 'part_add', part: { kind: 'text', body: 'gemäss Muster', bound: true }, after: 'neu', ref: 'text' },
    { op: 'part_add', part: { kind: 'group', label: 'Reise' }, after: 'text' },
    { op: 'part_add', part: { kind: 'subtotal' } },
    { op: 'set', fields: { title: 'Umbau Küche', reference: 'PO 4711', intro: 'Danke für den Auftrag.' } },
  );
  assert.deepEqual(r.rows.map((x) => Object.keys(x)[0]), ['line', 'line', 'part', 'part', 'line', 'part']);
  assert.equal(r.rows[1].line, r.refs.neu);
  assert.equal(r.rows[2].part, r.refs.text);
  assert.equal(r.document.title, 'Umbau Küche');
  assert.equal(r.document.reference, 'PO 4711');
  assert.equal(r.document.intro, 'Danke für den Auftrag.');
  assert.equal(count(d.w, 'document_revision', d.documentId), 2);
  // The bound text moves with its line; without it the line cannot be told apart.
  const moved = d.edit({ op: 'line_move', lineId: r.refs.neu, after: null });
  assert.deepEqual(moved.rows.slice(0, 3).map(rowId), [r.refs.neu, r.refs.text, a]);
  assert.equal(moved.lines[0].id, r.refs.neu);
  // A block moves as one.
  const heading = r.rows[3].part;
  const block = d.edit({ op: 'block_move', partId: heading, after: null });
  assert.deepEqual(block.rows.map(rowId).slice(0, 2), [heading, b]);
  // Removing the line takes its text along, and the other parts stay.
  const gone = d.edit({ op: 'line_remove', lineId: r.refs.neu });
  assert.equal(gone.parts.some((p) => p.id === r.refs.text), false);
  assert.equal(gone.parts.length, 2);
});

test('a refused act writes nothing and names its place in the call', () => {
  const d = draft();
  const [a] = d.ids;
  const ok1 = { op: 'line_set', lineId: a, fields: { quantityMilli: 5000 } };
  assert.equal(d.refused(ok1, { op: 'line_remove', lineId: 'docline_fremd' }).op, 1);
  assert.equal(d.refused(ok1, { op: 'line_move', lineId: a, after: 'dpart_fremd' }).error, 'row_not_found');
  assert.equal(d.refused({ op: 'line_set', lineId: a, fields: { filledPriceMinor: 1 } }).error, 'invalid_input');
  assert.equal(d.refused({ op: 'part_add', part: { kind: 'group', sourceKind: 'order' } }).error, 'invalid_input');
  assert.equal(d.refused({ op: 'part_add', part: { kind: 'subtotal' }, place: 'head' }).error, 'invalid_input');
  assert.equal(d.refused({ op: 'part_add', part: { kind: 'text', bound: true, body: 'x' }, after: null }).error, 'invalid_input');
  assert.equal(d.refused({ op: 'set', fields: { status: 'issued' } }).error, 'invalid_input');
  assert.equal(d.refused({ op: 'set', fields: { dueDate: '31.12.2026' } }).error, 'invalid_date');
  assert.equal(d.refused({ op: 'set', fields: { validUntil: '2026-12-31' } }).error, 'invalid_input');
  assert.equal(d.refused(ok1, { op: 'line_set', lineId: a, fields: { itemId: 'item_fremd', unitPriceMinor: 1 } }).ok, false, 'the one writer refuses, after an act that was possible');
});

test('the same key again answers the first result and changes nothing', () => {
  const d = draft();
  const call = { documentId: d.documentId, ops: [{ op: 'line_add', line: { description: 'Extra', unitPriceMinor: 100, taxCode: 'UST81' } }], idempotencyKey: 'gleich' };
  const first = d.w.must('document_edit', call);
  const after = dump(d.w, d.documentId);
  assert.deepEqual(d.w.must('document_edit', call), first);
  assert.deepEqual(dump(d.w, d.documentId), after);
  // The key belongs to this document: on another one it is refused, never answered with this document's result.
  const other = draft('invoice', undefined, d.w);
  assert.equal(d.w.run('document_edit', { ...call, documentId: other.documentId }).error, 'idempotency_key_conflict');
});

test('a preview says what would change and stores nothing', () => {
  const d = draft();
  const before = dump(d.w, d.documentId);
  const r = d.w.must('document_edit', { documentId: d.documentId, preview: true, ops: [{ op: 'line_set', lineId: d.ids[0], fields: { quantityMilli: 3000 } }, { op: 'line_remove', lineId: d.ids[1] }] });
  assert.equal(r.preview, true);
  assert.deepEqual(r.changes.map((c) => c.what).sort(), ['line_changed', 'line_removed']);
  assert.equal(r.document.subtotalMinor, 36000);
  assert.deepEqual(dump(d.w, d.documentId), before);
});

for (const type of ['quote', 'order', 'invoice']) {
  test(`${type}: a calculated price follows its quantity, through document_edit and through a whole rewrite`, () => {
    const w = book();
    const itemId = tiered(w);
    const d = draft(type, [{ description: 'Montage', unitPriceMinor: 12000, taxCode: 'UST81' }], w);
    const added = d.edit({ op: 'line_add', line: { itemId, fillFromItem: true }, ref: 'x' });
    const id = added.refs.x;
    const line = (r) => r.lines.find((l) => l.id === id);
    assert.equal(line(added).unitPriceMinor, 1000);
    assert.equal(line(added).priceOrigin, 'calculated');
    const many = d.edit({ op: 'line_set', lineId: id, fields: { quantityMilli: 100000 } });
    assert.equal(line(many).unitPriceMinor, 800);
    assert.equal(line(many).lineTotalMinor, 80000);
    assert.deepEqual(many.repriced, [{ lineId: id, position: 2, beforeMinor: 1000, afterMinor: 800 }]);
    const one = d.edit({ op: 'line_set', lineId: id, fields: { quantityMilli: 1000 } });
    assert.equal(line(one).unitPriceMinor, 1000);
    // Undo brings back the price and where it came from.
    const back = d.undo(one.revisionId);
    assert.deepEqual([line(back).quantityMilli, line(back).unitPriceMinor, line(back).priceOrigin], [100000, 800, 'calculated']);

    // The caller who rewrites all lines and sends the old price back with the id.
    const verb = (lines) => type === 'quote'
      ? w.must('quotes_update', { quoteId: d.documentId, patch: { lines }, idempotencyKey: w.key('qu') })
      : w.must('update_document', { documentId: d.documentId, patch: { lines }, idempotencyKey: w.key('up') });
    const send = (change) => {
      const now = d.read().lines.map((l) => ({ id: l.id, itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, filledFromItemAt: l.filledFromItemAt }));
      return verb(now.map((l) => (l.id === id ? { ...l, ...change } : l)));
    };
    const down = send({ quantityMilli: 1000 });
    assert.equal(line(down).unitPriceMinor, 1000, 'the old 8.00 sent back is no statement');
    assert.equal(down.repriced[0].afterMinor, 1000);
    // His number is his when it differs, and then stays.
    send({ quantityMilli: 1000, unitPriceMinor: 950 });
    assert.equal(line(d.read()).priceOrigin, 'typed');
    assert.equal(line(send({ quantityMilli: 200000 })).unitPriceMinor, 950);
    assert.equal(line(d.edit({ op: 'line_set', lineId: id, fields: { quantityMilli: 100000 } })).unitPriceMinor, 950);
    const asked = d.edit({ op: 'line_set', lineId: id, fields: { price: 'calculated' } });
    assert.deepEqual([line(asked).unitPriceMinor, line(asked).priceOrigin], [800, 'calculated']);
  });
}

test('a stated price is typed, also when it equals the calculated one', () => {
  const w = book();
  const itemId = tiered(w);
  const d = draft('invoice', undefined, w);
  const { refs } = d.edit({ op: 'line_add', line: { itemId, fillFromItem: true }, ref: 'x' });
  const line = (r) => r.lines.find((l) => l.id === refs.x);
  assert.equal(line(d.edit({ op: 'line_set', lineId: refs.x, fields: { unitPriceMinor: 1000 } })).priceOrigin, 'typed');
  assert.equal(line(d.edit({ op: 'line_set', lineId: refs.x, fields: { quantityMilli: 100000 } })).unitPriceMinor, 1000);
});

test('documents.reprice_lines = keep: the price of the pick stays', () => {
  const w = book();
  const itemId = tiered(w);
  w.must('settings_set', { key: 'documents.reprice_lines', value: 'keep', idempotencyKey: w.key('s') });
  const d = draft('invoice', undefined, w);
  const { refs } = d.edit({ op: 'line_add', line: { itemId, fillFromItem: true }, ref: 'x' });
  const r = d.edit({ op: 'line_set', lineId: refs.x, fields: { quantityMilli: 100000 } });
  assert.equal(r.lines.find((l) => l.id === refs.x).unitPriceMinor, 1000);
  assert.deepEqual(r.repriced, []);
  assert.equal(d.edit({ op: 'line_set', lineId: refs.x, fields: { price: 'calculated' } }).lines.find((l) => l.id === refs.x).unitPriceMinor, 800, 'asked for, it is asked');
});

test('another customer and another date move the calculated price; a source price stays', () => {
  const w = book();
  const itemId = tiered(w);
  const other = w.must('create_contact', { partyRole: 'customer', name: 'Schreinerei Beispiel', idempotencyKey: w.key('c') }).contact.id;
  const d = draft('invoice', undefined, w);
  const { refs } = d.edit({ op: 'line_add', line: { itemId, fillFromItem: true }, ref: 'x' });
  const line = (r) => r.lines.find((l) => l.id === refs.x);
  const r = d.edit({ op: 'set', fields: { contactId: other } });
  assert.equal(line(r).unitPriceMinor, 1200, 'the base price: the list is the first customer\'s');
  assert.equal(r.repriced.length, 1);
  assert.equal(line(d.undo(r.revisionId)).unitPriceMinor, 1000);
  // A line that came from an order.
  const orderId = confirmedOrder(w, [{ itemId, quantityMilli: 100000, unitPriceMinor: 700, taxCode: 'UST81' }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  const pulled = w.must('get_document', { documentId: inv.invoiceId });
  assert.equal(pulled.lines[0].priceOrigin, 'source');
  assert.equal(pulled.lines[0].source.id, orderId);
  assert.equal(pulled.lines[0].source.openMilli, 100000);
  const less = w.must('document_edit', { documentId: inv.invoiceId, ops: [{ op: 'line_set', lineId: pulled.lines[0].id, fields: { quantityMilli: 1000 } }], idempotencyKey: w.key('e') });
  assert.equal(less.lines[0].unitPriceMinor, 700);
});

test('an article that can no longer be priced keeps its price when only the quantity changes, and says so', () => {
  const w = book();
  const itemId = tiered(w);
  const d = draft('invoice', undefined, w);
  const { refs } = d.edit({ op: 'line_add', line: { itemId, fillFromItem: true }, ref: 'x' });
  w.must('archive_item', { itemId, idempotencyKey: w.key('ar') });
  const r = d.edit({ op: 'line_set', lineId: refs.x, fields: { quantityMilli: 100000 } });
  assert.equal(r.lines.find((l) => l.id === refs.x).unitPriceMinor, 1000);
  assert.deepEqual(r.priceKept, [{ lineId: refs.x, position: 3, priceMinor: 1000, reason: 'item_archived' }]);
  assert.equal(d.refused({ op: 'line_set', lineId: refs.x, fields: { price: 'calculated' } }).error, 'item_archived');
});

test('a line without a price yet is stored, holds the issue, and is settled by a price', () => {
  const d = draft();
  const r = d.edit({ op: 'line_add', line: { description: 'Nach Aufwand', taxCode: 'UST81' }, ref: 'x' });
  const open = r.lines[2];
  assert.deepEqual([open.priceOpen, open.unitPriceMinor, open.priceOrigin], [true, 0, null]);
  const refusal = d.w.run('issue_invoice', { invoiceId: d.documentId, documentId: d.documentId, idempotencyKey: d.w.key('is') });
  assert.equal(refusal.error, 'line_without_price');
  assert.deepEqual(refusal.positions, [3]);
  assert.equal(d.read().document.status, 'draft');
  assert.equal(d.w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, 0);
  const priced = d.edit({ op: 'line_set', lineId: r.refs.x, fields: { unitPriceMinor: 0 } });
  assert.deepEqual([priced.lines[2].priceOpen, priced.lines[2].priceOrigin], [false, 'typed'], '0.00 is a price when it is stated');
});

test('undo is a stack: the newest step first, redo, and a newer change is never overwritten', () => {
  const d = draft();
  const [a, b] = d.ids;
  const start = d.read().lines;
  const one = d.edit({ op: 'line_set', lineId: a, fields: { quantityMilli: 3000 } });
  const two = d.edit({ op: 'line_remove', lineId: b });
  const refusal = d.w.run('document_undo', { documentId: d.documentId, revisionId: one.revisionId, idempotencyKey: d.w.key('u') });
  assert.equal(refusal.error, 'newer_changes');
  assert.equal(refusal.newestId, two.revisionId);
  assert.equal(d.history().undoable, two.revisionId);
  const u2 = d.undo(two.revisionId);
  assert.equal(u2.lines[1].id, b, 'a removed line comes back under its id');
  assert.equal(d.history().undoable, one.revisionId);
  assert.equal(d.history().redoable, u2.revisionId);
  const u1 = d.undo(one.revisionId);
  assert.deepEqual(u1.lines, start);
  // Redo both, in order.
  const r1 = d.undo(d.history().redoable);
  assert.equal(r1.lines[0].quantityMilli, 3000);
  const r2 = d.undo(d.history().redoable);
  assert.equal(r2.lines.length, 1);
  assert.equal(d.history().redoable, null);
  assert.equal(d.history().undoable, two.revisionId);
  // A new change ends what could be redone.
  d.undo(two.revisionId);
  d.edit({ op: 'set', fields: { notes: 'Neu' } });
  assert.equal(d.history().redoable, null);
  // Nothing was deleted: create, 2 changes, 2 undos, 2 redos, 1 undo, 1 change.
  assert.equal(d.history().total, 9);
});

test('a change past the history is told and never undone by accident', () => {
  const d = draft();
  const one = d.edit({ op: 'set', fields: { notes: 'Erstens' } });
  d.w.store.db.prepare("UPDATE document SET notes = 'Von aussen' WHERE id = ?").run(d.documentId);
  assert.equal(d.w.run('document_undo', { documentId: d.documentId, revisionId: one.revisionId, idempotencyKey: d.w.key('u') }).error, 'newer_changes');
  assert.equal(d.history().undoable, null);
  d.edit({ op: 'set', fields: { title: 'Titel' } });
  assert.deepEqual(d.history().revisions.map((r) => r.act), ['edit', 'outside', 'edit', 'create']);
});

test('restore brings a whole state back, and is itself undone', () => {
  const d = draft();
  const [a, b] = d.ids;
  const text = d.edit({ op: 'part_add', part: { kind: 'text', body: 'Hinweis', bound: true }, after: a, ref: 't' });
  const kept = d.read();
  d.edit({ op: 'line_move', lineId: b, after: null });
  const last = d.edit({ op: 'line_remove', lineId: a }, { op: 'set', fields: { currency: 'EUR' } });
  const back = d.w.must('document_restore', { documentId: d.documentId, revisionId: text.revisionId, idempotencyKey: d.w.key('r') });
  assert.deepEqual(back.lines, kept.lines);
  assert.deepEqual(back.rows, kept.rows);
  assert.deepEqual(back.parts, kept.parts);
  assert.equal(back.document.currency, 'CHF');
  assert.equal(d.w.must('document_restore', { documentId: d.documentId, revisionId: text.revisionId, idempotencyKey: d.w.key('r') }).revisionId, null);
  const undone = d.undo(back.revisionId);
  assert.deepEqual(undone.lines, last.lines);
  // The first state of all is there too.
  const first = d.history().revisions.at(-1);
  assert.equal(first.act, 'create');
  assert.deepEqual(d.w.must('document_restore', { documentId: d.documentId, revisionId: first.revisionId, idempotencyKey: d.w.key('r') }).lines.map((l) => l.id), [a, b]);
});

test('typing in one field is one step; another field, another person or the setting off is its own', () => {
  const d = draft();
  const [a] = d.ids;
  const type = (description) => d.edit({ op: 'line_set', lineId: a, fields: { description } });
  type('M');
  type('Mon');
  const done = type('Montage Dach');
  assert.equal(count(d.w, 'document_revision', d.documentId), 2);
  assert.deepEqual(d.history().revisions[0].changes, [{ what: 'line_changed', lineId: a, position: 1, field: 'description', before: 'Montage', after: 'Montage Dach' }]);
  assert.equal(d.undo(done.revisionId).lines[0].description, 'Montage');
  d.edit({ op: 'set', fields: { notes: 'x' } });
  d.edit({ op: 'set', fields: { title: 'y' } });
  assert.equal(d.history().total, 5);
  d.w.must('settings_set', { key: 'documents.history_fold', value: 'off', idempotencyKey: d.w.key('s') });
  d.edit({ op: 'set', fields: { title: 'yz' } });
  assert.equal(d.history().total, 6);
});

test('a pulled line comes back with its order link, also after the link was freed', () => {
  const w = book();
  const orderId = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12000, taxCode: 'UST81' }, { description: 'Beratung', unitPriceMinor: 30000, taxCode: 'UST81' }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  const documentId = inv.invoiceId;
  const invoiced = () => w.store.db.prepare('SELECT invoiced_qty AS q FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(orderId).map((r) => r.q);
  const [a] = w.must('get_document', { documentId }).lines;
  const r = w.must('document_edit', { documentId, ops: [{ op: 'line_remove', lineId: a.id }], idempotencyKey: w.key('e') });
  assert.deepEqual(invoiced(), [0, 1000]);
  const back = w.run('document_undo', { documentId, revisionId: r.revisionId, idempotencyKey: w.key('u') });
  if (back.ok) assert.deepEqual(invoiced(), [2000, 1000]);
  else {
    // Until the order hook can bring a link back, the undo refuses instead of losing it.
    assert.equal(back.error, 'source_not_restorable');
    assert.deepEqual(invoiced(), [0, 1000]);
  }
});

test('an issued document takes no edit; its history stays readable and its states are gone', () => {
  const d = draft();
  const r = d.edit({ op: 'line_set', lineId: d.ids[0], fields: { quantityMilli: 3000 } });
  d.w.must('issue_invoice', { invoiceId: d.documentId, documentId: d.documentId, idempotencyKey: d.w.key('is') });
  const before = dump(d.w, d.documentId);
  for (const [verb, input] of [
    ['document_edit', { ops: [{ op: 'set', fields: { notes: 'spät' } }] }],
    ['document_edit', { ops: [{ op: 'set', fields: { notes: 'spät' } }], preview: true }],
    ['document_undo', { revisionId: r.revisionId }],
    ['document_restore', { revisionId: r.revisionId }],
  ]) {
    assert.equal(d.w.run(verb, { documentId: d.documentId, ...input, idempotencyKey: d.w.key('x') }).error, 'document_immutable', verb);
  }
  assert.deepEqual(dump(d.w, d.documentId), before);
  assert.ok(before.revisions.every((x) => x.state_json === '{}'));
  const h = d.history();
  assert.equal(h.undoable, null);
  assert.equal(h.revisions[0].changes[0].field, 'quantityMilli');
});

test('a deleted draft leaves no part and no revision; a copy starts its own history', () => {
  const d = draft();
  d.edit({ op: 'part_add', part: { kind: 'text', body: 'Zeile eins', bound: true }, after: d.ids[0] }, { op: 'set', fields: { title: 'Titel', intro: 'Hallo' } });
  const copy = d.w.must('duplicate_document', { documentId: d.documentId, idempotencyKey: d.w.key('du') });
  const copyId = copy.document.id;
  const read = d.w.must('get_document', { documentId: copyId });
  assert.deepEqual([read.document.title, read.document.intro, read.parts.length, read.parts[0].afterLineId], ['Titel', 'Hallo', 1, read.lines[0].id]);
  assert.equal(count(d.w, 'document_revision', copyId), 0);
  assert.deepEqual(d.w.must('document_history', { documentId: copyId }).revisions.map((x) => x.act), ['create']);
  d.w.must('transition_document', { documentId: d.documentId, to: 'cancelled', idempotencyKey: d.w.key('t') });
  const status = d.w.store.db.prepare('SELECT status FROM document WHERE id = ?').get(d.documentId)?.status;
  if (status === undefined) assert.deepEqual([count(d.w, 'document_part', d.documentId), count(d.w, 'document_revision', d.documentId)], [0, 0]);
  else assert.ok(d.w.store.db.prepare('SELECT state_json FROM document_revision WHERE document_id = ?').all(d.documentId).every((x) => x.state_json === '{}'));
});

test('H-TENANT: another workspace sees neither the draft, its lines nor its history', () => {
  const d = draft();
  const r = d.edit({ op: 'set', fields: { notes: 'meins' } });
  const other = book({ store: d.w.store, ids: d.w.ids, name: 'Andere Firma' });
  for (const [verb, input] of [
    ['document_edit', { ops: [{ op: 'set', fields: { notes: 'fremd' } }], idempotencyKey: 'x1' }],
    ['document_undo', { revisionId: r.revisionId, idempotencyKey: 'x2' }],
    ['document_restore', { revisionId: r.revisionId, idempotencyKey: 'x3' }],
    ['document_history', {}],
    ['line_units', { lineId: d.ids[0] }],
  ]) {
    assert.equal(other.run(verb, { documentId: d.documentId, ...input }).error, 'not_found', verb);
  }
  const own = other.must('create_document', { type: 'invoice', contactId: other.contactId, lines: [{ description: 'Eigenes', unitPriceMinor: 100, taxCode: 'UST81' }], idempotencyKey: 'x4' });
  assert.equal(other.run('document_undo', { documentId: own.document.id, revisionId: r.revisionId, idempotencyKey: 'x5' }).error, 'revision_not_found');
  assert.equal(other.run('document_edit', { documentId: own.document.id, ops: [{ op: 'line_remove', lineId: d.ids[0] }], idempotencyKey: 'x6' }).error, 'row_not_found');
});

test('line_units: every unit of the article with its price for this line, own or calculated, or why it has none', () => {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const itemId = tiered(w);
  w.must('item_unit_set', { itemId, unit: 'Schachtel', num: 100, den: 1, idempotencyKey: w.key('un') });
  w.must('item_unit_set', { itemId, unit: 'Drittel', num: 1, den: 3, idempotencyKey: w.key('un') });
  w.must('item_unit_set', { itemId, unit: 'Palette', num: 4000, den: 1, idempotencyKey: w.key('un') });
  const listId = w.store.db.prepare('SELECT id FROM price_list WHERE workspace_id = ?').get(w.workspaceId).id;
  w.must('price_lists_set_price', { priceListId: listId, itemId, priceMinor: 2500000, unit: 'Palette', validFrom: '2026-01-01', idempotencyKey: w.key('p') });
  const d = draft('invoice', undefined, w);
  const { refs } = d.edit({ op: 'line_add', line: { itemId, fillFromItem: true }, ref: 'x' });
  const r = w.must('line_units', { documentId: d.documentId, lineId: refs.x });
  const by = Object.fromEntries(r.units.map((u) => [u.unit, u]));
  assert.deepEqual(Object.keys(by).sort(), ['Drittel', 'Palette', 'Schachtel', 'piece']);
  assert.deepEqual([by.piece.priceMinor, by.piece.calculated, by.piece.current], [1000, false, true]);
  assert.deepEqual([by.Schachtel.priceMinor, by.Schachtel.calculated], [80000, true], 'one box is 100 pieces: the quantity price');
  assert.deepEqual([by.Palette.priceMinor, by.Palette.calculated], [2500000, false]);
  assert.deepEqual([by.Drittel.priceMinor, by.Drittel.reason], [null, 'unit_conversion_inexact']);
  // What it answers is what the line takes.
  const u = by.Schachtel;
  const taken = d.edit({ op: 'line_set', lineId: refs.x, fields: { unit: u.unit, unitNum: u.unitNum, unitDen: u.unitDen } });
  const line = taken.lines.find((l) => l.id === refs.x);
  assert.deepEqual([line.unit, line.unitPriceMinor, line.priceOrigin], ['Schachtel', 80000, 'calculated']);
  assert.equal(w.must('line_units', { documentId: d.documentId, lineId: refs.x }).units.find((x) => x.current).unit, 'Schachtel');
  // No price in this unit: the change is refused, a typed price takes it.
  assert.equal(d.refused({ op: 'line_set', lineId: refs.x, fields: { unit: 'Drittel', unitNum: 1, unitDen: 3 } }).error, 'unit_conversion_inexact');
  // A free line has no units.
  assert.deepEqual(w.must('line_units', { documentId: d.documentId, lineId: d.ids[0] }).units, []);
});

test('a description of any length and any number of lines is stored and answered as it was typed', () => {
  const d = draft();
  const long = Array.from({ length: 4000 }, (_, i) => `Zeile ${i + 1}: Ausführung gemäss Besprechung, «Grösse» 10 × 20`).join('\n');
  const r = d.edit({ op: 'line_set', lineId: d.ids[0], fields: { description: long } }, { op: 'line_add', line: { description: `\n  eingerückt\n\n${long}`, unitPriceMinor: 1, taxCode: 'UST81' } });
  assert.equal(r.lines[0].description, long);
  assert.equal(r.lines[2].description, `\n  eingerückt\n\n${long}`);
});
