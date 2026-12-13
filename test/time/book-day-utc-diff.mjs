// The UTC byte-identity differential (engine-book-day, 12.12.2026). One scenario (quotes, orders, Lieferscheine,
// reversals, stock, a stocktake, purchasing, a receipt, a bill draft, tasks, invoices and 15 reads) at 8 instants
// around local and UTC midnight in winter, at the year end and in summer, in a book with the given time.zone
// (default UTC), run against a dist; writes every answer and every table row as JSON. Run it on develop's dist and on
// this branch's dist and compare the two files: under UTC they must be byte-identical (random quote accept tokens,
// any 64-hex run, are masked in both alike).
//
//   node test/time/book-day-utc-diff.mjs <distDir> <out.json> [zone]
//   cmp develop.json branch.json
//
// SYNTHETIC BY CONSTRUCTION: an invented book, invented names and amounts; a published SIX sample QR-IBAN.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const [dist, out, zoneArg] = process.argv.slice(2);
const D = resolve(dist);
const { getAction } = await import(`${D}/api/registry.js`);
const { SqliteStore } = await import(`${D}/core/store/sqlite-store.js`);
const { sequenceIdGen } = await import(`${D}/core/ids.js`);
const { pinLegacyIssue } = await import(new URL('../fixtures/s1a-legacy-pin.mjs', import.meta.url).href);
const zone = zoneArg ?? 'UTC';
const SETUP = '2026-11-02T09:00:00.000Z';
const INSTANTS = ['2026-12-31T22:59:59.999Z', '2026-12-31T23:00:00.000Z', '2026-12-31T23:59:59.999Z', '2027-01-01T00:00:00.000Z', '2027-07-14T21:59:59.999Z', '2027-07-14T22:00:00.000Z', '2027-07-14T23:59:59.999Z', '2027-07-15T00:00:00.000Z'];
const answers = [];
let now = SETUP;
const clock = { now: () => now };
const store = new SqliteStore({ clock });
const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
const call = (name, input) => {
  const a = getAction(name);
  if (a === undefined) { answers.push([name, 'MISSING']); return {}; }
  let r;
  try { r = a.run(deps, input); } catch (e) { r = { threw: String(e?.message ?? e) }; }
  answers.push([name, now, r]);
  return r;
};
const ws = call('create_workspace', { name: 'Diff Werkhof', idempotencyKey: 'ws' }).workspaceId;
pinLegacyIssue(store.db, ws);
const run = (name, input = {}) => call(name, { workspaceId: ws, ...input });
store.db.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(ws, 'time.zone', JSON.stringify(zone), SETUP, 'owner');
store.db.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(ws, 'sales_orders.year_end_accrual', JSON.stringify('propose'), SETUP, 'owner');
run('vat_seed_defaults'); run('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
run('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vat' });
run('set_creditor_profile', { creditorName: 'Diff Werkhof GmbH', address: { street: 'Erfundenweg', buildingNo: '7', zip: '8400', town: 'Winterthur', country: 'CH' }, qrIban: 'CH4431999123000889012' });
const contactId = run('create_contact', { partyRole: 'customer', name: 'Fiktiv Gartenbau AG', address: { street: 'Wiesenstrasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' }, email: 'b@fiktiv.example', idempotencyKey: 'c' }).contact?.id;
const vendorId = run('create_contact', { partyRole: 'vendor', name: 'Fiktiv Baustoffe GmbH', idempotencyKey: 'v' }).contact?.id;
const item = run('create_item', { name: 'Pflanzkübel', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item;
store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(ws, item.id);
const loc = run('stock_location_upsert', { name: 'Lager', idempotencyKey: 'l' });
const locationId = loc.location?.id ?? loc.locationId;
run('stock_move', { itemId: item.id, locationId, qty: 100, reason: 'receipt', unitCostMinor: 2000, movedAt: '2026-11-02', idempotencyKey: 'r0' });
const list = run('price_lists_upsert', { name: 'Gartenbau', contactId, idempotencyKey: 'pl' });
const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
run('price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 5000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: 'p1' });
run('price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 6000, currency: 'CHF', validFrom: '2027-01-01', idempotencyKey: 'p2' });
const reasonId = run('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'rsn' }).reason?.id;
run('deals_create', { contactId, title: 'Umbau', valueMinor: 250000, idempotencyKey: 'deal' });
let n = 0;
for (const t of INSTANTS) {
  now = t; const k = (p) => `${p}-${++n}`;
  const q = run('quotes_create', { contactId, lines: [{ itemId: item.id, quantityMilli: 2000 }], idempotencyKey: k('q') });
  const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
  run('quotes_send', { quoteId: qid, idempotencyKey: k('qs') });
  run('quotes_accept', { quoteId: qid, idempotencyKey: k('qa') });
  const so = run('sales_order_from_quote', { quoteId: qid, idempotencyKey: k('so') }).salesOrder;
  const so2 = run('sales_order_create', { contactId, lines: [{ itemId: item.id, quantityMilli: 1000 }], idempotencyKey: k('so2') }).salesOrder;
  for (const o of [so, so2]) if (o) run('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: k('soc') });
  if (so) {
    const dn = run('delivery_note_create', { salesOrderId: so.id, locationId, idempotencyKey: k('dn') }).deliveryNote?.id;
    run('delivery_note_issue', { deliveryNoteId: dn, idempotencyKey: k('dni') });
    const inv = run('sales_order_invoice', { salesOrderId: so.id, idempotencyKey: k('soi') });
    const invId = inv.document?.id ?? inv.documentId;
    if (invId) run('issue_invoice', { invoiceId: invId, idempotencyKey: k('ii') });
  }
  if (so2) {
    const dn = run('delivery_note_create', { salesOrderId: so2.id, locationId, idempotencyKey: k('dn2') }).deliveryNote?.id;
    run('delivery_note_issue', { deliveryNoteId: dn, idempotencyKey: k('dn2i') });
    run('delivery_note_reverse', { deliveryNoteId: dn, reason: 'Retour', idempotencyKey: k('dn2r') });
  }
  run('inventory_adjust', { itemId: item.id, locationId, qtyDelta: -1, reasonCodeId: reasonId, idempotencyKey: k('adj') });
  const stk = run('inventory_stocktake_create', { locationIds: [locationId], itemIds: [item.id], idempotencyKey: k('stk') });
  const sid = stk.session?.id ?? stk.sessionId;
  if (sid) run('inventory_stocktake_cancel', { sessionId: sid, reason: 'x', idempotencyKey: k('stkx') });
  const poId = run('po_upsert', { supplierContactId: vendorId, lines: [{ itemId: item.id, qty: 5, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: k('po') }).poId;
  run('po_send', { poId, idempotencyKey: k('pos') });
  const lineId = run('po_get', { poId }).lines?.[0]?.id;
  run('receipt_record', { poId, locationId, lines: [{ poLineId: lineId, qty: 5 }], idempotencyKey: k('rr') });
  run('po_bill_draft', { poId, idempotencyKey: k('bd') });
  run('tasks_create', { title: 'Nachfassen', assigneeUserId: 'studio', dueAt: t.slice(0, 10), idempotencyKey: k('t') });
  const doc = run('create_document', { type: 'invoice', contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 12300, taxCode: 'UST81' }], idempotencyKey: k('d') });
  const did = doc.document?.id ?? doc.documentId;
  run('issue_invoice', { invoiceId: did, idempotencyKey: k('di') });
  // Reads at the same instant.
  for (const [v, i] of [['sales_order_list', {}], ['po_list', { from: t.slice(0, 10), to: t.slice(0, 10) }], ['po_export', { table: 'orders', from: t.slice(0, 10), to: t.slice(0, 10) }], ['procurement_spend_summary', { from: '2026-01-01', to: '2027-12-31' }], ['supplier_performance_rank', {}], ['tasks_reminders_due', {}], ['tasks_list', {}], ['notifications_list', { userId: 'studio' }], ['forecast_weighted_pipeline', {}], ['forecast_sales_kpis', { from: '2026-01-01', to: '2027-12-31' }], ['forecast_vs_actual', { from: '2026-01-01', to: '2027-12-31' }], ['inventory_movement_list', {}], ['stock_valuation_report', { asOf: t.slice(0, 10) }], ['requisition_list', {}], ['deals_list', {}], ['aging_report', {}]]) run(v, i);
}
now = '2027-01-10T09:00:00.000Z';
run('sales_order_year_end_accruals', { closingDate: '2026-12-31' });
const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
const dump = {};
for (const t of tables) { try { dump[t] = store.db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all(); } catch { /* shadow table */ } }
// Quote accept tokens are random per run (crypto): any 64-hex run is masked in both dumps alike.
const mask = (s) => s.replace(/[0-9a-f]{64}/g, '<hex64>');
writeFileSync(out, mask(JSON.stringify({ answers, dump }, (k, v) => (typeof v === 'bigint' ? String(v) : v), 1)));
console.log('ok', answers.length, 'answers', tables.length, 'tables');
