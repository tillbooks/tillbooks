/**
 * D236 Einkauf, slice W3PO: the bill drafted from an order and the moments of `po_send`, asserted to BITE.
 *
 *  - ek-use-snapshot-vat / ek-use-bill-from-receipt: the draft takes each receipt line's FROZEN VAT code, so an
 *    amendment between two deliveries never re-codes the first; under `match_price_basis = receipt` it takes the
 *    receipt's frozen cost.
 *  - ek-po-terms: the order's own payment terms set the draft's due date.
 *  - ek-use-project: `purchasing.bill_project_split = split` drafts one bill per project, so each project gets its cost.
 *  - ek-use-price-learn / ek-use-item-cost: po_send learns the price and moves the item cost under their settings,
 *    and changes nothing under the defaults; on_bill follows when the linked bill POSTS.
 *
 * All fixtures are synthetic (invented names, no real book).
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
  const { workspaceId, accId } = mintWorkspace(deps, 'Einkauf W3 AG', `w3b-${key}`);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Muster Lieferant AG', idempotencyKey: `${key}-v` }), 'contact').contact.id;
  const customer = must(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Beispiel Bau AG', idempotencyKey: `${key}-c` }), 'contact').contact.id;
  const item = must(call(deps, 'create_item', { workspaceId, name: 'Papier', defaultUnitPriceMinor: 500, idempotencyKey: `${key}-i` }), 'item').item.id;
  const location = must(call(deps, 'stock_location_upsert', { workspaceId, name: 'Lager', idempotencyKey: `${key}-l` }), 'location').location.id;
  return { deps, workspaceId, accId, vendor, customer, item, location };
}

/** A person's stored workspace setting (the human-only money keys). @param {any} s @param {string} key @param {unknown} value */
function setting(s, key, value) {
  s.deps.store.db
    .prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, '2026-07-16T00:00:00.000Z', 'owner')")
    .run(s.workspaceId, key, JSON.stringify(value));
}

/** @param {any} s @param {string} key @param {Record<string, unknown>} input */
function sentPo(s, key, input) {
  const po = must(call(s.deps, 'po_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, idempotencyKey: `${key}-po`, ...input }), 'po_upsert');
  must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: po.poId, idempotencyKey: `${key}-send` }), 'po_send');
  return { poId: po.poId, lines: call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: po.poId }).lines };
}

/** @param {any} s @param {string} key @param {string} poId @param {string} receivedAt @param {{ poLineId: string, qty: number }[]} lines */
function receipt(s, key, poId, receivedAt, lines) {
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId, receivedAt, defaultLocationId: s.location, idempotencyKey: `${key}-gc` }), 'gr create').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: lines.map((l) => ({ op: 'add', ...l })), idempotencyKey: `${key}-gl` }), 'gr lines');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: `${key}-gp` }), 'gr post');
  return gr.id;
}

/** @param {any} s @param {string} poId @param {string} key @param {Record<string, unknown>} [extra] */
const draft = (s, poId, key, extra = {}) =>
  call(s.deps, 'po_bill_draft', { workspaceId: s.workspaceId, poId, billDate: '2026-03-10', expenseAccountId: s.accId('4000'), idempotencyKey: key, ...extra });

test('ek-use-snapshot-vat: an amendment between two deliveries leaves the first delivery on its frozen code', () => {
  const s = seed('snap');
  const p = sentPo(s, 'snap', { lines: [{ itemId: s.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }] });
  const lineId = p.lines[0].id;
  receipt(s, 'r1', p.poId, '2026-03-02', [{ poLineId: lineId, qty: 4 }]);
  // The code of the line changes between the deliveries (a reduced-rate article).
  const a = must(call(s.deps, 'po_amendment_start', { workspaceId: s.workspaceId, poId: p.poId, reason: 'Satz', idempotencyKey: 'snap-a' }), 'start').amendment;
  must(call(s.deps, 'po_amendment_update_lines', { workspaceId: s.workspaceId, amendmentId: a.id, changes: [{ op: 'change', poLineId: lineId, taxCode: 'VST-M26' }], idempotencyKey: 'snap-u' }), 'update');
  must(call(s.deps, 'po_amendment_apply', { workspaceId: s.workspaceId, amendmentId: a.id, idempotencyKey: 'snap-ap' }), 'apply');
  receipt(s, 'r2', p.poId, '2026-03-05', [{ poLineId: lineId, qty: 6 }]);

  const res = must(draft(s, p.poId, 'snap-d'), 'draft');
  const byCode = Object.fromEntries(res.bills.map((/** @type {any} */ b) => [b.taxCode, b.netMinor]));
  assert.deepEqual(byCode, { 'VST-M': 4000, 'VST-M26': 6000 }, 'the first 4 keep VST-M (frozen at receipt), the later 6 take VST-M26');
});

