/**
 * D236 Einkauf, match slice: the supplier bill drafted from its order or its receipts (ek-use-bill-from-po,
 * ek-use-bill-supply-date, ek-use-bill-from-receipt) and the link both ways (ek-use-bill-link).
 *
 *  - one DRAFT A17 bill per VAT code (decision e5), net = open quantity at the order price, never posted;
 *  - the supply date is the receipts' delivery date; the project rides along when the lines share it;
 *  - from named receipts only what those receipts hold unbilled;
 *  - the draft knows its order and the order its drafts; the match finds the order through the link and, the
 *    bill being a draft, consumes only on post;
 *  - a replay drafts nothing new; a refusal writes zero rows; §H-TENANT is in the engine suite.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @param {any} deps @param {string} name @param {Record<string, unknown>} input */
const call = (deps, name, input) => getAction(name).run(deps, input);
/** @param {any} res @param {string} what */
function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}
/** @param {any} deps @param {string} table @param {string} ws */
const count = (deps, table, ws) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(ws).n;

/** @param {string} key */
function seed(key) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf AG', `d236b-${key}`);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: `${key}-v` }), 'contact').contact.id;
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Papier', defaultUnitPriceMinor: 500, idempotencyKey: `${key}-i` }), 'item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'location').location.id;
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  return { deps, workspaceId, accId, vendor, item, location };
}

