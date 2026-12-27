/**
 * D236 Einkauf, slice PO: the purchase-order defects and money rows, asserted to BITE (a refusal writes zero rows).
 *
 *  - ek-use-vat-direction / -required / ek-use-amd-vat: ONE chokepoint for the line's VAT code on create, edit and
 *    amendment (tax_code_wrong_direction, tax_code_required, the explicit `none` kept as `none`).
 *  - ek-ch-import-goods / ek-ch-bezugsteuer (e13): a supplier without a Swiss MWST number.
 *  - ek-ch-unit-precision (e15): micro unit prices, rounded once on the line amount, base on the line totals.
 *  - ek-price-currency (e7), ek-po-currency-edit, ek-amd-fx, ek-amd-status, ek-po-note.
 *  - ek-send-pdf: po_send files ONE PDF in E00, linked to the order; a replay files nothing more.
 *  - the generation 29 backfill and the U3 pins (`poD236Migrate.ts`).
 *
 * All fixtures are synthetic (invented names, no real book).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { backfillPoD236, pinPoD236Defaults } from '../../dist/core/purchase/poD236Migrate.js';
import { lineTotalRappen } from '../../dist/core/purchase/poLineMath.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function count(deps, table, workspaceId) {
  return deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
}

/** A VAT-registered workspace with the Swiss codes, a domestic and a foreign vendor, a product, a service. */
function seed(key, { registered = true } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Einkauf Muster AG', `d236-${key}`);
  must(call(deps, 'vat_seed_defaults', { workspaceId, idempotencyKey: `${key}-vat` }), 'vat_seed_defaults');
  if (registered) deps.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  const ws = { workspaceId };
  const c = (name, extra) => must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name, idempotencyKey: `${key}-${name}`, ...extra }), 'create_contact').contact.id;
  const domestic = c('Schrauben Muster GmbH');
  deps.store.db.prepare("UPDATE contact SET vat_number = 'CHE-123.456.789 MWST', address_country = 'CH' WHERE workspace_id = ? AND id = ?").run(workspaceId, domestic);
  const foreign = c('Beispiel Werkzeug GmbH');
  deps.store.db.prepare("UPDATE contact SET vat_number = NULL, address_country = 'DE' WHERE workspace_id = ? AND id = ?").run(workspaceId, foreign);
  const product = must(call(deps, 'create_item', { workspaceId, name: 'Schraube M4', defaultUnitPriceMinor: 20, idempotencyKey: `${key}-p` }), 'create_item').item.id;
  deps.store.db.prepare("UPDATE item SET default_tax_code = 'UST81', kind = 'product' WHERE workspace_id = ? AND id = ?").run(workspaceId, product);
  const service = must(call(deps, 'create_item', { workspaceId, name: 'Wartung', defaultUnitPriceMinor: 10000, idempotencyKey: `${key}-s` }), 'create_item').item.id;
  deps.store.db.prepare("UPDATE item SET default_tax_code = 'UST81', kind = 'service' WHERE workspace_id = ? AND id = ?").run(workspaceId, service);
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'stock_location_upsert').location.id;
  return { deps, ...ws, domestic, foreign, product, service, location };
}

const po = (s, input, key) => call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, idempotencyKey: key, ...input });

// --- the VAT chokepoint ---------------------------------------------------------------------------------------

test('ek-use-vat-direction: an item line fills the PURCHASE twin of the item code, never its sales code', () => {
  const s = seed('dir');
  const r = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 20 }] }, 'dir-1'), 'po');
  assert.equal(r.lines[0].taxCode, 'VST-M', 'UST81 on the item fills VST-M on the purchase line');
});

