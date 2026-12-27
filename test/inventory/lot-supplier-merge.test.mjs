// US-J01.16 with US-C00.8: the supplier a lot names follows a merge of contacts. Before the repair the lot kept the id of
// the contact that was merged away: the record named a party nobody finds any more, the list of the survivor's lots left
// it out, and a new lot could still name the merged-away contact. Invented data only (Atelier Feldmann GmbH,
// Gärtnerei Sonnhalde AG and its twin). The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook } from './lot-defects-support.mjs';
import { book, stockItem } from '../sales/so-w0-support.mjs';

function supplier(w, id, name) {
  w.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'supplier', ?, 'CHF', 30, '2026-07-16T00:00:00.000Z')")
    .run(id, w.workspaceId, name);
  return id;
}

/** A row with every column that must not be empty filled, for tables no lot verb writes (the goods receipt). */
function put(w, table, values) {
  const row = {};
  for (const c of w.store.db.prepare(`PRAGMA table_info(${table})`).all()) {
    if (c.name in values) row[c.name] = values[c.name];
    else if (c.notnull === 1 && c.dflt_value === null) row[c.name] = /INT/i.test(c.type) ? 0 : c.name === 'workspace_id' ? w.workspaceId : 'x';
  }
  const names = Object.keys(row);
  w.store.db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
}

test('a lot of a merged-away supplier stands under the survivor: on the record, in the list, and for a new lot', () => {
  const { w, ...s } = lotBook();
  const main = supplier(w, 'sup_main', 'Gärtnerei Sonnhalde AG');
  const twin = supplier(w, 'sup_twin', 'Gaertnerei Sonnhalde');
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'RS-2611', supplierContactId: twin, idempotencyKey: w.key('lot') }).lot;
  const plain = w.must('lot_create', { itemId: s.itemId, number: 'RS-2612', idempotencyKey: w.key('lot') }).lot;
  w.must('lot_update', { lotId: plain.id, patch: { supplierContactId: main }, idempotencyKey: w.key('up') });
  w.must('lot_update', { lotId: plain.id, patch: { supplierContactId: twin }, idempotencyKey: w.key('up') });
  // A posted goods receipt of the twin brought a third lot that names no supplier of its own. A posted receipt keeps the
  // id it was written with (US-C00.8), so the lot must be read through the merge.
  const brought = w.must('lot_create', { itemId: s.itemId, number: 'RS-2613', idempotencyKey: w.key('lot') }).lot;
  put(w, 'purchase_order', { id: 'po_1', number: 'BE-2026-01', supplier_contact_id: twin, status: 'received', created_at: '2026-05-04', updated_at: '2026-05-04' });
  put(w, 'po_line', { id: 'pol_1', po_id: 'po_1', item_id: s.itemId, qty: 40, line_no: 1 });
  put(w, 'goods_receipt_doc', { id: 'gr_1', number: 'WE-2026-01', status: 'posted', po_id: 'po_1', supplier_contact_id: twin, received_at: '2026-05-04', created_at: '2026-05-04', updated_at: '2026-05-04' });
  put(w, 'goods_receipt_doc_line', { id: 'grl_1', gr_id: 'gr_1', po_id: 'po_1', po_line_id: 'pol_1', item_id: s.itemId, line_no: 1, qty: 40, lot_id: brought.id });

  const merged = w.must('contacts_merge', { sourceId: twin, targetId: main, idempotencyKey: w.key('merge') });
  assert.equal(merged.merged.repointed['lot.supplier_contact_id'], 2, 'the merge says how many lots it moved');

  const read = w.must('lot_get', { lotId: lot.id });
  assert.equal(read.lot.supplierContactId, main);
  assert.deepEqual(read.supplier, { contactId: main, name: 'Gärtnerei Sonnhalde AG', from: 'lot' });
  assert.deepEqual(w.must('lot_get', { lotId: brought.id }).supplier, { contactId: main, name: 'Gärtnerei Sonnhalde AG', from: 'receipt' }, 'a supplier read from a posted receipt is the survivor too');
  assert.deepEqual(w.must('lot_list', { supplierContactId: main }).lots.map((l) => l.number), ['RS-2611', 'RS-2612', 'RS-2613']);
  assert.deepEqual(w.must('lot_list', { supplierContactId: twin }).lots.map((l) => l.number), ['RS-2611', 'RS-2612', 'RS-2613'], 'asking with the merged-away id answers the same party');
  assert.deepEqual(w.must('lot_list', { supplierContactId: main }).lots.map((l) => l.supplier.contactId), [main, main, main]);

  // A new lot, and a change of a lot, that names the merged-away contact: refused with the survivor, as a new document is.
  const fresh = w.run('lot_create', { itemId: s.itemId, number: 'RS-2614', supplierContactId: twin, idempotencyKey: w.key('bad') });
  assert.deepEqual([fresh.error, fresh.field, fresh.contactId, fresh.survivorId], ['contact_merged', 'supplierContactId', twin, main]);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ? AND number = 'RS-2614'").get(w.workspaceId).n, 0);
  w.must('lot_update', { lotId: lot.id, patch: { supplierContactId: null }, idempotencyKey: w.key('up') });
  const again = w.run('lot_update', { lotId: lot.id, patch: { supplierContactId: twin }, idempotencyKey: w.key('bad') });
  assert.deepEqual([again.error, again.field, again.contactId, again.survivorId], ['contact_merged', 'supplierContactId', twin, main]);
  assert.equal(w.must('lot_get', { lotId: lot.id }).lot.supplierContactId, null, 'nothing of the refused change is written');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ? AND supplier_contact_id = ?').get(w.workspaceId, twin).n, 0, 'no lot names the merged-away contact');
});