test('ek-use-bill-from-receipt: from one receipt, the draft takes that receipt\'s frozen code and (receipt basis) its cost', () => {
  const s = seed('rcpt');
  const p = sentPo(s, 'rcpt', { lines: [{ itemId: s.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }] });
  const lineId = p.lines[0].id;
  // The receipt froze a cost of CHF 9.50 by a per-call override (goods_receipts.cost_override = free).
  setting(s, 'goods_receipts.cost_override', 'free');
  const gr = must(call(s.deps, 'goods_receipt_create', { workspaceId: s.workspaceId, poId: p.poId, receivedAt: '2026-03-02', defaultLocationId: s.location, idempotencyKey: 'rc-gc' }), 'gc').goodsReceipt;
  must(call(s.deps, 'goods_receipt_upsert_lines', { workspaceId: s.workspaceId, grId: gr.id, ops: [{ op: 'add', poLineId: lineId, qty: 5, unitCostRappen: 950 }], idempotencyKey: 'rc-gl' }), 'gl');
  must(call(s.deps, 'goods_receipt_post', { workspaceId: s.workspaceId, grId: gr.id, idempotencyKey: 'rc-gp' }), 'gp');
  const orderBasis = must(draft(s, p.poId, 'rc-d1', { receiptIds: [gr.id] }), 'draft order basis');
  assert.equal(orderBasis.bills[0].netMinor, 5000, 'order basis (default): 5 x CHF 10.00, the price the match compares');
  // Under the receipt basis a second order of the same shape drafts at the frozen cost.
  const s2 = seed('rcpt2');
  setting(s2, 'goods_receipts.cost_override', 'free');
  setting(s2, 'purchasing.match_price_basis', 'receipt');
  const p2 = sentPo(s2, 'rcpt2', { lines: [{ itemId: s2.item, qty: 10, unitPriceRappen: 1000, taxCode: 'VST-M' }] });
  const gr2 = must(call(s2.deps, 'goods_receipt_create', { workspaceId: s2.workspaceId, poId: p2.poId, receivedAt: '2026-03-02', defaultLocationId: s2.location, idempotencyKey: 'rc2-gc' }), 'gc').goodsReceipt;
  must(call(s2.deps, 'goods_receipt_upsert_lines', { workspaceId: s2.workspaceId, grId: gr2.id, ops: [{ op: 'add', poLineId: p2.lines[0].id, qty: 5, unitCostRappen: 950 }], idempotencyKey: 'rc2-gl' }), 'gl');
  must(call(s2.deps, 'goods_receipt_post', { workspaceId: s2.workspaceId, grId: gr2.id, idempotencyKey: 'rc2-gp' }), 'gp');
  const receiptBasis = must(draft(s2, p2.poId, 'rc2-d', { receiptIds: [gr2.id] }), 'draft receipt basis');
  assert.equal(receiptBasis.bills[0].netMinor, 4750, 'receipt basis: 5 x CHF 9.50, the cost the receipt froze');
});