test('ek-use-vat-direction: an explicit sales code on a PO line is refused tax_code_wrong_direction, zero rows', () => {
  const s = seed('dir2');
  const before = [count(s.deps, 'purchase_order', s.workspaceId), count(s.deps, 'po_line', s.workspaceId)];
  const r = po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20, taxCode: 'UST81' }] }, 'dir2-1');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'tax_code_wrong_direction');
  assert.deepEqual([count(s.deps, 'purchase_order', s.workspaceId), count(s.deps, 'po_line', s.workspaceId)], before, 'zero rows written');
  const zero = po(s, { supplierContactId: s.domestic, lines: [{ description: 'Export', qty: 1, unitPriceRappen: 20, taxCode: 'EXPORT0' }] }, 'dir2-2');
  assert.equal(zero.error, 'tax_code_wrong_direction', 'a zero-rated sales code is a sales code too');
});

test('ek-use-vat-required: a free-text line without a code is refused in a registered book; an explicit none is kept as none', () => {
  const s = seed('req');
  const before = count(s.deps, 'po_line', s.workspaceId);
  const r = po(s, { supplierContactId: s.domestic, lines: [{ description: 'Montage', qty: 1, unitPriceRappen: 50000 }] }, 'req-1');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'tax_code_required');
  assert.equal(count(s.deps, 'po_line', s.workspaceId), before, 'zero rows written');
  const none = must(po(s, { supplierContactId: s.domestic, lines: [{ description: 'Gebühr', qty: 1, unitPriceRappen: 1000, taxCode: 'none' }] }, 'req-2'), 'none');
  assert.equal(none.lines[0].taxCode, 'none', 'a deliberate keine MWST is stored as none, never as NULL');
  // Not registered: today's behaviour (nothing refused, nothing filled).
  const u = seed('req-u', { registered: false });
  const free = must(po(u, { supplierContactId: u.domestic, lines: [{ description: 'Montage', qty: 1, unitPriceRappen: 50000 }] }, 'req-3'), 'unregistered');
  assert.equal(free.lines[0].taxCode, null);
});

test('ek-use-vat-required: items.purchase_line.fill none needs the code stated on an item line', () => {
  const s = seed('fill');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'items.purchase_line.fill', value: 'none', idempotencyKey: 'fill-set' }), 'settings_set');
  const r = po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'fill-1');
  assert.equal(r.error, 'tax_code_required');
});

test('ek-ch-import-goods and ek-ch-bezugsteuer (e13): goods from abroad take none, services BEZUG; off keeps the input code', () => {
  const s = seed('abroad');
  const goods = must(po(s, { supplierContactId: s.foreign, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'ab-1'), 'goods');
  assert.equal(goods.lines[0].taxCode, 'none', 'no Swiss VAT on goods from abroad; the Einfuhrsteuer comes on its own document');
  const services = must(po(s, { supplierContactId: s.foreign, lines: [{ itemId: s.service, qty: 1, unitPriceRappen: 10000 }] }, 'ab-2'), 'services');
  assert.equal(services.lines[0].taxCode, 'BEZUG');
  // A supplier WITH a Swiss MWST number is domestic even with a foreign address (DDP, an Unterstellungserklärung).
  s.deps.store.db.prepare("UPDATE contact SET vat_number = 'CHE-987.654.321 MWST' WHERE workspace_id = ? AND id = ?").run(s.workspaceId, s.foreign);
  const registeredAbroad = must(po(s, { supplierContactId: s.foreign, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'ab-3'), 'ch number');
  assert.equal(registeredAbroad.lines[0].taxCode, 'VST-M');
  // The U3 pin keeps an existing book at off.
  s.deps.store.db.prepare('UPDATE contact SET vat_number = NULL WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.foreign);
  s.deps.store.db.prepare("DELETE FROM workspace_setting WHERE workspace_id = ? AND key = 'purchasing.reverse_charge_default'").run(s.workspaceId);
  assert.ok(pinPoD236Defaults(s.deps.store.db) >= 1, 'the pin wrote a row');
  assert.equal(pinPoD236Defaults(s.deps.store.db), 0, 'the pin is idempotent');
  const pinned = must(po(s, { supplierContactId: s.foreign, lines: [{ itemId: s.service, qty: 1, unitPriceRappen: 10000 }] }, 'ab-4'), 'pinned');
  assert.equal(pinned.lines[0].taxCode, 'VST-M', 'off: the ordinary input code');
});

test('ek-use-amd-vat: an added amendment line gets its code through the chokepoint; a change keeps or checks it', () => {
  const s = seed('amdvat');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 20 }] }, 'av-po'), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'av-send' }), 'send');
  const lineId = p.lines[0].id;
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, reason: 'Nachtrag', idempotencyKey: 'av-st' }), 'start');
  // A wrong-direction code on a change is refused, zero amendment lines.
  const wrong = call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: lineId, taxCode: 'UST81' }], idempotencyKey: 'av-u0' });
  assert.equal(wrong.error, 'tax_code_wrong_direction');
  assert.equal(count(s.deps, 'po_amendment_line', s.workspaceId), 0);
  // A free-text add without a code is refused (registered book).
  const missing = call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'add', description: 'Fracht', qty: 1, unitPriceRappen: 2500 }], idempotencyKey: 'av-u1' });
  assert.equal(missing.error, 'tax_code_required');
  must(call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [
    { op: 'change', poLineId: lineId, qty: 12 },
    { op: 'add', itemId: s.product, qty: 5, unitPriceRappen: 30 },
  ], idempotencyKey: 'av-u2' }), 'update');
  must(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'av-ap' }), 'apply');
  const after = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: p.poId });
  assert.equal(after.lines.length, 2);
  for (const l of after.lines) assert.equal(l.taxCode, 'VST-M', 'no line leaves an amendment without its code');
});