test('the trail of a lot keeps the ids that were written, and reads each as the party it is today', () => {
  const { w, ...s } = lotBook();
  const main = supplier(w, 'sup_main', 'Gärtnerei Sonnhalde AG');
  const twin = supplier(w, 'sup_twin', 'Gaertnerei Sonnhalde');
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'RS-2611', idempotencyKey: w.key('lot') }).lot;
  w.must('lot_update', { lotId: lot.id, patch: { supplierContactId: twin, shortName: 'Sommerernte' }, idempotencyKey: w.key('up') });
  const before = w.store.db.prepare('SELECT * FROM lot_field_change WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).fieldChanges.filter((c) => c.field === 'supplierContactId').map((c) => [c.from, c.to, c.fromName, c.toName]), [[null, twin, null, 'Gaertnerei Sonnhalde']]);
  w.must('contacts_merge', { sourceId: twin, targetId: main, idempotencyKey: w.key('merge') });
  assert.deepEqual(w.store.db.prepare('SELECT * FROM lot_field_change WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId), before, 'the merge writes and changes no row of the trail');
  const changes = w.must('lot_get', { lotId: lot.id }).fieldChanges;
  assert.deepEqual(changes.filter((c) => c.field === 'supplierContactId').map((c) => [c.from, c.to, c.fromName, c.toName]), [[null, twin, null, 'Gärtnerei Sonnhalde AG']], 'the id as written, the name of the survivor');
  assert.deepEqual(Object.keys(changes.find((c) => c.field === 'shortName')).sort(), ['changedAt', 'changedBy', 'field', 'from', 'to'], 'no other field gains a name');
});

test('a merge in this company moves no lot of another one (§H-TENANT)', () => {
  const { w, ...s } = lotBook();
  const main = supplier(w, 'sup_main', 'Gärtnerei Sonnhalde AG');
  const twin = supplier(w, 'sup_twin', 'Gaertnerei Sonnhalde');
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'RS-2611', supplierContactId: twin, idempotencyKey: w.key('lot') }).lot;
  // The neighbour's lot names THIS book's twin by its id, as no verb could write it.
  const other = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' });
  const theirs = stockItem(other, 0, 'Ringelblumenöl');
  other.must('item_set_tracking_mode', { itemId: theirs.itemId, mode: 'lot', idempotencyKey: other.key('mode') });
  const foreign = other.must('lot_create', { itemId: theirs.itemId, number: 'N-1', idempotencyKey: other.key('lot') }).lot;
  w.store.db.prepare('UPDATE lot SET supplier_contact_id = ? WHERE workspace_id = ? AND id = ?').run(twin, other.workspaceId, foreign.id);
  assert.equal(w.must('contacts_merge', { sourceId: twin, targetId: main, idempotencyKey: w.key('merge') }).merged.repointed['lot.supplier_contact_id'], 1);
  assert.equal(w.must('lot_get', { lotId: lot.id }).lot.supplierContactId, main);
  assert.equal(w.store.db.prepare('SELECT supplier_contact_id AS id FROM lot WHERE workspace_id = ? AND id = ?').get(other.workspaceId, foreign.id).id, twin, 'the row of the other company stays as it was');
  assert.deepEqual(w.must('lot_list', { supplierContactId: main }).lots.map((l) => l.id), [lot.id]);
});

