// @ts-nocheck
/**
 * D00 US-D00.14a (A13): a synthetic book that runs EVERY maker of a purchase line, shared by the item-purchase-fill
 * suites. `runMakers` answers only what the slice may move: the VAT code and the account of each line, the money, the
 * warnings and the posted journal lines. `fixtures/item-purchase-empty.golden.json` was written by this file against
 * the engine BEFORE the two item fields existed, so "both fields empty equals today" is a comparison, not a claim.
 *
 * All names and amounts are invented.
 */
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { book, confirmedOrder } from '../sales/so-w0-support.mjs';
import { seedRate } from '../payments/support.mjs';

export const DAY = '2026-07-16';

export function world({ registered = true } = {}) {
  const w = book({ name: 'Einkauf Beispiel AG', registered });
  const db = w.store.db;
  if (!registered) w.must('vat_seed_defaults', { idempotencyKey: w.key('vat') });
  if (!registered) db.prepare("UPDATE workspace SET vat_method = 'none', vat_registered = 0 WHERE id = ?").run(w.workspaceId);
  const vendor = (name, vat, country) => {
    const id = w.must('create_contact', { partyRole: 'vendor', name, idempotencyKey: w.key('v') }).contact.id;
    db.prepare('UPDATE contact SET vat_number = ?, address_country = ? WHERE workspace_id = ? AND id = ?').run(vat, country, w.workspaceId, id);
    return id;
  };
  const domestic = vendor('Leim und Holz Beispiel AG', 'CHE-123.456.789 MWST', 'CH');
  const second = vendor('Zweite Holzquelle GmbH', 'CHE-222.333.444 MWST', 'CH');
  const small = vendor('Kleinbetrieb Muster', null, 'CH');
  const foreign = vendor('Holzhandel Beispiel GmbH', null, 'DE');
  const item = (name, kind, extra = {}) =>
    w.must('create_item', { name, kind, defaultUnitPriceMinor: 4000, costPriceMinor: 2500, defaultTaxCode: 'UST81', sku: name.toUpperCase().slice(0, 6), idempotencyKey: w.key('i'), ...extra }).item.id;
  const goods = item('Leimholz', 'product', { trackStock: true });
  const other = item('Beschlag', 'product');
  const service = item('Schleifarbeit', 'service');
  const location = w.must('stock_location_upsert', { name: 'Werkstatt', idempotencyKey: w.key('l') }).location.id;
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;
  const set = (key, value, reason) => w.must('settings_set', { key, value, reason, idempotencyKey: w.key('set') });
  const seat = (actor) => (verb, input) => getAction(verb).run({ ...w.ctx, actor, origin: undefined }, { workspaceId: w.workspaceId, ...input });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-01-01' });
  seedRate(w.ctx, { currency: 'EUR', rate: '0.95', asOf: DAY });
  return { ...w, db, domestic, second, small, foreign, goods, other, service, location, acc, set, seat, item };
}

export const order = (s, lines, extra = {}) => s.run('po_upsert', { supplierContactId: s.domestic, lines, idempotencyKey: s.key('po'), ...extra });

/** Send an order and receive all of it. */
export function received(s, poId) {
  s.must('po_send', { poId, idempotencyKey: s.key('send') });
  const lines = s.must('po_get', { poId }).lines;
  s.must('receipt_record', { poId, locationId: s.location, lines: lines.map((l) => ({ poLineId: l.id, qty: l.qty })), idempotencyKey: s.key('rc') });
  return lines;
}

/** Every purchase-order line, by what this slice may move. The stamped account is a column the old engine has not. */
export function poLines(s, poId) {
  return s.db
    .prepare('SELECT * FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort, id')
    .all(s.workspaceId, poId)
    .map((l) => ({ code: l.tax_code, account: accNo(s, l.expense_account_id), total: l.line_total_rappen, base: l.line_total_base_rappen }));
}

const accNo = (s, id) => (id ? s.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number : null);

/** The bill's stored lines (empty for a head-only bill), its head, and the legs it posted. */
export function billOf(s, vendorBillId) {
  const b = s.db.prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(s.workspaceId, vendorBillId);
  const lines = s.db.prepare('SELECT * FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY position').all(s.workspaceId, vendorBillId);
  return {
    head: [b.status, b.currency, b.tax_code, accNo(s, b.expense_account_id), b.net_minor, b.tax_amount_minor, b.gross_minor, b.payable_minor],
    lines: lines.map((l) => [l.tax_code, accNo(s, l.account_id), l.net_minor, l.tax_minor, l.gross_minor]),
    legs: b.entry_id === null ? [] : legsOf(s, b.entry_id),
  };
}