// --- money ------------------------------------------------------------------------------------------------------

test('ek-ch-unit-precision (e15): 10000 pieces at 0.0465 are 465.00, rounded once on the line amount', () => {
  assert.equal(lineTotalRappen(10_000_000, 46_500), 46_500, 'the pure math');
  const s = seed('micro');
  const r = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10000, unitPriceMicro: 46_500, taxCode: 'VST-M' }] }, 'mi-1'), 'po');
  assert.equal(r.lines[0].lineTotalRappen, 46_500);
  assert.equal(r.po.totalRappen, 46_500, 'CHF 465.00, not 500.00');
  assert.equal(r.po.totalBaseRappen, 46_500);
  assert.equal(r.lines[0].unitPriceMicro, 46_500);
  // A price per 100 pieces (Preiseinheit): CHF 4.65 per 100 is the same money.
  const per100 = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10000, unitPriceRappen: 465, priceUnit: 100, taxCode: 'VST-M' }] }, 'mi-2'), 'per 100');
  assert.equal(per100.po.totalRappen, 46_500);
  // A decimal quantity on a non-stock line (2.5 h of a service).
  const dec = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.service, qty: 2.5, unitPriceRappen: 12000 }] }, 'mi-3'), 'decimal');
  assert.equal(dec.lines[0].qtyMilli, 2500);
  assert.equal(dec.po.totalRappen, 30000);
  // A fractional quantity on a STOCK line waits for the receipt in thousandths.
  s.deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.product);
  const frac = po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 0.5, unitPriceRappen: 20 }] }, 'mi-4');
  assert.equal(frac.error, 'invalid_qty');
});