test('the receipts of a lot name the supplier it is today: a merged-away one by its survivor, id and name (L1)', () => {
  const { w, ...s } = lotBook();
  const main = supplier(w, 'sup_main', 'Gärtnerei Sonnhalde AG');
  const twin = supplier(w, 'sup_twin', 'Gaertnerei Sonnhalde');
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'RS-2613', idempotencyKey: w.key('lot') }).lot;
  put(w, 'purchase_order', { id: 'po_1', number: 'BE-2026-01', supplier_contact_id: twin, status: 'received', created_at: '2026-05-04', updated_at: '2026-05-04' });
  put(w, 'po_line', { id: 'pol_1', po_id: 'po_1', item_id: s.itemId, qty: 40, line_no: 1 });
  put(w, 'goods_receipt_doc', { id: 'gr_1', number: 'WE-2026-01', status: 'posted', po_id: 'po_1', supplier_contact_id: twin, received_at: '2026-05-04', created_at: '2026-05-04', updated_at: '2026-05-04' });
  put(w, 'goods_receipt_doc_line', { id: 'grl_1', gr_id: 'gr_1', po_id: 'po_1', po_line_id: 'pol_1', item_id: s.itemId, line_no: 1, qty: 40, lot_id: lot.id });
  // A second receipt, of the supplier that stays: it reads the same before and after.
  put(w, 'goods_receipt_doc', { id: 'gr_2', number: 'WE-2026-02', status: 'posted', po_id: 'po_1', supplier_contact_id: main, received_at: '2026-05-06', created_at: '2026-05-06', updated_at: '2026-05-06' });
  put(w, 'goods_receipt_doc_line', { id: 'grl_2', gr_id: 'gr_2', po_id: 'po_1', po_line_id: 'pol_1', item_id: s.itemId, line_no: 1, qty: 5, lot_id: lot.id });
  const told = () => w.must('lot_get', { lotId: lot.id }).receipts.map((r) => [r.number, r.day, r.qty, r.purchaseOrderNumber, r.supplierContactId, r.supplierName]);

  assert.deepEqual(told(), [
    ['WE-2026-01', '2026-05-04', 40, 'BE-2026-01', twin, 'Gaertnerei Sonnhalde'],
    ['WE-2026-02', '2026-05-06', 5, 'BE-2026-01', main, 'Gärtnerei Sonnhalde AG'],
  ], 'before the merge: the supplier as written');
  w.must('contacts_merge', { sourceId: twin, targetId: main, idempotencyKey: w.key('merge') });
  assert.equal(w.store.db.prepare("SELECT supplier_contact_id AS id FROM goods_receipt_doc WHERE workspace_id = ? AND id = 'gr_1'").get(w.workspaceId).id, twin, 'the posted receipt keeps the id it was written with');
  assert.deepEqual(told(), [
    ['WE-2026-01', '2026-05-04', 40, 'BE-2026-01', main, 'Gärtnerei Sonnhalde AG'],
    ['WE-2026-02', '2026-05-06', 5, 'BE-2026-01', main, 'Gärtnerei Sonnhalde AG'],
  ], 'after it: the survivor, as the supplier of the record is read');
  assert.deepEqual(w.must('lot_get', { lotId: lot.id }).supplier, { contactId: main, name: 'Gärtnerei Sonnhalde AG', from: 'receipt' }, 'the record and its receipts name one party');
});