/** A sent order with two lines of different VAT codes. @param {any} s @param {string} key */
function mixedPo(s, key) {
  const po = must(
    call(s.deps, 'po_upsert', {
      workspaceId: s.workspaceId,
      supplierContactId: s.vendor,
      lines: [
        { itemId: s.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' },
        { description: 'Fachbuch', qty: 2, unitPriceRappen: 4500, taxCode: 'VST-M26' },
      ],
      idempotencyKey: `${key}-po`,
    }),
    'po_upsert',
  );
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${key}-send` }), 'po_send');
  const lines = call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: po.poId }).lines;
  return { poId: po.poId, l1: lines[0].id, l2: lines[1].id };
}

/** An I02 receipt, posted. @param {any} s @param {string} key @param {string} poId @param {string} receivedAt @param {{ poLineId: string, qty: number }[]} lines */
function receipt(s, key, poId, receivedAt, lines) {
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId, receivedAt, defaultLocationId: s.location, idempotencyKey: `${key}-gc` }), 'gr create').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: lines.map((l) => ({ op: 'add', ...l })), idempotencyKey: `${key}-gl` }), 'gr lines');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: `${key}-gp` }), 'gr post');
  return gr.id;
}

test('ek-use-bill-from-po: one DRAFT per VAT code at the open value, dated by the delivery, linked both ways, replay-safe', () => {
  const s = seed('po');
  const p = mixedPo(s, 'po');
  receipt(s, 'r1', p.poId, '2026-03-02', [{ poLineId: p.l1, qty: 6 }, { poLineId: p.l2, qty: 2 }]);
  receipt(s, 'r2', p.poId, '2026-03-04', [{ poLineId: p.l1, qty: 4 }]);
  const journalBefore = count(s.deps, 'journal_entry', s.workspaceId);

  const res = must(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: p.poId, billDate: '2026-03-06', expenseAccountId: s.accId('4000'), idempotencyKey: 'po-d' }), 'po_bill_draft');
  assert.equal(res.bills.length, 2, 'two VAT codes, two drafts (decision e5)');
  const byCode = Object.fromEntries(res.bills.map((/** @type {any} */ b) => [b.taxCode, b]));
  assert.equal(byCode['VST-M'].netMinor, 10000, '10 received x CHF 10.00');
  assert.equal(byCode['VST-M26'].netMinor, 9000, '2 received x CHF 45.00');
  assert.equal(byCode['VST-M'].supplyDate, '2026-03-04', 'the supply date is the latest delivery');
  for (const b of res.bills) {
    const row = s.deps.store.db.prepare('SELECT status, contact_id, currency, net_minor, tax_code, supply_date, bill_date FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(s.workspaceId, b.vendorBillId);
    assert.deepEqual([row.status, row.contact_id, row.currency, row.net_minor, row.tax_code, row.supply_date, row.bill_date], ['draft', s.vendor, 'CHF', b.netMinor, b.taxCode, '2026-03-04', '2026-03-06']);
  }
  assert.equal(count(s.deps, 'journal_entry', s.workspaceId), journalBefore, 'a draft posts nothing');
  const poLines = s.deps.store.db.prepare('SELECT SUM(billed_qty) AS n FROM po_line WHERE workspace_id = ?').get(s.workspaceId).n;
  assert.equal(poLines, 0, 'drafting consumes nothing');

  // Replay: the same answer, no third bill.
  const again = must(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: p.poId, billDate: '2026-03-06', expenseAccountId: s.accId('4000'), idempotencyKey: 'po-d' }), 'replay');
  assert.deepEqual(again, res);
  assert.equal(count(s.deps, 'vendor_bill', s.workspaceId), 2);

  // The order knows its bills, each bill its order.
  const fromPo = must(call(s.deps, 'po_bill_links', { workspaceId: s.workspaceId, poId: p.poId }), 'links by po').links;
  assert.deepEqual(fromPo.map((/** @type {any} */ l) => l.billId).sort(), res.bills.map((/** @type {any} */ b) => b.vendorBillId).sort());
  const first = res.bills[0].vendorBillId;
  const fromBill = must(call(s.deps, 'po_bill_links', { workspaceId: s.workspaceId, billId: first }), 'links by bill').links;
  assert.deepEqual(fromBill.map((/** @type {any} */ l) => [l.poId, l.source]), [[p.poId, 'draft_from_po']]);

  // The match finds the order through the link; the bill is a draft, so it previews until it posts.
  const m = must(call(s.deps, 'match_three_way_create', { workspaceId: s.workspaceId, billId: byCode['VST-M'].vendorBillId, idempotencyKey: 'po-m', allowPartial: true }), 'match the draft');
  assert.equal(m.match.poId, p.poId);
  assert.equal(m.match.status, 'matched', 'the VST-M draft is matched against its own line, not the whole order');
  assert.deepEqual(m.evaluation.lines.map((/** @type {any} */ l) => l.poLineId), [p.l1]);
  assert.equal(m.evaluation.vat.status, 'ok');
  assert.equal(m.match.consumption, 'pending');
  // Posting the draft consumes its line only; the 2.6 % line stays open for its own bill.
  must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: byCode['VST-M'].vendorBillId, idempotencyKey: 'po-post' }), 'post');
  const billedNow = s.deps.store.db.prepare('SELECT id, billed_qty FROM po_line WHERE workspace_id = ? ORDER BY sort, id').all(s.workspaceId);
  assert.deepEqual(billedNow.map((/** @type {any} */ r) => r.billed_qty), [10, 0]);
});

test('ek-use-bill-from-receipt: drafting from one receipt bills only what that receipt holds', () => {
  const s = seed('rc');
  const p = mixedPo(s, 'rc');
  const r1 = receipt(s, 'r1', p.poId, '2026-03-02', [{ poLineId: p.l1, qty: 6 }]);
  receipt(s, 'r2', p.poId, '2026-03-05', [{ poLineId: p.l1, qty: 4 }, { poLineId: p.l2, qty: 1 }]);
  const res = must(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, receiptIds: [r1], expenseAccountId: s.accId('4000'), idempotencyKey: 'rc-d' }), 'from receipt');
  assert.equal(res.poId, p.poId, 'the order is taken from the receipt');
  assert.equal(res.bills.length, 1);
  assert.equal(res.bills[0].netMinor, 6000, 'only the 6 units of the first receipt');
  assert.equal(res.bills[0].supplyDate, '2026-03-02', 'dated by that receipt');
  const link = s.deps.store.db.prepare('SELECT receipt_ids, source FROM po_bill_link WHERE workspace_id = ?').get(s.workspaceId);
  assert.deepEqual([JSON.parse(link.receipt_ids), link.source], [[r1], 'draft_from_receipt']);
});

test('po_bill_draft refuses, writing zero rows: nothing open, an unsent order, a receipt of another order', () => {
  const s = seed('ref');
  const p = mixedPo(s, 'ref');
  const before = () => [count(s.deps, 'vendor_bill', s.workspaceId), count(s.deps, 'po_bill_link', s.workspaceId)];
  const zero = before();
  const nothing = call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: p.poId, expenseAccountId: s.accId('4000'), idempotencyKey: 'ref-1' });
  assert.equal(nothing.error, 'nothing_received');
  const draftPo = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, unitPriceRappen: 100 }], idempotencyKey: 'ref-po2' }), 'po2');
  assert.equal(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: draftPo.poId, idempotencyKey: 'ref-2' }).error, 'invalid_transition');
  const other = mixedPo(s, 'ref3');
  const r = receipt(s, 'ref3r', other.poId, '2026-03-02', [{ poLineId: other.l1, qty: 1 }]);
  assert.equal(call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId: p.poId, receiptIds: [r], idempotencyKey: 'ref-3' }).error, 'invalid_reference');
  assert.deepEqual(before(), zero, 'no bill and no link written by any refusal');
});
