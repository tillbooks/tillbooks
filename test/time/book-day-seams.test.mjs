// @ts-nocheck
/**
 * The book-day seams (engine-book-day, 12.12.2026). The defect class the sales-book-day critics found (r2 R2-S1, r3
 * R3-A1/A4) is two modules on two calendars meeting at a seam. Each case here runs a chain of acts at ONE instant on
 * either side of local midnight and asserts that every module names the same calendar day, the book's day of that
 * instant in the workspace's `time.zone`:
 *
 *  - sales: quote, order, Lieferschein, its stock movement, the invoice, its journal entry, the year-end accrual;
 *  - the stocktake freeze against the Lieferschein movement (the movement counts in the frozen book quantity exactly
 *    when its day is on or before the freeze day);
 *  - purchasing: the PO, the goods receipt, the bill drafted from it (its supply day);
 *  - VAT: the VAT era day of an invoice line without a Leistungsdatum against its posting day, across the published
 *    7.7 to 8.1 % change on 01.01.2024 (a native invoice has no `needs_tax_code` guard; its era guard is the seam).
 *
 * Instants: winter 22:59:59.999Z / 23:00:00.000Z (CET), the same on 31.12 / 01.01 (the year boundary), summer
 * 21:59:59.999Z / 22:00:00.000Z (CEST). Every chain also runs in a `UTC` book, where the day is the UTC day (develop).
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names and amounts; a published SIX sample QR-IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { dayInZone } from '../../dist/core/time/day.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const SETUP = '2026-11-02T09:00:00.000Z';
const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

let seq = 0;
function book(zone, start = SETUP) {
  const seed = `seam${++seq}`;
  let now = start;
  const clock = { now: () => now, set: (iso) => (now = iso) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(call(deps, 'create_workspace', { name: `Seam ${seed}`, idempotencyKey: `${seed}-ws` }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Seam Werkhof GmbH',
      address: { street: 'Erfundenstrasse', buildingNo: '5', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'creditor',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Erfunden Gartenhof AG',
      address: { street: 'Mattenweg', houseNo: '4', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'rechnung@erfunden-gartenhof.example',
      idempotencyKey: `${seed}-c`,
    }),
    'contact',
  ).contact.id;
  const w = { seed, deps, store, clock, workspaceId, contactId, serial: 0, zone: zone ?? 'Europe/Zurich' };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  w.at = (iso, name, input = {}) => {
    clock.set(iso);
    return call(deps, name, { workspaceId, ...input });
  };
  w.row = (sql, ...a) => store.db.prepare(sql).get(...a);
  w.rows = (sql, ...a) => store.db.prepare(sql).all(...a);
  if (zone !== undefined) {
    store.db
      .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, 'time.zone', JSON.stringify(zone), start, 'owner');
  }
  return w;
}

/** A stock-tracked item with 10 on hand at a location, received at SETUP. */
function stocked(w) {
  const item = must(w.at(SETUP, 'create_item', { name: 'Pflanzkübel', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }), 'item').item;
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = must(w.at(SETUP, 'stock_location_upsert', { name: 'Lager Nord', idempotencyKey: w.key('l') }), 'loc');
  const locationId = loc.location?.id ?? loc.locationId;
  must(w.at(SETUP, 'stock_move', { itemId: item.id, locationId, qty: 10, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-11-02', idempotencyKey: w.key('r') }), 'receipt');
  return { itemId: item.id, locationId };
}

const INSTANTS = [
  ['winter, before local midnight', '2027-02-10T22:59:59.999Z'],
  ['winter, local midnight', '2027-02-10T23:00:00.000Z'],
  ['year end, before local midnight', '2026-12-31T22:59:59.999Z'],
  ['year end, local midnight', '2026-12-31T23:00:00.000Z'],
  ['summer, before local midnight', '2027-07-14T21:59:59.999Z'],
  ['summer, local midnight', '2027-07-14T22:00:00.000Z'],
];
const ZONES = [undefined, 'UTC'];
const zoneName = (z) => z ?? 'Europe/Zurich (default)';

for (const zone of ZONES) {
  for (const [label, t] of INSTANTS) {
    test(`seam sales to stock to invoice to accrual, ${zoneName(zone)}, ${label} (${t})`, () => {
      const w = book(zone);
      const day = dayInZone(w.zone, t);
      const { itemId, locationId } = stocked(w);
      const line = { itemId, description: 'Pflanzkübel', quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' };
      const q = must(w.at(t, 'quotes_create', { contactId: w.contactId, lines: [line], idempotencyKey: w.key('q') }), 'quote');
      const quoteId = q.quote?.id ?? q.document?.id ?? q.quoteId;
      must(w.at(t, 'quotes_send', { quoteId, idempotencyKey: w.key('qs') }), 'send');
      must(w.at(t, 'quotes_accept', { quoteId, idempotencyKey: w.key('qa') }), 'accept');
      const so = must(w.at(t, 'sales_order_from_quote', { quoteId, idempotencyKey: w.key('so') }), 'order').salesOrder;
      must(w.at(t, 'sales_order_confirm', { salesOrderId: so.id, idempotencyKey: w.key('soc') }), 'confirm');
      const dn = must(w.at(t, 'delivery_note_create', { salesOrderId: so.id, locationId, idempotencyKey: w.key('dn') }), 'dn').deliveryNote.id;
      must(w.at(t, 'delivery_note_issue', { deliveryNoteId: dn, idempotencyKey: w.key('dni') }), 'dn issue');

      const quoteDay = w.row('SELECT issue_date FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, quoteId).issue_date;
      const order = w.row('SELECT order_date, number FROM sales_order WHERE workspace_id = ? AND id = ?', w.workspaceId, so.id);
      const note = w.row('SELECT issued_at, shipped_on, number FROM delivery_note WHERE workspace_id = ? AND id = ?', w.workspaceId, dn);
      const moves = w.rows("SELECT moved_at FROM stock_movement WHERE workspace_id = ? AND moved_at <> '2026-11-02'", w.workspaceId);
      assert.deepEqual(
        { quoteDay, orderDay: order.order_date, issued: note.issued_at, shipped: note.shipped_on, moves: [...new Set(moves.map((m) => m.moved_at))] },
        { quoteDay: day, orderDay: day, issued: day, shipped: day, moves: [day] },
        'one calendar across quote, order, Lieferschein and stock',
      );
      assert.ok(order.number.includes(day.slice(0, 4)), `order number ${order.number} carries the year of ${day}`);
      assert.ok(note.number.includes(day.slice(0, 4)), `Lieferschein number ${note.number} carries the year of ${day}`);

      // The stocktake freeze against the movement: same instant, same day; the issue counts in the frozen book qty.
      const stk = must(w.at(t, 'inventory_stocktake_create', { locationIds: [locationId], itemIds: [itemId], idempotencyKey: w.key('stk') }), 'stocktake');
      const sessionId = stk.session?.id ?? stk.sessionId;
      const session = w.row('SELECT freeze_at FROM cycle_count_session WHERE workspace_id = ? AND id = ?', w.workspaceId, sessionId);
      assert.equal(session.freeze_at.slice(0, 10), day, 'the freeze day is the movement day');
      const bookQty = w.row('SELECT book_qty FROM cycle_count_line WHERE workspace_id = ? AND session_id = ?', w.workspaceId, sessionId).book_qty;
      assert.equal(bookQty, 8, 'the Lieferschein of the freeze day counts in the frozen book quantity');
      must(w.at(t, 'inventory_stocktake_cancel', { sessionId, reason: 'Probe', idempotencyKey: w.key('stkx') }), 'stocktake cancel');

      // The invoice from the order and its posting.
      const inv = must(w.at(t, 'sales_order_invoice', { salesOrderId: so.id, idempotencyKey: w.key('soi') }), 'order invoice');
      const invoiceId = inv.document?.id ?? inv.documentId ?? inv.invoiceId ?? inv.invoice?.id;
      must(w.at(t, 'issue_invoice', { invoiceId, idempotencyKey: w.key('ii') }), 'issue invoice');
      const doc = w.row('SELECT issue_date, supply_date, posted_entry_id FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, invoiceId);
      const entry = w.row('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?', w.workspaceId, doc.posted_entry_id);
      assert.deepEqual([doc.issue_date, entry.date], [day, day], 'the invoice and its entry are on the act day');
      if (doc.supply_date !== null) assert.equal(doc.supply_date, day, 'the Leistungsdatum is the ship day');

      // The year-end accrual sees the order as delivered by 31.12 exactly when the stock ledger does.
      if (t.startsWith('2026-12-31')) {
        const fresh = book(zone);
        const s = stocked(fresh);
        const o = must(fresh.at(t, 'sales_order_create', { contactId: fresh.contactId, lines: [{ ...line, itemId: s.itemId }], idempotencyKey: fresh.key('o') }), 'order').salesOrder.id;
        must(fresh.at(t, 'sales_order_confirm', { salesOrderId: o, idempotencyKey: fresh.key('oc') }), 'confirm');
        const n = must(fresh.at(t, 'delivery_note_create', { salesOrderId: o, locationId: s.locationId, idempotencyKey: fresh.key('n') }), 'dn').deliveryNote.id;
        must(fresh.at(t, 'delivery_note_issue', { deliveryNoteId: n, idempotencyKey: fresh.key('ni') }), 'issue');
        fresh.store.db
          .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
          .run(fresh.workspaceId, 'sales_orders.year_end_accrual', JSON.stringify('propose'), SETUP, 'owner');
        const acc = must(fresh.at('2027-01-10T09:00:00.000Z', 'sales_order_year_end_accruals', { closingDate: '2026-12-31' }), 'accruals');
        const moved = fresh.row("SELECT moved_at FROM stock_movement WHERE workspace_id = ? AND qty < 0", fresh.workspaceId).moved_at;
        assert.equal(acc.proposals.length > 0, moved <= '2026-12-31', `accrued iff the stock left by 31.12 (moved ${moved})`);
      }
    });

    test(`seam purchasing PO to goods receipt to bill, ${zoneName(zone)}, ${label} (${t})`, () => {
      const w = book(zone);
      const day = dayInZone(w.zone, t);
      const { itemId, locationId } = stocked(w);
      const vendorId = must(w.at(SETUP, 'create_contact', { partyRole: 'vendor', name: 'Fiktiv Baustoffe GmbH', idempotencyKey: w.key('v') }), 'vendor').contact.id;
      const poId = must(w.at(t, 'po_upsert', { supplierContactId: vendorId, lines: [{ itemId, qty: 5, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: w.key('po') }), 'po').poId;
      must(w.at(t, 'po_send', { poId, idempotencyKey: w.key('pos') }), 'po send');
      const lineId = w.at(t, 'po_get', { poId }).lines[0].id;
      must(w.at(t, 'receipt_record', { poId, locationId, lines: [{ poLineId: lineId, qty: 5 }], idempotencyKey: w.key('rr') }), 'receipt');
      const po = w.row('SELECT order_date, number FROM purchase_order WHERE workspace_id = ? AND id = ?', w.workspaceId, poId);
      const received = w.rows('SELECT received_at FROM goods_receipt WHERE workspace_id = ? AND po_id = ?', w.workspaceId, poId).map((r) => r.received_at.slice(0, 10));
      const inbound = w.rows("SELECT moved_at FROM stock_movement WHERE workspace_id = ? AND qty > 0 AND moved_at <> '2026-11-02'", w.workspaceId).map((m) => m.moved_at);
      assert.deepEqual({ order: po.order_date, received: [...new Set(received)], inbound: [...new Set(inbound)] }, { order: day, received: [day], inbound: [day] });
      const draft = must(w.at(t, 'po_bill_draft', { poId, idempotencyKey: w.key('bd') }), 'bill draft');
      const billIds = (draft.bills ?? draft.drafts ?? [draft]).map((b) => b.vendorBillId ?? b.id).filter(Boolean);
      assert.ok(billIds.length > 0, JSON.stringify(draft).slice(0, 300));
      for (const id of billIds) {
        const bill = w.row('SELECT * FROM vendor_bill WHERE workspace_id = ? AND id = ?', w.workspaceId, id);
        const days = Object.entries(bill).filter(([k, v]) => /(bill_date|supply_date|supply_from)$/.test(k) && v !== null).map(([, v]) => v);
        assert.ok(days.length > 0, JSON.stringify(bill));
        assert.deepEqual([...new Set(days)], [day], `the bill drafted at the act names the act's day ${JSON.stringify(bill)}`);
      }
    });
  }
}

test('seam VAT: an invoice line without a Leistungsdatum is taxed on its posting day, across 7.7 to 8.1 % on 01.01.2024', () => {
  const start = '2023-12-01T09:00:00.000Z';
  for (const zone of ZONES) {
    for (const t of ['2023-12-31T22:59:59.999Z', '2023-12-31T23:00:00.000Z']) {
      const w = book(zone, start);
      const day = dayInZone(w.zone, t);
      // The draft is written weeks before; issue at t dates it, posts it and fixes its VAT day, all on t's book day.
      const d = must(w.at(start, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('d') }), 'draft');
      const invoiceId = d.document?.id ?? d.documentId;
      const issued = w.at(t, 'issue_invoice', { invoiceId, idempotencyKey: w.key('ii') });
      const label = `${zoneName(zone)} ${t}`;
      if (day === '2023-12-31') {
        // The 8.1 % code on a 7.7 % day: the era guard judges the very day the invoice would be dated and posted on.
        assert.deepEqual([issued.error, issued.entryDate, issued.entryDateRateBp], ['needs_supply_date', day, 770], `${label}: ${JSON.stringify(issued)}`);
        continue;
      }
      must(issued, 'issue');
      const doc = w.row('SELECT issue_date, tax_minor, posted_entry_id FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, invoiceId);
      const posted = w.row('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?', w.workspaceId, doc.posted_entry_id).date;
      assert.deepEqual([doc.issue_date, posted, doc.tax_minor], [day, day, 8100], `${label}: issued, posted and taxed on the book's day`);
    }
  }
});
