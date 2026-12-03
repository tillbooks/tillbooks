// D236 Einkauf, supplier slice: ek-perf-source (Fehler) and ek-perf-config.
//
// ek-perf-source: the scorecard counts EVERY match exactly once. The I04 `three_way_match` header (the bill
// editor and the exceptions screen write it) counts; a legacy D02 `po_match` row with no I04 twin on the same
// bill and PO counts; a legacy row WITH a twin is not counted again; a reversed I04 match drops out. §H-TENANT:
// another workspace's I04 match never reaches the scorecard.
//
// ek-perf-config: the grace days, weights and alert thresholds are workspace settings whose defaults are
// today's constants.
//
// SYNTHETIC BY CONSTRUCTION: every supplier, item and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import {
  supplierScorecardGet,
  supplierPerformanceExplain,
  supplierPerformanceAlerts,
  workspacePerformanceConfig,
  DEFAULT_PERFORMANCE_CONFIG,
} from '../../dist/core/procurement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const AT = '2026-08-11T00:00:00.000Z';
const MARCH = { from: '2026-03-01', to: '2026-03-31' };

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function twoWorkspaces() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const mk = (name) => {
    const workspaceId = createWorkspace(deps, { name }).workspaceId;
    return makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  };
  return { a: mk('Muster Einkauf AG'), b: mk('Beispiel GmbH') };
}

