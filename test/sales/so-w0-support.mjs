// D235 W0: a shared synthetic book for the order slice suites (Atelier Feldmann GmbH, invented amounts). A
// VAT-registered workspace (effektiv, seeded codes), an existing-book issue pin, one customer, and the verbs
// reached through the action registry so every call crosses the same boundary an agent uses.
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';
import { createItem } from '../../dist/core/sales/index.js';
import { upsertStockLocation, recordStockMove } from '../../dist/core/stock/index.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

export const AT = '2026-07-16T00:00:00.000Z';

export function book({ name = 'Atelier Feldmann GmbH', registered = true, at = AT, store: shared, ids: sharedIds } = {}) {
  const ids = sharedIds ?? sequenceIdGen();
  const clock = fixedClock(at);
  const store = shared ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  if (registered) {
    seedTaxCodes(ctx);
    store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  } else {
    store.db.prepare("UPDATE workspace SET vat_method = 'none', vat_registered = 0 WHERE id = ?").run(workspaceId);
  }
  const contactId = `ct_${workspaceId}`;
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES (?, ?, 'customer', 'Bäckerei Moser AG', 'CHF', 30, ?)`,
    )
    .run(contactId, workspaceId, at);
  let seq = 0;
  const key = (p) => `${p}-${++seq}`;
  // G24 K6b: a bare engine context is the host's, which no origin-gated verb admits; this book's calls are its user's own
  // seat, so the origin is left out and `originOf` reads the embedder's seat acting as `ctx.actor`.
  const run = (verb, input) => getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId, ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  return { store, ids, ctx, workspaceId, contactId, run, must, key };
}

/** A stock-tracked item with `units` on hand at one location. */
export function stockItem(w, units, name = 'Holzregal') {
  const item = createItem(w.ctx, { name, defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') });
  assert.ok(item.ok, JSON.stringify(item));
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.item.id);
  const loc = upsertStockLocation(w.ctx, { name: `Lager ${name}`, idempotencyKey: w.key('loc') });
  if (units > 0) {
    const mv = recordStockMove(w.ctx, {
      itemId: item.item.id,
      locationId: loc.location.id,
      qty: units,
      reason: 'receipt',
      unitCostMinor: 2000,
      movedAt: '2026-03-01',
      idempotencyKey: w.key('recv'),
    });
    assert.ok(mv.ok, JSON.stringify(mv));
  }
  return { itemId: item.item.id, locationId: loc.location.id };
}

/** A confirmed order of the given lines. */
export function confirmedOrder(w, lines) {
  const o = w.must('sales_order_create', { contactId: w.contactId, lines, idempotencyKey: w.key('soc') });
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('sok') });
  return o.salesOrder.id;
}

/** Create and issue a delivery note for `lines` ([{ soLineId, quantityMilli }]) or every open line. */
export function deliver(w, orderId, locationId, lines, extra = {}) {
  const note = w.must('delivery_note_create', {
    salesOrderId: orderId,
    locationId,
    ...(lines === undefined ? {} : { lines }),
    idempotencyKey: w.key('dnc'),
  });
  return w.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('dni'), ...extra });
}

export const orderOf = (w, id) => w.must('sales_order_get', { salesOrderId: id });
export const lineRows = (w, id) =>
  w.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, id);
export const invoiceLines = (w, documentId) =>
  w.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, documentId);

/** The rows of a table once more under another company, as no verb could write them: a read that forgets the company counts them twice. */
export function copyRowsToNeighbour(w, table) {
  const neighbour = book({ store: w.store, ids: w.ids, name: 'Nachbar GmbH' }).workspaceId;
  const columns = w.store.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  const copied = columns.map((c) => (c === 'id' ? `'${neighbour}_' || id` : c === 'workspace_id' ? `'${neighbour}'` : c)).join(', ');
  return w.store.db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) SELECT ${copied} FROM ${table} WHERE workspace_id = ?`).run(w.workspaceId).changes;
}