test('ek-price-currency (e7) and ek-po-currency-edit: a EUR supplier price fills a EUR order; a CHF order converts; a currency edit is written', () => {
  const s = seed('cur');
  must(call(s.deps, 'record_exchange_rate', { workspaceId: s.workspaceId, baseCurrency: 'EUR', rate: '0.94', asOf: '2026-07-15', idempotencyKey: 'cur-fx' }), 'fx');
  must(call(s.deps, 'supplier_price_upsert', { workspaceId: s.workspaceId, supplierContactId: s.domestic, itemId: s.product, priceRappen: 1250, currency: 'EUR', validFrom: '2026-01-01', supplierSku: 'SM-4', idempotencyKey: 'cur-sp' }), 'price');
  s.deps.store.db.prepare("UPDATE contact SET default_currency = 'EUR' WHERE workspace_id = ? AND id = ?").run(s.workspaceId, s.domestic);
  const eur = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 2 }] }, 'cur-1'), 'eur');
  assert.equal(eur.po.currency, 'EUR', 'the order takes the supplier currency');
  assert.equal(eur.lines[0].unitPriceRappen, 1250, 'EUR 12.50');
  assert.equal(eur.lines[0].supplierSku, 'SM-4', 'ek-line-sku: the supplier article number');
  assert.equal(eur.po.totalBaseRappen, 2350, 'EUR 25.00 at 0.94');
  const chf = must(po(s, { supplierContactId: s.domestic, currency: 'CHF', lines: [{ itemId: s.product, qty: 2 }] }, 'cur-2'), 'chf');
  assert.equal(chf.lines[0].unitPriceRappen, 1175, 'EUR 12.50 converted at 0.94 is CHF 11.75, never CHF 12.50');
  // ek-po-currency-edit: changing a draft's currency changes it.
  const edited = must(po(s, { poId: chf.poId, currency: 'EUR' }, 'cur-3'), 'edit');
  assert.equal(edited.po.currency, 'EUR');
  assert.equal(edited.lines[0].unitPriceRappen, 1250, 'the lines convert to the new currency');
  // refuse: a difference is currency_mismatch, zero rows.
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.price_currency', value: 'refuse', idempotencyKey: 'cur-set' }), 'set');
  const before = count(s.deps, 'purchase_order', s.workspaceId);
  const refused = po(s, { supplierContactId: s.domestic, currency: 'CHF', lines: [{ itemId: s.product, qty: 1 }] }, 'cur-4');
  assert.equal(refused.error, 'currency_mismatch');
  assert.equal(count(s.deps, 'purchase_order', s.workspaceId), before);
});

test('ek-amd-fx: an amendment converts at the order rate by default, today re-rates the whole order', () => {
  const s = seed('amdfx');
  must(call(s.deps, 'record_exchange_rate', { workspaceId: s.workspaceId, baseCurrency: 'EUR', rate: '0.90', asOf: '2026-07-15', idempotencyKey: 'afx-1' }), 'fx1');
  const p = must(po(s, { supplierContactId: s.domestic, currency: 'EUR', lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 1000 }] }, 'afx-po'), 'po');
  assert.equal(p.po.totalBaseRappen, 9000);
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'afx-send' }), 'send');
  must(call(s.deps, 'record_exchange_rate', { workspaceId: s.workspaceId, baseCurrency: 'EUR', rate: '1.00', asOf: '2026-07-16', idempotencyKey: 'afx-2' }), 'fx2');
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'afx-st' }), 'start');
  must(call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: p.lines[0].id, qty: 20 }], idempotencyKey: 'afx-u' }), 'update');
  const applied = must(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'afx-ap' }), 'apply');
  assert.equal(applied.fxRate, p.po.fxRate, 'the rate used is the order rate, and it is stated');
  const after = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: p.poId });
  assert.equal(after.po.totalBaseRappen, 18000, 'EUR 200 at the order rate 0.90, not at today 1.00');
});

test('ek-amd-status: an amendment down to what arrived marks the order received', () => {
  const s = seed('amdst');
  s.deps.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.product);
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 20 }] }, 'st-po'), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'st-send' }), 'send');
  must(call(s.deps, 'receipt_record', { workspaceId: s.workspaceId, poId: p.poId, locationId: s.location, lines: [{ poLineId: p.lines[0].id, qty: 4 }], idempotencyKey: 'st-r' }), 'receipt');
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'st-st' }), 'start');
  must(call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: p.lines[0].id, qty: 4 }], idempotencyKey: 'st-u' }), 'update');
  const applied = must(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'st-ap' }), 'apply');
  assert.equal(applied.status, 'received');
  assert.equal(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: p.poId }).po.status, 'received');
});

