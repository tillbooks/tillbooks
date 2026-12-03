/**
 * D236 Einkauf (critic 25.11.2026, area 06), asserted to BITE:
 *
 *  1. A received quantity already on a draft or posted bill drafted from the order is RESERVED (`po_bill_link.reserved`),
 *     so a second `po_bill_draft` cannot bill it again, from the order or from the same receipt. A voided bill gives
 *     its quantity back. The match and the pay gate read the same reserved-aware open quantity.
 *  2. A sub-Rappen unit price (`unit_price_micro`) values the receipt and the match from the line totals, rounded once,
 *     never from the whole-Rappen `unit_price_rappen` / `unit_price_base_rappen`.
 *  3. `purchasing.bill_fx_rate`: a bill drafted from a foreign order takes the bill-date rate (default `bill_date`), or
 *     the order's rate under `order_rate`.
 *
 * All fixtures are synthetic (invented names, no real book).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { matchPayGate } from '../../dist/core/procurement/index.js';

/** @param {any} deps @param {string} name @param {Record<string, unknown>} input */
const call = (deps, name, input) => getAction(name).run(deps, input);
/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}
/** @param {any} deps @param {string} ws @param {string} key @param {unknown} value */
function setSetting(deps, ws, key, value) {
  deps.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, '2026-11-25T00:00:00.000Z', 'test') ON CONFLICT (workspace_id, key) DO UPDATE SET value_json = excluded.value_json")
    .run(ws, key, JSON.stringify(value));
}

/** @param {string} key */
function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf AG', `rsv-${key}`);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: `${key}-v` }), 'contact').contact.id;
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Schraube', defaultUnitPriceMinor: 500, idempotencyKey: `${key}-i` }), 'item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'loc').location.id;
  return { deps, workspaceId, accId, vendor, item, location };
}