function sentPo(ctx, seed) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'contact').contact.id;
  const itemId = must(createItem(ctx, { name: `Teil ${seed}`, defaultUnitPriceMinor: 5000, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const po = must(poUpsert(ctx, { supplierContactId: vendorId, lines: [{ itemId, qty: 2, unitPriceRappen: 5000, taxCode: null }], idempotencyKey: `${seed}-po` }), 'po');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'send');
  return { vendorId, poId: po.poId };
}

let seq = 0;
function insertLegacy(ctx, { poId, billId, status = 'matched', priceVarianceRappen = 0, expectedBaseRappen = 10000, overriddenBy = null, matchedAt = '2026-03-10' }) {
  const id = `pom_${(seq += 1)}`;
  ctx.store.db.pragma('foreign_keys = OFF');
  ctx.store.db
    .prepare(
      `INSERT INTO po_match (id, workspace_id, po_id, bill_id, status, qty_variance, price_variance_rappen,
                             expected_base_rappen, bill_base_rappen, overridden_by, matched_at, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, poId, billId, status, priceVarianceRappen, expectedBaseRappen, expectedBaseRappen + priceVarianceRappen, overriddenBy, matchedAt, matchedAt);
  ctx.store.db.pragma('foreign_keys = ON');
  return id;
}

function insertI04(ctx, { poId, billId, status = 'matched', priceVarianceRappen = 0, expectedRappen = 10000, overriddenBy = null, createdAt = '2026-03-12T09:00:00Z', reversingMatchId = null }) {
  const id = `twm_${(seq += 1)}`;
  ctx.store.db.pragma('foreign_keys = OFF');
  ctx.store.db
    .prepare(
      `INSERT INTO three_way_match (id, workspace_id, bill_id, po_id, status, evaluation_snapshot, total_billed_rappen,
                                    total_expected_rappen, total_qty, price_variance_rappen, value_variance_rappen,
                                    overridden_by, reversing_match_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 2, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, billId, poId, status, expectedRappen + priceVarianceRappen, expectedRappen, priceVarianceRappen, priceVarianceRappen, overriddenBy, reversingMatchId, createdAt, createdAt);
  ctx.store.db.pragma('foreign_keys = ON');
  return id;
}

test('ek-perf-source: an I04 match counts, and so does a legacy po_match that has no I04 twin', () => {
  const { a } = twoWorkspaces();
  const p = sentPo(a, 'src1');
  insertI04(a, { poId: p.poId, billId: 'bill_i04', status: 'overridden', priceVarianceRappen: 500, expectedRappen: 10000, overriddenBy: 'Studio' });
  insertLegacy(a, { poId: p.poId, billId: 'bill_old', priceVarianceRappen: 100, expectedBaseRappen: 10000 });
  const sc = must(supplierScorecardGet(a, { supplierId: p.vendorId, ...MARCH }), 'scorecard');
  assert.equal(sc.counts.matches, 2, 'one I04 and one legacy match, both counted');
  const v = Object.fromEntries(sc.metrics.map((m) => [m.id, m.value]));
  assert.equal(v.price_variance_pct, 3, 'mean of 5 % and 1 %');
  assert.equal(v.match_override_rate, 50, 'one of two overridden (the I04 one)');
  const ex = must(supplierPerformanceExplain(a, { supplierId: p.vendorId, metric: 'match_override_rate', ...MARCH }), 'explain');
  assert.deepEqual(ex.sources.map((s) => s.source).sort(), ['d02', 'i04']);
});

test('ek-perf-source: a legacy po_match WITH an I04 twin is counted once, never twice', () => {
  const { a } = twoWorkspaces();
  const p = sentPo(a, 'src2');
  insertLegacy(a, { poId: p.poId, billId: 'bill_same', priceVarianceRappen: 300 });
  insertI04(a, { poId: p.poId, billId: 'bill_same', priceVarianceRappen: 300 });
  const sc = must(supplierScorecardGet(a, { supplierId: p.vendorId, ...MARCH }), 'scorecard');
  assert.equal(sc.counts.matches, 1);
  const ex = must(supplierPerformanceExplain(a, { supplierId: p.vendorId, metric: 'price_variance_pct', ...MARCH }), 'explain');
  assert.deepEqual(ex.sources.map((s) => s.source), ['i04'], 'the I04 row wins over its legacy twin');
});

test('ek-perf-source: a reversed I04 match and its reversing record both drop out', () => {
  const { a } = twoWorkspaces();
  const p = sentPo(a, 'src3');
  const reversing = insertI04(a, { poId: p.poId, billId: 'bill_rev', status: 'reversed', createdAt: '2026-03-20T10:00:00Z' });
  insertI04(a, { poId: p.poId, billId: 'bill_rev', status: 'overridden', overriddenBy: 'Studio', priceVarianceRappen: 900, reversingMatchId: reversing });
  insertLegacy(a, { poId: p.poId, billId: 'bill_rev' });
  const sc = must(supplierScorecardGet(a, { supplierId: p.vendorId, ...MARCH }), 'scorecard');
  assert.equal(sc.counts.matches, 0, 'the undone match and its legacy twin count nothing');
});

test('ek-perf-source §H-TENANT: another workspace\'s I04 match on a same-named supplier never reaches the scorecard', () => {
  const { a, b } = twoWorkspaces();
  const pa = sentPo(a, 'ten');
  const pb = sentPo(b, 'ten');
  insertI04(b, { poId: pb.poId, billId: 'bill_b', status: 'overridden', overriddenBy: 'b', priceVarianceRappen: 2000 });
  // A row planted in B naming A's PO: only B's workspace id is on it, so A must not see it either.
  insertI04(b, { poId: pa.poId, billId: 'bill_b2', status: 'overridden', overriddenBy: 'b', priceVarianceRappen: 2000 });
  const sc = must(supplierScorecardGet(a, { supplierId: pa.vendorId, ...MARCH }), 'scorecard A');
  assert.equal(sc.counts.matches, 0);
  const alerts = must(supplierPerformanceAlerts(a, { asOf: '2026-03-31', windowDays: 31 }), 'alerts');
  assert.equal(alerts.alerts.length, 0);
});

test('ek-perf-config: the settings default to the I05 constants, and a changed weight or grace day is read', () => {
  const { a } = twoWorkspaces();
  const base = workspacePerformanceConfig(a);
  assert.deepEqual(base.weights, DEFAULT_PERFORMANCE_CONFIG.weights);
  assert.deepEqual(base.alertThresholds, DEFAULT_PERFORMANCE_CONFIG.alertThresholds);
  assert.equal(base.onTimeToleranceDays, DEFAULT_PERFORMANCE_CONFIG.onTimeToleranceDays);

  must(settingsSet(a, { key: 'supplier_performance.grace_days', value: 5, idempotencyKey: 'g5' }), 'set grace');
  must(settingsSet(a, { key: 'supplier_performance.weight_price', value: 0, idempotencyKey: 'w0' }), 'set weight');
  must(settingsSet(a, { key: 'supplier_performance.alert_score', value: 90, idempotencyKey: 'a90' }), 'set alert');
  const p = sentPo(a, 'cfg');
  const sc = must(supplierScorecardGet(a, { supplierId: p.vendorId, ...MARCH }), 'scorecard');
  assert.equal(sc.config.onTimeToleranceDays, 5);
  assert.equal(sc.config.weights.price_variance_pct, 0);
  assert.equal(sc.config.alertThresholds.overall_score, 90);
  // A per-call override still wins over the workspace setting (what-if).
  const what = must(supplierScorecardGet(a, { supplierId: p.vendorId, ...MARCH, configOverride: { onTimeToleranceDays: 1 } }), 'what-if');
  assert.equal(what.config.onTimeToleranceDays, 1);
});