test('ek-amd-stuck: po_amendment_list finds the open amendment again; po_amendment_start answers amendment_in_progress', () => {
  const s = seed('stuck');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 20 }] }, 'sk-po'), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'sk-send' }), 'send');
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, reason: 'Termin', idempotencyKey: 'sk-st' }), 'start');
  assert.equal(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'sk-st2' }).error, 'amendment_in_progress');
  const listed = must(call(s.deps, 'po_amendment_list', { workspaceId: s.workspaceId, poId: p.poId }), 'list');
  assert.equal(listed.openAmendmentId, a.amendment.id);
  assert.equal(listed.amendments[0].reason, 'Termin');
  // ek-amd-reason: a reject without words keeps the reason.
  must(call(s.deps, 'po_amendment_reject', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'sk-rj' }), 'reject');
  assert.equal(call(s.deps, 'po_amendment_list', { workspaceId: s.workspaceId, poId: p.poId }).amendments[0].reason, 'Termin');
});

test('ek-amd-approval: a change at or above the threshold applies only from pending_approval', () => {
  const s = seed('amdapp');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.amendment_approval_rappen', value: 1000, idempotencyKey: 'aa-set' }), 'set');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 200 }] }, 'aa-po'), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'aa-send' }), 'send');
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'aa-st' }), 'start');
  must(call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: p.lines[0].id, qty: 20 }], idempotencyKey: 'aa-u' }), 'update');
  const versions = count(s.deps, 'po_version', s.workspaceId);
  const direct = call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'aa-ap0' });
  assert.equal(direct.error, 'approval_required');
  assert.equal(count(s.deps, 'po_version', s.workspaceId), versions, 'zero versions minted');
  must(call(s.deps, 'po_amendment_submit', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'aa-sub' }), 'submit');
  must(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId: a.amendment.id, idempotencyKey: 'aa-ap1' }), 'apply after submit');
});

// --- header, send, list --------------------------------------------------------------------------------------

test('ek-po-note and the header members: set, keep on a header-only edit, clear with null', () => {
  const s = seed('note');
  const p = must(po(s, { supplierContactId: s.domestic, note: 'Rampe 3', incoterm: 'dap', incotermPlace: 'Bern', expectedOn: '2026-08-01', supplierReference: 'AB-77', lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'no-1'), 'po');
  assert.equal(p.po.note, 'Rampe 3');
  assert.equal(p.po.incoterm, 'DAP');
  assert.equal(p.po.expectedOn, '2026-08-01');
  const kept = must(po(s, { poId: p.poId, shipVia: 'Post' }, 'no-2'), 'header only');
  assert.equal(kept.po.note, 'Rampe 3', 'absent keeps');
  assert.equal(kept.lines.length, 1, 'absent lines keep the lines');
  assert.equal(kept.po.expectedOn, '2026-08-01', 'a typed date stays');
  const cleared = must(po(s, { poId: p.poId, note: null }, 'no-3'), 'clear');
  assert.equal(cleared.po.note, null, 'null clears the note');
  assert.equal(po(s, { poId: p.poId, incoterm: 'XYZ' }, 'no-4').error, 'invalid_input');
});

test('ek-send-pdf: po_send renders and files ONE PDF in E00, linked to the order; a replay files nothing more', () => {
  const s = seed('pdf');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 3, unitPriceRappen: 20 }] }, 'pdf-po'), 'po');
  const sent = must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'pdf-send' }), 'send');
  assert.equal(sent.transmitted, false, 'P8: nothing is mailed');
  assert.equal(typeof sent.fileId, 'string');
  const files = s.deps.store.db.prepare("SELECT id, mime FROM stored_file WHERE workspace_id = ? AND entity_kind = 'po' AND entity_id = ?").all(s.workspaceId, p.poId);
  assert.equal(files.length, 1);
  assert.equal(files[0].mime, 'application/pdf');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'pdf-send' }), 'replay');
  assert.equal(s.deps.store.db.prepare("SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ? AND entity_kind = 'po'").get(s.workspaceId).n, 1, 'idempotent');
  const rendered = must(call(s.deps, 'po_render', { workspaceId: s.workspaceId, poId: p.poId }), 'render');
  assert.match(Buffer.from(rendered.contentBase64, 'base64').toString('latin1'), /^%PDF-1\.4/);
});