/** @param {any} s @param {string} key @param {Record<string, unknown>[]} lines @param {Record<string, unknown>} extra */
function sentPo(s, key, lines, extra = {}) {
  const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines, idempotencyKey: `${key}-po`, ...extra }), 'po_upsert');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${key}-send` }), 'send');
  return { poId: po.poId, lines: call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: po.poId }).lines };
}

/** @param {any} s @param {string} key @param {string} poId @param {string} at @param {{ poLineId: string, qty: number }[]} lines */
function receipt(s, key, poId, at, lines) {
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId, receivedAt: at, defaultLocationId: s.location, idempotencyKey: `${key}-gc` }), 'gr').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: lines.map((l) => ({ op: 'add', ...l })), idempotencyKey: `${key}-gl` }), 'grl');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: `${key}-gp` }), 'grp');
  return gr.id;
}

/** @param {any} s @param {string} key @param {Record<string, unknown>} extra */
const draft = (s, key, extra) => call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, billDate: '2026-03-06', expenseAccountId: s.accId('4000'), idempotencyKey: key, ...extra });
/** @param {any} s @param {string} billId @param {string} key */
const post = (s, billId, key) => must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: billId, idempotencyKey: key }), `post ${key}`);

test('finding 1: a received quantity on a posted bill drafted from the order is not drafted again', () => {
  const s = seed('dbl');
  const p = sentPo(s, 'dbl', [{ itemId: s.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }]);
  receipt(s, 'dbl-r', p.poId, '2026-03-02', [{ poLineId: p.lines[0].id, qty: 10 }]);
  const a = must(draft(s, 'dbl-a', { poId: p.poId }), 'draft a');
  assert.equal(a.bills[0].netMinor, 10000);
  post(s, a.bills[0].vendorBillId, 'dbl-pa');

  const b = draft(s, 'dbl-b', { poId: p.poId, billDate: '2026-03-07' });
  assert.equal(b.ok, false, `a second draft must be refused, got ${JSON.stringify(b)}`);
  assert.equal(b.error, 'nothing_received');
  const posted = s.deps.store.db.prepare("SELECT COUNT(*) AS n FROM vendor_bill WHERE workspace_id = ? AND status IN ('draft', 'posted')").get(s.workspaceId);
  assert.equal(posted.n, 1, 'one bill for 10 units, not two');

  // A manual bill for the same goods finds nothing open while the drafted one holds it.
  const x = must(call(s.deps, 'create_vendor_bill', { workspaceId: s.workspaceId, vendorId: s.vendor, billDate: '2026-03-08', amountMinor: 10000, amountIsGross: false, taxCode: 'VST-M', expenseAccountId: s.accId('4000'), idempotencyKey: 'dbl-x' }), 'manual').vendorBillId;
  const ev = must(call(s.deps, 'match_three_way_evaluate', { workspaceId: s.workspaceId, billId: x, poId: p.poId }), 'eval x').evaluation;
  assert.equal(ev.status, 'nothing_received', 'the goods are reserved by the drafted bill');

  // The drafted bill itself still matches its own quantity, and the match takes over the reservation.
  const own = must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: a.bills[0].vendorBillId, idempotencyKey: 'dbl-m' }), 'match a');
  assert.equal(own.match.status, 'matched');
  assert.equal(s.deps.store.db.prepare('SELECT billed_qty FROM po_line WHERE workspace_id = ?').get(s.workspaceId).billed_qty, 10);
  assert.equal(draft(s, 'dbl-c', { poId: p.poId }).ok, false, 'the order is fully billed (and closed)');
});

test('finding 1: the same receipt is not drafted twice; another receipt of the order is; a void gives the quantity back', () => {
  const s = seed('rcp');
  const p = sentPo(s, 'rcp', [{ itemId: s.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }]);
  const r1 = receipt(s, 'rcp-1', p.poId, '2026-03-02', [{ poLineId: p.lines[0].id, qty: 5 }]);
  const r2 = receipt(s, 'rcp-2', p.poId, '2026-03-03', [{ poLineId: p.lines[0].id, qty: 5 }]);
  const a = must(draft(s, 'rcp-a', { receiptIds: [r1] }), 'draft r1');
  assert.equal(a.bills[0].netMinor, 5000);
  const again = draft(s, 'rcp-b', { receiptIds: [r1] });
  assert.equal(again.error, 'nothing_received', `r1 is on a draft already: ${JSON.stringify(again)}`);
  const c = must(draft(s, 'rcp-c', { receiptIds: [r2] }), 'draft r2');
  assert.equal(c.bills[0].netMinor, 5000, 'the second receipt is still open');
  assert.equal(draft(s, 'rcp-d', { poId: p.poId }).error, 'nothing_received', 'both receipts are on drafts');

  // The pay gate of a drafted bill reads its own quantity as open, never the other draft's.
  assert.equal(matchPayGate(s.deps.store.db, s.workspaceId, a.bills[0].vendorBillId).mark, 'in_tolerance');

  must(call(s.deps, 'void_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: a.bills[0].vendorBillId, reason: 'falsch erfasst', idempotencyKey: 'rcp-void' }), 'void');
  const e = must(draft(s, 'rcp-e', { receiptIds: [r1] }), 'draft r1 again after the void');
  assert.equal(e.bills[0].netMinor, 5000);
});

test('finding 1: a bill linked to an order whose goods another bill holds is a variance on the pay gate', () => {
  const s = seed('gate');
  const p = sentPo(s, 'gate', [{ itemId: s.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }]);
  receipt(s, 'gate-r', p.poId, '2026-03-02', [{ poLineId: p.lines[0].id, qty: 10 }]);
  const a = must(draft(s, 'gate-a', { poId: p.poId }), 'draft a');
  post(s, a.bills[0].vendorBillId, 'gate-pa');
  // A second bill tied to the same order (a link written before the reservation existed, the probe's double bill).
  const x = must(call(s.deps, 'create_vendor_bill', { workspaceId: s.workspaceId, vendorId: s.vendor, billDate: '2026-03-08', amountMinor: 10000, amountIsGross: false, taxCode: 'VST-M', expenseAccountId: s.accId('4000'), idempotencyKey: 'gate-x' }), 'manual').vendorBillId;
  s.deps.store.db
    .prepare("INSERT INTO po_bill_link (workspace_id, bill_id, po_id, receipt_ids, po_line_ids, source, created_by, created_at) VALUES (?, ?, ?, '[]', '[]', 'draft_from_po', 'studio', '2026-03-08T00:00:00.000Z')")
    .run(s.workspaceId, x, p.poId);
  post(s, x, 'gate-px');
  assert.equal(matchPayGate(s.deps.store.db, s.workspaceId, x).mark, 'variance', 'the goods are already on the first bill');
  assert.equal(matchPayGate(s.deps.store.db, s.workspaceId, a.bills[0].vendorBillId).mark, 'in_tolerance');
  setSetting(s.deps, s.workspaceId, 'purchasing.match_pay_gate', 'hold');
  assert.equal(matchPayGate(s.deps.store.db, s.workspaceId, x).hold, true, 'hold keeps the duplicate from being paid');
});

test('finding 2: a sub-Rappen unit price values the receipt and the match from the line total', () => {
  for (const basis of ['order', 'receipt']) {
    const s = seed(`mic-${basis}`);
    setSetting(s.deps, s.workspaceId, 'purchasing.match_price_basis', basis);
    // 10'000 pieces at CHF 0.1235 = CHF 1'235.00 (the whole-Rappen unit would make it CHF 1'200.00).
    const p = sentPo(s, `mic-${basis}`, [{ itemId: s.item, qty: 10000, unitPriceMicro: 123_500, taxCode: 'VST-M' }]);
    const line = s.deps.store.db.prepare('SELECT id, line_total_rappen, line_total_base_rappen FROM po_line WHERE workspace_id = ?').get(s.workspaceId);
    assert.equal(line.line_total_base_rappen, 123500);
    const grId = receipt(s, `mic-${basis}-r`, p.poId, '2026-03-02', [{ poLineId: line.id, qty: 10000 }]);
    const grl = s.deps.store.db.prepare('SELECT value_rappen FROM goods_receipt_doc_line WHERE workspace_id = ?').get(s.workspaceId);
    assert.equal(grl.value_rappen, 123500, `${basis}: the receipt is worth the line total`);
    const got = must(call(s.deps, 'goods_receipt_preview', { workspaceId: s.workspaceId, grId }), 'preview');
    assert.equal(got.valueRappen, 123500, `${basis}: the receipt preview value`);

    const d = must(draft(s, `mic-${basis}-d`, { poId: p.poId }), 'draft');
    assert.equal(d.bills[0].netMinor, 123500);
    const m = call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: d.bills[0].vendorBillId, idempotencyKey: `mic-${basis}-m` });
    assert.equal(m.ok, true, `${basis}: the correct bill matches: ${JSON.stringify(m).slice(0, 300)}`);
    assert.equal(m.match.totalExpectedRappen, 123500);
    assert.equal(m.match.valueVarianceMinor, 0);
  }
});

test('finding 3: purchasing.bill_fx_rate, the bill-date rate by default, the order rate under order_rate', () => {
  for (const mode of ['bill_date', 'order_rate']) {
    const s = seed(`fx-${mode}`);
    if (mode !== 'bill_date') setSetting(s.deps, s.workspaceId, 'purchasing.bill_fx_rate', mode);
    must(call(s.deps, 'record_exchange_rate', { workspaceId: s.workspaceId, baseCurrency: 'EUR', rate: '0.9500', asOf: '2026-07-16', idempotencyKey: 'fx-1' }), 'rate order day');
    must(call(s.deps, 'record_exchange_rate', { workspaceId: s.workspaceId, baseCurrency: 'EUR', rate: '0.9000', asOf: '2026-08-20', idempotencyKey: 'fx-2' }), 'rate bill day');
    const p = sentPo(s, `fx-${mode}`, [{ itemId: s.item, qty: 10, unitPriceRappen: 10000, taxCode: 'VST-M' }], { currency: 'EUR' });
    receipt(s, `fx-${mode}-r`, p.poId, '2026-08-20', [{ poLineId: p.lines[0].id, qty: 10 }]);
    const d = must(draft(s, `fx-${mode}-d`, { poId: p.poId, billDate: '2026-08-20' }), 'draft');
    const billId = d.bills[0].vendorBillId;
    post(s, billId, `fx-${mode}-p`);
    const row = s.deps.store.db.prepare('SELECT fx_rate, base_net_minor FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(s.workspaceId, billId);
    if (mode === 'bill_date') {
      assert.equal(Number(row.fx_rate), 0.9, 'the bill posts at the bill-date rate');
      assert.equal(row.base_net_minor, 90000);
    } else {
      assert.equal(Number(row.fx_rate), 0.95, 'order_rate keeps the order rate');
      assert.equal(row.base_net_minor, 95000);
    }
  }
});
