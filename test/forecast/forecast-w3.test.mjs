/**
 * D235 W3, C03 US-C03.8 (fc-orders) and US-C03.10 (fc-conversion, lost-report), and the C01 close day the forecast
 * now reads (US-C01.9): a confirmed D03 order not yet invoiced is a fourth component at its open net value, the stage
 * conversion counts recorded moves with null rates on an empty sample, and lost deals are counted by reason. A
 * forecast is never a book figure. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

const order = (w, lines, extra = {}) => {
  const o = w.must('sales_order_create', { contactId: w.contactId, lines, idempotencyKey: w.key('soc'), ...extra });
  w.must('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: w.key('sok') });
  return o.salesOrder.id;
};

test('US-C03.8: a confirmed order counts at its open net value; a draft or a cancelled one counts nothing', () => {
  const w = book();
  order(w, [{ description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' }], { expectedOn: '2026-08-15' });
  w.must('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Entwurf', quantityMilli: 1000, unitPriceMinor: 99999, taxCode: 'UST81' }], idempotencyKey: w.key('soc') });
  const cx = order(w, [{ description: 'Storniert', quantityMilli: 1000, unitPriceMinor: 50000, taxCode: 'UST81' }]);
  w.must('sales_order_cancel', { salesOrderId: cx, reason: 'Kunde hat abgesagt', idempotencyKey: w.key('cx') });
  const r = w.must('forecast_revenue', { horizonMonths: 3 });
  assert.equal(r.totalOrdersUninvoicedMinor, 30000);
  assert.deepEqual(r.rows.map((p) => [p.periodKey, p.ordersUninvoicedMinor]), [['2026-07', 0], ['2026-08', 30000], ['2026-09', 0]]);
  assert.equal(r.rows[1].totalMinor, 30000, 'the fourth component is in the period total');
});

test('US-C03.8: an issued invoice takes its part out; a draft invoice does not', () => {
  const w = book();
  const id = order(w, [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 40000, taxCode: 'UST81' }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.equal(w.must('forecast_revenue', { horizonMonths: 1 }).totalOrdersUninvoicedMinor, 40000, 'a draft never counts as invoiced');
  const issued = w.run('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('ii') });
  if (issued.ok) assert.equal(w.must('forecast_revenue', { horizonMonths: 1 }).totalOrdersUninvoicedMinor, 0);
});

test('US-C03.10: the stage conversion counts recorded forward moves; an empty window answers null, never 0 %', () => {
  const w = book();
  const empty = w.must('forecast_stage_conversion', { from: '2026-07-01', to: '2026-07-31' });
  assert.deepEqual(empty.stages, []);
  assert.equal(empty.pipelineToCloseBp, null);
  const a = w.must('deals_create', { contactId: w.contactId, title: 'A', valueMinor: 1000, idempotencyKey: w.key('dc') });
  const b = w.must('deals_create', { contactId: w.contactId, title: 'B', valueMinor: 1000, idempotencyKey: w.key('dc') });
  const stages = w.must('deals_list', {}).stages;
  const first = stages[0];
  const second = stages.find((s) => s.outcome === null && s.sort > first.sort);
  w.must('deals_move', { dealId: a.dealId, stageId: second.id, idempotencyKey: w.key('mv') });
  w.must('deals_mark', { dealId: b.dealId, status: 'lost', idempotencyKey: w.key('mk') });
  const r = w.must('forecast_stage_conversion', { from: '2026-07-01', to: '2026-07-31' });
  const row = r.stages.find((s) => s.stageId === first.id);
  assert.equal(row.sample, 2);
  assert.equal(row.forwardCount, 1);
  assert.equal(row.forwardRateBp, 5000);
  assert.equal(r.stages.find((s) => s.stageId === second.id).forwardRateBp, null);
  assert.equal(r.createdCount, 2);
  assert.equal(r.pipelineToCloseBp, 0);
  assert.equal(w.run('forecast_stage_conversion', { from: '2026-07', to: '2026-07-31' }).error, 'invalid_range');
});

test('US-C03.10: lost deals counted and valued by reason; free text is Anderer Grund, none is Ohne Grund', () => {
  const w = book();
  const lose = (title, valueMinor, lostReason) => {
    const d = w.must('deals_create', { contactId: w.contactId, title, valueMinor, idempotencyKey: w.key('dc') });
    w.must('deals_mark', { dealId: d.dealId, status: 'lost', ...(lostReason === undefined ? {} : { lostReason }), idempotencyKey: w.key('mk') });
  };
  lose('A', 10000, 'Preis');
  lose('B', 20000, 'Preis');
  lose('C', 5000, 'Wetter');
  lose('D', 1000);
  const k = w.must('forecast_sales_kpis', { from: '2026-07-01', to: '2026-07-31', groupBy: 'lost_reason' });
  assert.deepEqual(k.lostReasons, [
    { reason: 'Preis', count: 2, valueBaseMinor: 30000 },
    { reason: 'Anderer Grund', count: 1, valueBaseMinor: 5000 },
    { reason: 'Ohne Grund', count: 1, valueBaseMinor: 1000 },
  ]);
  assert.equal(w.must('forecast_sales_kpis', { from: '2026-07-01', to: '2026-07-31' }).lostReasons, undefined);
  assert.equal(w.run('forecast_sales_kpis', { from: '2026-07-01', to: '2026-07-31', groupBy: 'stage' }).error, 'invalid_group_by');
});

test('US-C01.9: the KPIs read the stored close day, not a later timeline note', () => {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Früh gewonnen', valueMinor: 7000, idempotencyKey: w.key('dc') });
  w.must('deals_mark', { dealId: d.dealId, status: 'won', idempotencyKey: w.key('mk') });
  // A later edit of the row must not move the close day.
  w.ctx.store.db.prepare("UPDATE deal SET updated_at = '2026-12-01T00:00:00.000Z' WHERE id = ?").run(d.dealId);
  w.ctx.store.db.prepare("UPDATE contact_activity SET occurred_at = '2026-12-01T00:00:00.000Z' WHERE deal_id = ?").run(d.dealId);
  assert.equal(w.must('forecast_sales_kpis', { from: '2026-07-01', to: '2026-07-31' }).wonCount, 1);
});