test('ek-po-approval: an order at the threshold waits for approval before it can be sent', () => {
  const s = seed('appr');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.approval_threshold_rappen', value: 100000, idempotencyKey: 'ap-set' }), 'set');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 200000 }] }, 'ap-po'), 'po');
  const refused = call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'ap-s0' });
  assert.equal(refused.error, 'approval_required');
  assert.equal(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: p.poId }).po.status, 'draft');
  must(call(s.deps, 'po_submit', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'ap-sub' }), 'submit');
  must(call(s.deps, 'po_approve', { workspaceId: s.workspaceId, poId: p.poId, decision: 'approve', idempotencyKey: 'ap-ok' }), 'approve');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'ap-s1' }), 'send after approval');
});

test('ek-list-filters, ek-po-billing, ek-po-totals: server filters and derived states on po_list', () => {
  const s = seed('list');
  const a = must(po(s, { supplierContactId: s.domestic, orderDate: '2026-07-01', expectedOn: '2026-07-05', lines: [{ itemId: s.product, qty: 10, unitPriceRappen: 1000 }] }, 'li-1'), 'a');
  must(po(s, { supplierContactId: s.foreign, orderDate: '2026-07-15', lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'li-2'), 'b');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: a.poId, idempotencyKey: 'li-send' }), 'send');
  const ranged = must(call(s.deps, 'po_list', { workspaceId: s.workspaceId, from: '2026-07-10', to: '2026-07-31' }), 'range');
  assert.equal(ranged.pos.length, 1);
  const overdue = must(call(s.deps, 'po_list', { workspaceId: s.workspaceId, overdue: true }), 'overdue');
  assert.deepEqual(overdue.pos.map((p) => p.id), [a.poId]);
  assert.equal(overdue.pos[0].billingStatus, 'nothing_to_bill');
  assert.equal(overdue.pos[0].vatRappen, 810, 'expected Vorsteuer 8.1 % of CHF 100.00');
  assert.equal(overdue.pos[0].grossRappen, 10810);
  const searched = must(call(s.deps, 'po_list', { workspaceId: s.workspaceId, q: 'werkzeug' }), 'q');
  assert.equal(searched.pos.length, 1);
});

test('ek-list-duplicate, ek-list-delete (off by default), ek-po-reopen (off by default), ek-po-confirm-record', () => {
  const s = seed('dup');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 2, unitPriceRappen: 20 }] }, 'du-po'), 'po');
  const copy = must(call(s.deps, 'po_duplicate', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'du-1' }), 'duplicate');
  assert.notEqual(copy.poId, p.poId);
  assert.equal(copy.po.status, 'draft');
  assert.equal(call(s.deps, 'po_delete', { workspaceId: s.workspaceId, poId: copy.poId, idempotencyKey: 'du-d0' }).error, 'setting_off');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.allow_delete_draft', value: true, idempotencyKey: 'du-set' }), 'set');
  must(call(s.deps, 'po_delete', { workspaceId: s.workspaceId, poId: copy.poId, idempotencyKey: 'du-d1' }), 'delete');
  assert.equal(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: copy.poId }).error, 'not_found');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'du-send' }), 'send');
  assert.equal(call(s.deps, 'po_delete', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'du-d2' }).error, 'invalid_transition', 'a sent order is never deleted');
  const confirmed = must(call(s.deps, 'po_confirm_record', { workspaceId: s.workspaceId, poId: p.poId, supplierReference: 'AB-1', confirmedDeliveryOn: '2026-08-10', idempotencyKey: 'du-c' }), 'confirm');
  assert.equal(confirmed.po.supplierReference, 'AB-1');
  assert.equal(confirmed.po.status, 'sent', 'a confirmation is never a status');
  must(call(s.deps, 'po_close_short', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'du-cs' }), 'close');
  assert.equal(call(s.deps, 'po_reopen', { workspaceId: s.workspaceId, poId: p.poId, reason: 'Nachlieferung', idempotencyKey: 'du-r0' }).error, 'setting_off');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.allow_reopen', value: true, idempotencyKey: 'du-set2' }), 'set');
  const reopened = must(call(s.deps, 'po_reopen', { workspaceId: s.workspaceId, poId: p.poId, reason: 'Nachlieferung', idempotencyKey: 'du-r1' }), 'reopen');
  assert.equal(reopened.po.status, 'sent');
});

