// @ts-nocheck
/**
 * D00 US-D00.58 (row use-snap-guard): a change to an item's head (price, VAT code, revenue account, name, unit,
 * currency) leaves every issued artefact byte-equal: every issued `document_line`, every posted `journal_line`,
 * every stock movement, every stamped order line of a confirmed order and every filed PDF snapshot.
 *
 * The group path (US-D00.61) is not built yet; until it is, the head change goes through `update_item`, the one
 * write every later path (a group apply included) must also pass. When the group slice lands, it adds its apply to
 * `CHANGE_PATHS` below and this guard runs unchanged. The R6 assertions: the journal counts are equal before and
 * after, and a read naming another workspace is refused. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem } from '../sales/so-w0-support.mjs';

const ISSUED = {
  document_line: `SELECT l.* FROM document_line l JOIN document d ON d.id = l.document_id
                   WHERE l.workspace_id = ? AND d.status NOT IN ('draft') ORDER BY l.id`,
  journal_line: `SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.id`,
  journal_entry: 'SELECT * FROM journal_entry WHERE workspace_id = ? ORDER BY id',
  stock_movement: 'SELECT * FROM stock_movement WHERE workspace_id = ? ORDER BY id',
  so_line: `SELECT l.* FROM so_line l JOIN sales_order o ON o.id = l.sales_order_id
             WHERE l.workspace_id = ? AND o.status NOT IN ('draft') ORDER BY l.id`,
  stored_file: 'SELECT * FROM stored_file WHERE workspace_id = ? ORDER BY id',
};

const snapshot = (w) => Object.fromEntries(Object.entries(ISSUED).map(([t, sql]) => [t, JSON.stringify(w.store.db.prepare(sql).all(w.workspaceId))]));

/** A book with an issued invoice, a confirmed and filed order, and a stock movement, all of one item. */
function world() {
  const w = book();
  const { itemId, locationId } = stockItem(w, 5, 'Bürostuhl');
  w.store.db.prepare("UPDATE item SET unit = 'Stk', cost_price_minor = 2000 WHERE id = ?").run(itemId);
  const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, description: 'Bürostuhl', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: w.key('ci') });
  const invoiceId = inv.document?.id ?? inv.documentId;
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('ii') });
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: w.key('so') });
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('sk') });
  const filed = w.must('sales_order_render', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('sr') });
  assert.equal(filed.filed, true);
  const draft = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, description: 'Bürostuhl', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: w.key('cd') });
  return { w, itemId, locationId, invoiceId, orderId: o.salesOrder.id, draftId: draft.document?.id ?? draft.documentId };
}

const revenueAccount = (w) => w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3400'").get(w.workspaceId)?.id;

/** Each head change the group can make, through the path that exists today. */
const CHANGE_PATHS = {
  update_item: (w, itemId) => {
    const patch = { name: 'Bürostuhl Ergo', defaultUnitPriceMinor: 6500, defaultTaxCode: 'UST26', unit: 'Paar', currency: 'EUR' };
    const acc = revenueAccount(w);
    if (acc !== undefined) patch.revenueAccountId = acc;
    const r = w.run('update_item', { itemId, patch, idempotencyKey: w.key('ui') });
    // Some fields may be refused on a used item (items.used_change); what is applied must still leave the books alone.
    if (!r.ok) {
      for (const [k, v] of Object.entries(patch)) w.run('update_item', { itemId, patch: { [k]: v }, idempotencyKey: w.key('ui1') });
    }
    w.store.db.prepare('UPDATE item SET cost_price_minor = 9900 WHERE id = ?').run(itemId);
  },
};

for (const [path, change] of Object.entries(CHANGE_PATHS)) {
  test(`${path}: a head change leaves every issued artefact byte-equal`, () => {
    const { w, itemId } = world();
    const before = snapshot(w);
    change(w, itemId);
    const item = w.store.db.prepare('SELECT name, default_unit_price_minor FROM item WHERE id = ?').get(itemId);
    assert.equal(item.name, 'Bürostuhl Ergo', 'the head change really applied (else the guard proves nothing)');
    const after = snapshot(w);
    for (const table of Object.keys(ISSUED)) assert.equal(after[table], before[table], `${table} unchanged`);
  });
}

test('the margin and the reprint of the issued artefacts read the stamp after the change', () => {
  const { w, itemId, orderId } = world();
  const m1 = w.must('sales_order_get', { salesOrderId: orderId, includeMargin: true }).margin;
  CHANGE_PATHS.update_item(w, itemId);
  const m2 = w.must('sales_order_get', { salesOrderId: orderId, includeMargin: true }).margin;
  assert.deepEqual(m2, m1);
  const again = w.must('sales_order_render', { salesOrderId: orderId, idempotencyKey: w.key('sr2') });
  assert.equal(again.newVersion, false, 'the same content: no new filed version');
});

test('§H-TENANT: another workspace cannot read the issued order or the item', () => {
  const { w, itemId, orderId } = world();
  const other = book({ name: 'Möbel Zofingen AG', store: w.store, ids: w.ids });
  assert.equal(other.run('sales_order_get', { salesOrderId: orderId, includeMargin: true }).ok, false);
  assert.equal(other.run('update_item', { itemId, patch: { name: 'X' }, idempotencyKey: other.key('x') }).ok, false);
  assert.equal(w.store.db.prepare('SELECT name FROM item WHERE id = ?').get(itemId).name, 'Bürostuhl');
});
