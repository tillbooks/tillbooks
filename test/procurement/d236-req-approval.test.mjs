// D236 Einkauf (REQ): the requisition rows ek-req-fraction, ek-req-po-link, ek-req-threshold, ek-req-approver,
// ek-req-self, ek-req-inbox and ek-req-split, each behind its setting (D172), with the invariants that bite: a
// refused submit, approval or conversion writes ZERO rows; a retried conversion mints no second PO; every read
// and write stays inside its workspace (§H-TENANT). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import {
  evaluateApprovalPolicy,
  requisitionUpsert,
  requisitionSubmit,
  requisitionApprove,
  requisitionConvertToPo,
  requisitionGet,
  requisitionMyPendingApprovals,
} from '../../dist/core/procurement/index.js';

const AT = '2026-11-24T08:00:00.000Z';

function setup() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Muster Werkstatt AG' }).workspaceId;
  const as = (actor, ws = workspaceId) => makeContext(store, { workspaceId: ws, actor, clock, ids });
  const ctx = as('user_1');
  const vendorA = createContact(ctx, { partyRole: 'vendor', name: 'Holz Beispiel GmbH', idempotencyKey: 'va' }).contact.id;
  const vendorB = createContact(ctx, { partyRole: 'vendor', name: 'Metall Muster AG', idempotencyKey: 'vb' }).contact.id;
  const count = (table) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  let n = 0;
  const set = (key, value) => {
    n += 1;
    const r = settingsSet(ctx, { key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${n}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  return { store, deps, workspaceId, as, ctx, vendorA, vendorB, count, set };
}

function raise(ctx, key, lines, extra = {}) {
  const r = requisitionUpsert(ctx, { neededBy: '2026-12-15', urgency: 'normal', lines, idempotencyKey: `${key}-up`, ...extra });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.requisition;
}

// --- ek-req-fraction (decision e12) -------------------------------------------------------------

test('ek-req-fraction: a 2.5 m line is refused at submit (qty_not_convertible) and the refusal writes zero rows', () => {
  const w = setup();
  const r = raise(w.ctx, 'f', [{ description: 'Kabelkanal', qtyMilli: 2500, uom: 'm', estimatedUnitCostRappen: 800 }]);
  const events = w.count('requisition_approval_event');
  const tasks = w.count('requisition_approval_task');
  const res = requisitionSubmit(w.ctx, { requisitionId: r.id, idempotencyKey: 'f-sub' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'qty_not_convertible');
  assert.equal(w.count('requisition_approval_event'), events);
  assert.equal(w.count('requisition_approval_task'), tasks);
  assert.equal(requisitionGet(w.ctx, { requisitionId: r.id }).requisition.status, 'draft');
});

test('ek-req-fraction: under round_up the whole 2.5 m converts at once, the order carrying 3 whole units', () => {
  const w = setup();
  w.set('requisitions.fractional_qty', 'round_up');
  const r = raise(w.ctx, 'g', [{ description: 'Kabelkanal', qtyMilli: 2500, uom: 'm', estimatedUnitCostRappen: 800, preferredSupplierId: w.vendorA }]);
  assert.equal(requisitionSubmit(w.ctx, { requisitionId: r.id, idempotencyKey: 'g-sub' }).ok, true);
  assert.equal(requisitionApprove(w.ctx, { requisitionId: r.id, idempotencyKey: 'g-app' }).ok, true);
  const line = requisitionGet(w.ctx, { requisitionId: r.id }).requisition.lines[0];
  const conv = requisitionConvertToPo(w.ctx, { requisitionId: r.id, lines: [{ lineId: line.id, qtyMilli: 2500 }], idempotencyKey: 'g-cv' });
  assert.equal(conv.ok, true, JSON.stringify(conv));
  assert.equal(conv.requisition.status, 'converted');
  assert.equal(conv.requisition.lines[0].openQtyMilli, 0);
  const qty = w.store.db.prepare('SELECT qty FROM po_line WHERE po_id = ?').get(conv.purchaseOrderId).qty;
  assert.equal(qty, 3);
});

// --- ek-req-po-link -----------------------------------------------------------------------------

test('ek-req-po-link: the requisition names its order by number and status, not only by id', () => {
  const w = setup();
  const r = raise(w.ctx, 'l', [{ description: 'Schrauben', qtyMilli: 4000, estimatedUnitCostRappen: 50, preferredSupplierId: w.vendorA }]);
  requisitionSubmit(w.ctx, { requisitionId: r.id, idempotencyKey: 'l-sub' });
  requisitionApprove(w.ctx, { requisitionId: r.id, idempotencyKey: 'l-app' });
  const line = requisitionGet(w.ctx, { requisitionId: r.id }).requisition.lines[0];
  const conv = requisitionConvertToPo(w.ctx, { requisitionId: r.id, lines: [{ lineId: line.id, qtyMilli: 4000 }], idempotencyKey: 'l-cv' });
  const c = requisitionGet(w.ctx, { requisitionId: r.id }).requisition.conversions[0];
  const number = w.store.db.prepare('SELECT number FROM purchase_order WHERE id = ?').get(conv.purchaseOrderId).number;
  assert.equal(c.purchaseOrderNumber, number);
  assert.equal(c.purchaseOrderStatus, 'draft');
});

// --- ek-req-threshold (e9, e17) -----------------------------------------------------------------

test('ek-req-threshold: the pure policy: default 1 is today, a threshold auto-approves below it, 0 means no approval', () => {
  assert.equal(evaluateApprovalPolicy({ amountRappen: 1 }).decision, 'require_approval');
  assert.equal(evaluateApprovalPolicy({ amountRappen: 0 }).decision, 'auto_approve');
  assert.equal(evaluateApprovalPolicy({ amountRappen: 49_999, thresholdRappen: 50_000 }).decision, 'auto_approve');
  assert.equal(evaluateApprovalPolicy({ amountRappen: 50_000, thresholdRappen: 50_000 }).decision, 'require_approval');
  assert.equal(evaluateApprovalPolicy({ amountRappen: 10_000_000, thresholdRappen: 0 }).decision, 'auto_approve');
});

test('ek-req-threshold: CHF 500.00 threshold, a CHF 100.00 request is approved on submit, a CHF 600.00 one waits', () => {
  const w = setup();
  w.set('requisitions.approval_threshold_rappen', 50_000);
  const small = raise(w.ctx, 's', [{ description: 'Papier', qtyMilli: 1000, estimatedUnitCostRappen: 10_000 }]);
  const big = raise(w.ctx, 'b', [{ description: 'Werkbank', qtyMilli: 1000, estimatedUnitCostRappen: 60_000 }]);
  const s = requisitionSubmit(w.ctx, { requisitionId: small.id, idempotencyKey: 's-sub' });
  const b = requisitionSubmit(w.ctx, { requisitionId: big.id, idempotencyKey: 'b-sub' });
  assert.equal(s.requisition.status, 'approved');
  assert.equal(s.approvedRequisitionId, small.id);
  assert.equal(b.requisition.status, 'pending_approval');
  assert.equal(b.approvedRequisitionId, null);
  assert.equal(b.submittedRequisitionId, big.id);
});

// --- ek-req-approver, ek-req-self -----------------------------------------------------------------

test('ek-req-approver: with a named approver list, anyone else is refused not_an_approver and nothing is written', () => {
  const w = setup();
  const r = raise(w.ctx, 'a', [{ description: 'Leim', qtyMilli: 1000, estimatedUnitCostRappen: 900 }]);
  requisitionSubmit(w.ctx, { requisitionId: r.id, idempotencyKey: 'a-sub' });
  w.set('requisitions.approvers', 'chefin_1, user_9');
  const events = w.count('requisition_approval_event');
  const refused = requisitionApprove(w.as('user_2'), { requisitionId: r.id, idempotencyKey: 'a-app-2' });
  assert.equal(refused.error, 'not_an_approver');
  assert.equal(w.count('requisition_approval_event'), events);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM requisition_approval_task WHERE requisition_id = ? AND status = 'open'").get(r.id).n, 1);
  // The inbox of a non-approver is empty; the named approver sees it and approves it.
  assert.equal(requisitionMyPendingApprovals(w.as('user_2')).tasks.length, 0);
  assert.equal(requisitionMyPendingApprovals(w.as('chefin_1')).tasks.length, 1);
  assert.equal(requisitionApprove(w.as('chefin_1'), { requisitionId: r.id, idempotencyKey: 'a-app-c' }).requisition.status, 'approved');
});

test('ek-req-self: allowed by default; forbidden refuses a person approving their own request, another person approves', () => {
  const w = setup();
  const own = raise(w.ctx, 'o', [{ description: 'Farbe', qtyMilli: 1000, estimatedUnitCostRappen: 1500 }]);
  requisitionSubmit(w.ctx, { requisitionId: own.id, idempotencyKey: 'o-sub' });
  assert.equal(requisitionMyPendingApprovals(w.ctx).tasks.length, 1);
  w.set('requisitions.self_approve', 'forbidden');
  assert.equal(requisitionMyPendingApprovals(w.ctx).tasks.length, 0, 'your own request leaves your inbox');
  const events = w.count('requisition_approval_event');
  assert.equal(requisitionApprove(w.ctx, { requisitionId: own.id, idempotencyKey: 'o-app' }).error, 'self_approval');
  assert.equal(w.count('requisition_approval_event'), events);
  assert.equal(requisitionApprove(w.as('user_2'), { requisitionId: own.id, idempotencyKey: 'o-app-2' }).requisition.status, 'approved');

  // Default again: the person approves their own.
  w.set('requisitions.self_approve', 'allowed');
  const again = raise(w.ctx, 'p', [{ description: 'Pinsel', qtyMilli: 1000, estimatedUnitCostRappen: 300 }]);
  requisitionSubmit(w.ctx, { requisitionId: again.id, idempotencyKey: 'p-sub' });
  assert.equal(requisitionApprove(w.ctx, { requisitionId: again.id, idempotencyKey: 'p-app' }).requisition.status, 'approved');
});

// --- ek-req-split -------------------------------------------------------------------------------

function approvedTwoSupplier(w, key) {
  const r = raise(w.ctx, key, [
    { description: 'Eichenbrett', qtyMilli: 3000, estimatedUnitCostRappen: 4500, preferredSupplierId: w.vendorA },
    { description: 'Winkel', qtyMilli: 10_000, estimatedUnitCostRappen: 120, preferredSupplierId: w.vendorB },
  ]);
  requisitionSubmit(w.ctx, { requisitionId: r.id, idempotencyKey: `${key}-sub` });
  requisitionApprove(w.as('user_2'), { requisitionId: r.id, idempotencyKey: `${key}-app` });
  return r;
}

test('ek-req-split: one call orders a two-supplier request as two drafts; a retry mints no third PO', () => {
  const w = setup();
  const r = approvedTwoSupplier(w, 'sp');
  const pos = w.count('purchase_order');
  const conv = requisitionConvertToPo(w.ctx, { requisitionId: r.id, bySupplier: true, idempotencyKey: 'sp-cv' });
  assert.equal(conv.ok, true, JSON.stringify(conv));
  assert.equal(conv.purchaseOrders.length, 2);
  assert.equal(conv.requisition.status, 'converted');
  assert.equal(w.count('purchase_order'), pos + 2);
  const suppliers = conv.purchaseOrders.map((p) => w.store.db.prepare('SELECT supplier_contact_id AS s FROM purchase_order WHERE id = ?').get(p.purchaseOrderId).s);
  assert.deepEqual(new Set(suppliers), new Set([w.vendorA, w.vendorB]));
  const again = requisitionConvertToPo(w.ctx, { requisitionId: r.id, bySupplier: true, idempotencyKey: 'sp-cv' });
  assert.equal(again.ok, true);
  assert.equal(w.count('purchase_order'), pos + 2, 'a retried split mints nothing');
  assert.equal(w.count('requisition_conversion'), 2);
});

test('ek-req-split: without bySupplier a mixed selection is still missing_supplier; a refused split writes zero rows', () => {
  const w = setup();
  const r = approvedTwoSupplier(w, 'mx');
  const before = { po: w.count('purchase_order'), conv: w.count('requisition_conversion'), lines: w.count('po_line') };
  assert.equal(requisitionConvertToPo(w.ctx, { requisitionId: r.id, lines: requisitionGet(w.ctx, { requisitionId: r.id }).requisition.lines.map((l) => ({ lineId: l.id, qtyMilli: l.qtyMilli })), idempotencyKey: 'mx-1' }).error, 'missing_supplier');
  // A split whose second group points at an unknown supplier is refused after the first group: rolled back.
  const free = raise(w.ctx, 'fr', [
    { description: 'Brett', qtyMilli: 1000, estimatedUnitCostRappen: 100, preferredSupplierId: w.vendorA },
    { description: 'Ohne Lieferant', qtyMilli: 1000, estimatedUnitCostRappen: 100 },
  ]);
  requisitionSubmit(w.ctx, { requisitionId: free.id, idempotencyKey: 'fr-sub' });
  requisitionApprove(w.as('user_2'), { requisitionId: free.id, idempotencyKey: 'fr-app' });
  assert.equal(requisitionConvertToPo(w.ctx, { requisitionId: free.id, bySupplier: true, idempotencyKey: 'fr-cv' }).error, 'missing_supplier');
  assert.deepEqual({ po: w.count('purchase_order'), conv: w.count('requisition_conversion'), lines: w.count('po_line') }, before);
});

// --- §H-TENANT ----------------------------------------------------------------------------------

test('§H-TENANT: another workspace neither sees nor approves nor converts this requisition', () => {
  const w = setup();
  const other = createWorkspace(w.deps, { name: 'Andere Firma GmbH' }).workspaceId;
  const r = raise(w.ctx, 't', [{ description: 'Kleber', qtyMilli: 1000, estimatedUnitCostRappen: 500, preferredSupplierId: w.vendorA }]);
  requisitionSubmit(w.ctx, { requisitionId: r.id, idempotencyKey: 't-sub' });
  const foreign = w.as('user_1', other);
  assert.equal(requisitionGet(foreign, { requisitionId: r.id }).error, 'not_found');
  assert.equal(requisitionApprove(foreign, { requisitionId: r.id, idempotencyKey: 't-app' }).error, 'not_found');
  assert.equal(requisitionMyPendingApprovals(foreign).tasks.length, 0);
  assert.equal(requisitionConvertToPo(foreign, { requisitionId: r.id, bySupplier: true, idempotencyKey: 't-cv' }).error, 'not_found');
});