test('ek-send-reminder: po_overdue_scan reports one overdue order once per expected date (po.overdue), only when on', () => {
  const s = seed('over');
  const p = must(po(s, { supplierContactId: s.domestic, expectedOn: '2026-07-01', lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'ov-po'), 'po');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: p.poId, idempotencyKey: 'ov-send' }), 'send');
  const off = must(call(s.deps, 'po_overdue_scan', { workspaceId: s.workspaceId, idempotencyKey: 'ov-0' }), 'scan off');
  assert.equal(off.overdue.length, 1);
  assert.equal(off.overduePoId, null, 'off: no event');
  must(call(s.deps, 'settings_set', { workspaceId: s.workspaceId, key: 'purchasing.overdue_event', value: true, idempotencyKey: 'ov-set' }), 'set');
  assert.equal(must(call(s.deps, 'po_overdue_scan', { workspaceId: s.workspaceId, idempotencyKey: 'ov-1' }), 'scan').overduePoId, p.poId);
  assert.equal(must(call(s.deps, 'po_overdue_scan', { workspaceId: s.workspaceId, idempotencyKey: 'ov-2' }), 'scan again').overduePoId, null, 'once per expected date');
});

test('ek-po-number: a new book numbers BE-YYYY-NNNN; the U3 pin keeps an existing book at PO-0001', () => {
  const s = seed('num');
  const a = must(po(s, { supplierContactId: s.domestic, orderDate: '2026-07-01', lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'nu-1'), 'a');
  assert.equal(a.po.number, 'BE-2026-0001');
  const b = must(po(s, { supplierContactId: s.domestic, orderDate: '2026-07-02', lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'nu-2'), 'b');
  assert.equal(b.po.number, 'BE-2026-0002');
  pinPoD236Defaults(s.deps.store.db);
  s.deps.store.db.prepare("UPDATE workspace_setting SET value_json = '\"count\"' WHERE workspace_id = ? AND key = 'purchasing.number_scheme'").run(s.workspaceId);
  const c = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 1, unitPriceRappen: 20 }] }, 'nu-3'), 'c');
  assert.equal(c.po.number, 'PO-0003');
});

test('generation 29 backfill: an existing line reads exactly as before, and the step is idempotent', () => {
  const s = seed('bf');
  const p = must(po(s, { supplierContactId: s.domestic, lines: [{ itemId: s.product, qty: 7, unitPriceRappen: 333 }] }, 'bf-po'), 'po');
  s.deps.store.db.prepare('UPDATE po_line SET unit_price_micro = NULL, qty_milli = NULL, line_total_rappen = NULL, line_total_base_rappen = NULL WHERE workspace_id = ?').run(s.workspaceId);
  backfillPoD236(s.deps.store.db);
  backfillPoD236(s.deps.store.db);
  const l = s.deps.store.db.prepare('SELECT * FROM po_line WHERE workspace_id = ? AND po_id = ?').get(s.workspaceId, p.poId);
  assert.equal(l.unit_price_micro, 3_330_000);
  assert.equal(l.qty_milli, 7000);
  assert.equal(l.line_total_rappen, 7 * 333);
});
