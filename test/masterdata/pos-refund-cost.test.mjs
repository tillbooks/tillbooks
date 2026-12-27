// @ts-nocheck
/**
 * D00 US-D00.57 (rows use-pos-refund, use-delete-census; repairs defects D4, D1): a till refund puts back only what
 * the sale took out, at the sale's own cost, and `delete_item` counts every place that needs the item from one list
 * derived from the schema.
 *
 * The three R6 assertions: a replayed refund writes one movement, another workspace is refused and unchanged, and
 * the journal moves only by the refund's own entry. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { posWorld } from '../cash/pos-support.mjs';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { itemBookValueMinor } from '../../dist/core/inventory/valuationPolicy.js';
import { makeContext } from '../../dist/core/context.js';
import { ensureDefaultLocation } from '../../dist/core/inventory/defaults.js';
import { ITEM_REFERENCES, ITEM_ID_COLUMNS_NOT_ITEMS } from '../../dist/core/sales/item.js';

/** A till with a stocked item: 10 in at 8.00, 5 sold at the counter. */
function soldFive() {
  const t = posWorld('Eisenwaren Lenzburg GmbH');
  const item = t.c('create_item', { name: 'Schraubzwinge', defaultUnitPriceMinor: 2000, defaultTaxCode: 'UST81', costPriceMinor: 800, idempotencyKey: 'it-sz' });
  assert.equal(item.ok, true, JSON.stringify(item));
  const itemId = item.item?.id ?? item.itemId;
  t.deps.store.db.prepare('UPDATE item SET track_stock = 1, cost_price_minor = 800 WHERE id = ?').run(itemId);
  t.set('pos.move_stock', 'on');
  const ctx = makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
  // stock_move names its location (invalid_input otherwise); the till moves stock at the default one.
  const locationId = ensureDefaultLocation(ctx).locationId;
  const stocked = t.c('stock_move', { itemId, locationId, qty: 10, reason: 'receipt', unitCostMinor: 800, idempotencyKey: 'st-in' });
  assert.equal(stocked.ok, true, JSON.stringify(stocked));
  const sale = t.c('pos_sale_post', { lines: [{ itemId, quantity: 5 }], tenders: [{ tender: 'card', amountMinor: 10810 }], idempotencyKey: 'ps-5' });
  assert.equal(sale.ok, true, JSON.stringify(sale));
  return { t, itemId, sale: sale.sale, ctx };
}

const movements = (t, itemId) => t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?').get(t.workspaceId, itemId).n;
const journal = (t) => ({
  entries: t.count('journal_entry'),
  lines: t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(t.workspaceId).n,
});