export function legsOf(s, entryId) {
  return s.db
    .prepare('SELECT a.number AS n, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS t, l.tax_base_minor AS b, l.tax_amount_minor AS x FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
    .all(entryId)
    .map((l) => [l.n, l.d, l.c, l.t, l.b, l.x]);
}

/** Draft the bills of an order and post each. */
export function billed(s, poId, extra = {}) {
  const drafted = s.must('po_bill_draft', { poId, billDate: DAY, idempotencyKey: s.key('bd'), ...extra });
  for (const b of drafted.bills) s.must('post_vendor_bill', { vendorBillId: b.vendorBillId, idempotencyKey: s.key('bp') });
  return { warnings: drafted.warnings ?? null, bills: drafted.bills.map((b) => billOf(s, b.vendorBillId)) };
}

const refusal = (r) => (r.ok ? 'ok' : r.error);

/** Every maker of a purchase line, in one book, in a fixed order. */
export function runMakers(s) {
  const out = {};
  const po = (r) => {
    assert.ok(r.ok, JSON.stringify(r));
    return { warnings: r.warnings ?? null, lines: poLines(s, r.poId ?? r.alternativePoId) };
  };
  // 1. The order line: goods, a service, a typed code, free text; its bill, posted.
  const first = order(s, [
    { itemId: s.goods, qty: 3, unitPriceRappen: 3335 },
    { itemId: s.service, qty: 1, unitPriceRappen: 12000 },
    { itemId: s.other, qty: 2, unitPriceRappen: 999, taxCode: 'VST-M26' },
    { description: 'Fracht', qty: 1, unitPriceRappen: 1500, taxCode: 'VST-M' },
  ]);
  out.order = po(first);
  // An edit that names the lines again without codes, then a header edit.
  out.orderEdited = po(s.run('po_upsert', { poId: first.poId, lines: [{ itemId: s.goods, qty: 4, unitPriceRappen: 3335 }, { itemId: s.service, qty: 1, unitPriceRappen: 12000 }, { itemId: s.other, qty: 2, unitPriceRappen: 999, taxCode: 'VST-M26' }], idempotencyKey: s.key('ed') }));
  out.orderHeader = po(s.run('po_upsert', { poId: first.poId, note: 'Lieferung an die Rampe', idempotencyKey: s.key('hd') }));
  received(s, first.poId);
  out.orderBill = billed(s, first.poId);
  out.orderBillTyped = refusal(s.run('po_bill_draft', { poId: first.poId, billDate: DAY, idempotencyKey: s.key('bd') }));
  // 2. The amendment that adds a line.
  const amended = order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 5000 }]);
  s.must('po_send', { poId: amended.poId, idempotencyKey: s.key('send') });
  const am = s.must('po_amendment_start', { poId: amended.poId, reason: 'Nachtrag', idempotencyKey: s.key('as') });
  const upd = s.must('po_amendment_update_lines', { amendmentId: am.amendment.id, changes: [{ op: 'add', itemId: s.other, qty: 2, unitPriceRappen: 700 }], idempotencyKey: s.key('au') });
  const applied = s.must('po_amendment_apply', { amendmentId: am.amendment.id, idempotencyKey: s.key('ap') });
  out.amendment = { warnings: upd.warnings ?? applied.warnings ?? null, lines: poLines(s, amended.poId) };
  // 3. Copies: the same supplier, another supplier.
  out.duplicate = po(s.run('po_duplicate', { poId: first.poId, idempotencyKey: s.key('du') }));
  out.duplicateOther = po(s.run('po_duplicate', { poId: amended.poId, supplierContactId: s.second, idempotencyKey: s.key('du') }));
  // 4. The request and its conversion.
  const req = s.must('requisition_upsert', { neededBy: '2026-09-01', urgency: 'normal', description: 'Bedarf', lines: [{ itemId: s.goods, description: 'Leimholz', qtyMilli: 2000, estimatedUnitCostRappen: 2600, preferredSupplierId: s.domestic }], idempotencyKey: s.key('rq') }).requisition;
  s.must('requisition_submit', { requisitionId: req.id, idempotencyKey: s.key('rs') });
  const ready = s.must('requisition_get', { requisitionId: req.id }).requisition;
  if (ready.status !== 'approved') assert.ok(s.seat('studio')('requisition_approve', { requisitionId: req.id, idempotencyKey: s.key('ra') }).ok);
  const conv = s.must('requisition_convert_to_po', { requisitionId: req.id, lines: ready.lines.map((l) => ({ lineId: l.id, qtyMilli: 2000 })), supplierContactId: s.domestic, idempotencyKey: s.key('rc') });
  out.requisition = { warnings: conv.warnings ?? null, lines: poLines(s, conv.purchaseOrderIds?.[0] ?? conv.conversions?.[0]?.purchaseOrderId ?? conv.purchaseOrderId) };
  // 5. A request to a second supplier.
  s.set('purchasing.alternatives', true);
  const origin = order(s, [{ itemId: s.goods, qty: 5, unitPriceRappen: 2600 }]);
  out.alternative = po(s.run('po_alternative_create', { poId: origin.poId, supplierContactId: s.second, idempotencyKey: s.key('al') }));
  // 6. The CSV import.
  s.set('purchasing.po_import', 'on');
  const imported = s.must('po_import', { csv: 'Bestellung;Lieferant;Artikel;Menge;Preis\r\nX-1;Leim und Holz Beispiel AG;LEIMHO;4;12,50\r\n', mode: 'apply', idempotencyKey: s.key('im') });
  out.import = { warnings: imported.warnings ?? null, lines: poLines(s, imported.orders[0].poId) };
  // 7. The agreement and its call-off.
  s.set('purchasing.blankets', true);
  const blanket = order(s, [{ itemId: s.goods, qty: 100, unitPriceRappen: 2400, taxCode: 'VST-M' }], { kind: 'blanket', validFrom: '2026-01-01', validTo: '2027-12-31' });
  assert.ok(blanket.ok, JSON.stringify(blanket));
  s.must('po_send', { poId: blanket.poId, idempotencyKey: s.key('send') });
  out.callOff = po(order(s, [{ itemId: s.goods, qty: 6 }], { blanketId: blanket.poId }));
  // 8. The direct delivery to a customer.
  s.set('purchasing.dropship', true);
  const so = confirmedOrder(s, [{ itemId: s.goods, quantityMilli: 3000, unitPriceMinor: 4000 }]);
  const drop = s.must('po_draft_from_sales_order', { salesOrderId: so, supplierContactId: s.domestic, idempotencyKey: s.key('ds') });
  out.dropship = { warnings: drop.warnings ?? null, lines: poLines(s, drop.poId) };
  // 9. A foreign supplier and a foreign currency, billed and posted.
  const abroad = order(s, [{ itemId: s.goods, qty: 3, unitPriceRappen: 3335 }, { itemId: s.service, qty: 1, unitPriceRappen: 10000 }], { supplierContactId: s.foreign });
  out.foreign = po(abroad);
  received(s, abroad.poId);
  out.foreignBill = billed(s, abroad.poId);
  const euro = order(s, [{ itemId: s.goods, qty: 3, unitPriceRappen: 3335 }], { currency: 'EUR' });
  out.euro = po(euro);
  received(s, euro.poId);
  out.euroBill = billed(s, euro.poId);
  // 10. The bill line typed from an item: complete, and with one of the two left open.
  const line = { itemId: s.goods, text: 'Leimholz', amountMinor: 21620 };
  const bill = (lines, extra = {}) => s.run('record_expense', { vendorId: s.domestic, billDate: DAY, lines, idempotencyKey: s.key('ex'), ...extra });
  const typed = bill([{ ...line, taxCode: 'VST-M', accountId: s.acc('4400') }]);
  assert.ok(typed.ok, JSON.stringify(typed));
  out.billTyped = { warnings: typed.warnings ?? null, ...billOf(s, typed.vendorBillId) };
  out.billNoAccount = refusal(bill([{ ...line, taxCode: 'VST-M' }]));
  out.billNoCode = refusal(bill([{ ...line, accountId: s.acc('4400') }]));
  out.billNeither = refusal(bill([line]));
  // 11. The suggestion the order form pre-fills from.
  const hint = s.must('po_line_suggest', { supplierContactId: s.domestic, itemId: s.goods });
  out.suggest = { code: hint.taxCode, warnings: hint.warnings ?? null };
  return out;
}