test('ek-po-terms: the order\'s own payment terms set the due date of the draft', () => {
  const s = seed('terms');
  const p = sentPo(s, 'terms', { paymentTermsDays: 45, lines: [{ itemId: s.item, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M' }] });
  receipt(s, 'tr', p.poId, '2026-03-02', [{ poLineId: p.lines[0].id, qty: 2 }]);
  const res = must(draft(s, p.poId, 'terms-d'), 'draft');
  const bill = s.deps.store.db.prepare('SELECT due_date FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(s.workspaceId, res.bills[0].vendorBillId);
  assert.equal(bill.due_date, '2026-04-24', 'bill date 10.03. plus the order\'s 45 days');
});

test('ek-use-project: split (default) drafts one bill per project; common keeps one per code without a project', () => {
  const s = seed('proj');
  const pa = must(call(s.deps, 'project_create', { workspaceId: s.workspaceId, name: 'Umbau', contactId: s.customer, idempotencyKey: 'pj-a' }), 'project').project.id;
  const pb = must(call(s.deps, 'project_create', { workspaceId: s.workspaceId, name: 'Rollout', contactId: s.customer, idempotencyKey: 'pj-b' }), 'project').project.id;
  const p = sentPo(s, 'proj', {
    lines: [
      { itemId: s.item, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M', projectId: pa },
      { description: 'Montage', qty: 1, unitPriceRappen: 5000, taxCode: 'VST-M', projectId: pb },
    ],
  });
  receipt(s, 'pr', p.poId, '2026-03-02', [{ poLineId: p.lines[0].id, qty: 2 }, { poLineId: p.lines[1].id, qty: 1 }]);
  const split = must(draft(s, p.poId, 'proj-d'), 'draft');
  const byProject = Object.fromEntries(split.bills.map((/** @type {any} */ b) => [b.projectId, b.netMinor]));
  assert.deepEqual(byProject, { [pa]: 2000, [pb]: 5000 }, 'each project gets its own draft and cost');
  const projects = s.deps.store.db.prepare('SELECT project_id FROM vendor_bill WHERE workspace_id = ? ORDER BY project_id').all(s.workspaceId).map((/** @type {any} */ r) => r.project_id);
  assert.deepEqual(projects.sort(), [pa, pb].sort(), 'the project reaches the A17 bill row');

  const c = seed('projc');
  setting(c, 'purchasing.bill_project_split', 'common');
  const ca = must(call(c.deps, 'project_create', { workspaceId: c.workspaceId, name: 'Umbau', contactId: c.customer, idempotencyKey: 'pjc-a' }), 'project').project.id;
  const cb = must(call(c.deps, 'project_create', { workspaceId: c.workspaceId, name: 'Rollout', contactId: c.customer, idempotencyKey: 'pjc-b' }), 'project').project.id;
  const cp = sentPo(c, 'projc', { lines: [{ itemId: c.item, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M', projectId: ca }, { description: 'Montage', qty: 1, unitPriceRappen: 5000, taxCode: 'VST-M', projectId: cb }] });
  receipt(c, 'pcr', cp.poId, '2026-03-02', [{ poLineId: cp.lines[0].id, qty: 2 }, { poLineId: cp.lines[1].id, qty: 1 }]);
  const common = must(draft(c, cp.poId, 'projc-d'), 'draft');
  assert.equal(common.bills.length, 1);
  assert.equal(common.bills[0].netMinor, 7000);
  assert.equal(common.bills[0].projectId, null, 'mixed projects: none on the one bill');
});

test('ek-use-price-learn and ek-use-item-cost on_send: po_send writes under the settings, nothing under the defaults', () => {
  const s = seed('send');
  must(call(s.deps, 'supplier_price_upsert', { workspaceId: s.workspaceId, supplierContactId: s.vendor, itemId: s.item, priceRappen: 900, validFrom: '2026-01-01', idempotencyKey: 'sp-1' }), 'price');
  const pricesBefore = count(s.deps, 'supplier_item_price', s.workspaceId);
  const costBefore = s.deps.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?').get(s.workspaceId, s.item).cost_price_minor;
  sentPo(s, 'def', { lines: [{ itemId: s.item, qty: 1, unitPriceRappen: 1100, taxCode: 'VST-M' }] });
  assert.equal(count(s.deps, 'supplier_item_price', s.workspaceId), pricesBefore, 'default off: no price learned');
  assert.equal(s.deps.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?').get(s.workspaceId, s.item).cost_price_minor, costBefore, 'default off: the item is untouched');

  setting(s, 'purchasing.learn_supplier_price', 'on_send');
  setting(s, 'purchasing.update_item_cost', 'on_send');
  const sent = sentPo(s, 'on', { lines: [{ itemId: s.item, qty: 1, unitPriceRappen: 1200, priceStatement: { by: 'person' }, taxCode: 'VST-M' }] });
  assert.ok(sent.poId);
  assert.equal(count(s.deps, 'supplier_item_price', s.workspaceId), pricesBefore + 1, 'on_send: one learned price row');
  assert.equal(s.deps.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?').get(s.workspaceId, s.item).cost_price_minor, 1200, 'on_send: the item cost follows the order');
});

test('ek-use-item-cost on_bill: the item follows when the bill drafted from the order POSTS, not at the draft', () => {
  const s = seed('bill');
  setting(s, 'purchasing.update_item_cost', 'on_bill');
  const p = sentPo(s, 'bill', { lines: [{ itemId: s.item, qty: 3, unitPriceRappen: 1300, taxCode: 'VST-M' }] });
  receipt(s, 'br', p.poId, '2026-03-02', [{ poLineId: p.lines[0].id, qty: 3 }]);
  const cost = () => s.deps.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?').get(s.workspaceId, s.item).cost_price_minor;
  const before = cost();
  const d = must(draft(s, p.poId, 'bill-d'), 'draft');
  assert.equal(cost(), before, 'a draft bill changes nothing');
  must(call(s.deps, 'post_vendor_bill', { workspaceId: s.workspaceId, vendorBillId: d.bills[0].vendorBillId, idempotencyKey: 'bill-post' }), 'post');
  assert.equal(cost(), 1300, 'the posted bill moves the item cost to the order price');
});