test('a refund after a cost change restores the sale unit cost: +40.00, not +50.00', () => {
  const { t, itemId, sale, ctx } = soldFive();
  assert.equal(itemBookValueMinor(ctx, itemId), 4000, '5 left at 8.00');
  t.deps.store.db.prepare('UPDATE item SET cost_price_minor = 1000 WHERE id = ?').run(itemId);
  const j = journal(t);
  const r = t.c('pos_refund_post', { saleId: sale.saleId, reason: 'Kunde bringt Ware zurück', idempotencyKey: 'rf-1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(itemBookValueMinor(ctx, itemId), 8000, 'the 5 come back at the 8.00 they left at');
  const ret = t.deps.store.db.prepare("SELECT ref_movement_id, qty FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND reason = 'return'").all(t.workspaceId, itemId);
  assert.equal(ret.length, 1);
  assert.notEqual(ret[0].ref_movement_id, null, 'the return names the sale movement it cancels');
  const j2 = journal(t);
  assert.equal(j2.entries, j.entries + 1, 'exactly the refund entry');
});

test('a replayed refund writes one movement; a second refund beyond the sold quantity is refused', () => {
  const { t, itemId, sale } = soldFive();
  const input = { saleId: sale.saleId, lines: [{ saleLineId: sale.lines[0].lineId, quantity: 3 }], reason: 'Kunde bringt Ware zurück', idempotencyKey: 'rf-p' };
  const a = t.c('pos_refund_post', input);
  assert.equal(a.ok, true, JSON.stringify(a));
  const n = movements(t, itemId);
  const j = journal(t);
  assert.deepEqual(t.c('pos_refund_post', input), a);
  assert.equal(movements(t, itemId), n, 'replay writes nothing');
  assert.deepEqual(journal(t), j);
  const over = t.c('pos_refund_post', { saleId: sale.saleId, lines: [{ saleLineId: sale.lines[0].lineId, quantity: 3 }], reason: 'Kunde bringt Ware zurück', idempotencyKey: 'rf-q' });
  assert.equal(over.error, 'refund_exceeds_sale');
  assert.equal(movements(t, itemId), n);
});

test('a service sold then and stocked now returns nothing on refund', () => {
  const t = posWorld('Velowerkstatt Brugg GmbH');
  const item = t.c('create_item', { name: 'Veloservice', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: 'it-svc' });
  const itemId = item.item?.id ?? item.itemId;
  t.set('pos.move_stock', 'on');
  const sale = t.c('pos_sale_post', { lines: [{ itemId }], tenders: [{ tender: 'card', amountMinor: 5405 }], idempotencyKey: 'ps-svc' });
  assert.equal(sale.ok, true, JSON.stringify(sale));
  t.deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(itemId);
  const ctx = makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
  const stocked = t.c('stock_move', { itemId, locationId: ensureDefaultLocation(ctx).locationId, qty: 2, reason: 'receipt', unitCostMinor: 100, idempotencyKey: 'st-svc' });
  assert.equal(stocked.ok, true, JSON.stringify(stocked));
  const before = movements(t, itemId);
  const r = t.c('pos_refund_post', { saleId: sale.sale.saleId, reason: 'Kunde bringt Ware zurück', idempotencyKey: 'rf-svc' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(movements(t, itemId), before, 'nothing went out, nothing comes back');
});

test('another workspace cannot refund the sale and stays unchanged', () => {
  const { t, sale } = soldFive();
  const other = posWorld('Holzbau Wohlen GmbH');
  const before = { ...journal(other), moves: other.count('stock_movement') };
  const r = other.c('pos_refund_post', { saleId: sale.saleId, reason: 'Kunde bringt Ware zurück', idempotencyKey: 'rf-x' });
  assert.equal(r.error, 'not_found');
  assert.deepEqual({ ...journal(other), moves: other.count('stock_movement') }, before);
  void t;
});

test('delete_item refuses a referenced item with the full table list; an unreferenced item deletes', () => {
  const t = posWorld('Papeterie Zofingen GmbH');
  const item = t.c('create_item', { name: 'Notizblock', defaultUnitPriceMinor: 500, defaultTaxCode: 'UST81', idempotencyKey: 'it-nb' });
  const itemId = item.item?.id ?? item.itemId;
  // Sold at the counter only (no document line, no stock): today this deleted the item and left the sale dangling.
  assert.equal(t.c('pos_sale_post', { lines: [{ itemId }], tenders: [{ tender: 'card', amountMinor: 541 }], idempotencyKey: 'ps-nb' }).ok, true);
  const contactId = `ct_${t.workspaceId}`;
  t.deps.store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES (?, ?, 'customer', 'Schule Rothrist', 'CHF', 30, ?)")
    .run(contactId, t.workspaceId, '2026-01-01T00:00:00.000Z');
  assert.equal(t.c('deals_create', { contactId, title: 'Blöcke', lines: [{ itemId, quantityMilli: 100000 }], idempotencyKey: 'dc-nb' }).ok, true);
  const r = t.c('delete_item', { itemId, idempotencyKey: 'del-nb' });
  assert.equal(r.error, 'item_referenced');
  assert.deepEqual([...r.refs].sort(), ['deal_line', 'pos_sale_line']);
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM item WHERE id = ?').get(itemId).n, 1);
  // §H-TENANT: another workspace naming the item is refused and deletes nothing.
  const other = posWorld('Buchbinderei Aarburg GmbH');
  assert.equal(other.c('delete_item', { itemId, idempotencyKey: 'del-x' }).error, 'not_found');
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM item WHERE id = ?').get(itemId).n, 1);
  const free = t.c('create_item', { name: 'Radiergummi', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it-rg' });
  const freeId = free.item?.id ?? free.itemId;
  assert.equal(t.c('delete_item', { itemId: freeId, idempotencyKey: 'del-rg' }).ok, true);
});

test('guard: every item column of the schema is in the delete census or named as another kind of id', () => {
  const db = new SqliteStore({}).db;
  const known = new Set([...ITEM_REFERENCES, ...ITEM_ID_COLUMNS_NOT_ITEMS].map((r) => `${r.table}.${r.column}`));
  const missing = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const fks = db.prepare(`PRAGMA foreign_key_list("${name}")`).all();
    for (const f of fks) if (f.table === 'item' && !known.has(`${name}.${f.from}`)) missing.push(`${name}.${f.from}`);
    for (const c of db.prepare(`PRAGMA table_info("${name}")`).all()) {
      if (/(^|_)item_id$/.test(c.name) && !known.has(`${name}.${c.name}`) && !missing.includes(`${name}.${c.name}`)) missing.push(`${name}.${c.name}`);
    }
  }
  assert.deepEqual(missing, [], 'a new item column joins ITEM_REFERENCES (or ITEM_ID_COLUMNS_NOT_ITEMS with what it names)');
});