/**
 * The same item TWICE on an order, then edits that name the lines again without codes: a line removed, the two swapped,
 * one changed, one added. Recorded against the old engine too (`runMakers` does not know this case).
 */
export function runTwice(s) {
  const line = (qty, extra = {}) => ({ itemId: s.goods, qty, unitPriceRappen: 1000 * qty, ...extra });
  const start = () => {
    const r = order(s, [line(1, { taxCode: 'none' }), line(2)]);
    assert.ok(r.ok, JSON.stringify(r));
    return r.poId;
  };
  const edit = (poId, lines, extra = {}) => {
    const r = s.run('po_upsert', { poId, ...(lines === null ? {} : { lines }), idempotencyKey: s.key('tw'), ...extra });
    assert.ok(r.ok, JSON.stringify(r));
    return { warnings: r.warnings ?? null, lines: poLines(s, poId) };
  };
  return {
    removed: edit(start(), [line(2)]),
    swapped: edit(start(), [line(2), line(1)]),
    changed: edit(start(), [line(3), line(2)]),
    added: edit(start(), [line(1), line(2), line(4)]),
    typed: edit(start(), [line(2, { taxCode: 'VST-M' }), line(1, { taxCode: 'none' })]),
    currency: edit(start(), null, { currency: 'EUR' }),
  };
}
