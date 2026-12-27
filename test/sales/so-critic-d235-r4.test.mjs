/**
 * D235 critic round 4 (25.11.2026), D03 §11. MAJOR 1 (P1): a charge's amount follows its quantity, so the invoice that
 * brings a code to its allocation bills the allocation minus what is live, Rappen exact; proven by a seeded
 * pseudo-random invariant over many orders (once an order is fully invoiced, the live charge per code equals its
 * allocation exactly). MAJOR 2 (P2): a draft or posted accrual for the same order and period is never proposed a
 * second time. Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { book, confirmedOrder, orderOf, invoiceLines, lineRows } from './so-w0-support.mjs';

const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
const later = (w, at) => {
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_1', clock: fixedClock(at), ids: w.ids });
  return (verb, input) => getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...input });
};
const FREIGHT = (price) => ({ description: 'Versand', quantityMilli: 1000, unitPriceMinor: price, ancillary: true });
/** The charge as it stands net on issued documents, per code: invoices minus credit notes, cancelled ones out. */
const net = (w, soLineId) =>
  w.store.db
    .prepare(
      `SELECT dl.tax_code AS code, SUM(l.qty) AS qty, SUM(CASE WHEN l.qty < 0 THEN -ABS(dl.line_total_minor) ELSE dl.line_total_minor END) AS amount
         FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status NOT IN ('cancelled', 'draft')
        GROUP BY dl.tax_code ORDER BY dl.tax_code`,
    )
    .all(w.workspaceId, soLineId)
    .map((r) => [r.code, r.qty, r.amount])
    .filter((r) => r[1] !== 0 || r[2] !== 0);

// ---------------------------------------------------------------- MAJOR 1 (P1)

test('P1: each_invoice, the quantity reaches the allocation first: the amount follows it, no Rappen is left over', () => {
  const w = book();
  set(w, 'sales_orders.shipping_billed_on', 'each_invoice');
  const id = confirmedOrder(w, [
    { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 999600, taxCode: 'UST81' },
    { description: 'Schraube', quantityMilli: 1000, unitPriceMinor: 400, taxCode: 'UST81' },
    FREIGHT(100000),
  ]);
  const so = orderOf(w, id).lines;
  const a = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: so[0].id }], idempotencyKey: w.key('i') });
  assert.ok(w.run('issue_invoice', { invoiceId: a.invoiceId, idempotencyKey: w.key('iss') }).ok);
  const b = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
  const ib = w.run('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: w.key('iss') });
  assert.ok(ib.ok, JSON.stringify(ib));
  assert.deepEqual(net(w, so[2].id), [['UST81', 1000, 100000]], 'the freight is billed whole, 1000.00');
});

// ---------------------------------------------------------------- the invariant, seeded pseudo-random

/** mulberry32: a small seeded generator, so a failing case replays from its seed. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The allocation, computed here on its own from the order (never by the engine): the charge over the goods codes by
 * net ratio, quantity in thousandths and amount in Rappen by largest remainder, ties by code; whole at UST81 under
 * normal_rate when the goods mix codes; whole on the one code otherwise.
 */
function expectedAllocation(goods, charge, splitMode) {
  const weights = new Map();
  for (const g of goods) weights.set(g.taxCode, (weights.get(g.taxCode) ?? 0) + Math.round((g.quantityMilli * g.unitPriceMinor) / 1000));
  const amount = Math.round((charge.quantityMilli * charge.unitPriceMinor) / 1000);
  const codes = [...weights.entries()].filter(([, v]) => v > 0).sort((x, y) => x[0].localeCompare(y[0]));
  if (codes.length > 1 && splitMode === 'normal_rate') return [['UST81', charge.quantityMilli, amount]];
  if (codes.length <= 1) return [[codes[0][0], charge.quantityMilli, amount]];
  const total = codes.reduce((n, [, v]) => n + v, 0);
  const lr = (whole, weightsOf) => {
    const sum = weightsOf.reduce((n, x) => n + x.w, 0);
    const parts = weightsOf.map((x) => {
      const raw = (whole * x.w) / sum;
      return { code: x.code, v: Math.floor(raw), rest: raw - Math.floor(raw) };
    });
    let left = whole - parts.reduce((n, p) => n + p.v, 0);
    for (const p of [...parts].sort((x, y) => y.rest - x.rest || x.code.localeCompare(y.code))) {
      if (left <= 0) break;
      p.v += 1;
      left -= 1;
    }
    return parts;
  };
  const qty = lr(charge.quantityMilli, codes.map(([code, v]) => ({ code, w: v }))).filter((p) => p.v > 0);
  const amt = lr(amount, qty.map((p) => ({ code: p.code, w: weights.get(p.code) })));
  void total;
  return qty.map((p) => [p.code, p.v, amt.find((x) => x.code === p.code).v]).sort((x, y) => x[0].localeCompare(y[0]));
}

function runCase(seed) {
  const r = rng(seed);
  const pick = (n) => Math.floor(r() * n);
  const w = book();
  const billing = r() < 0.5 ? 'first_invoice' : 'each_invoice';
  const split = r() < 0.5 ? 'order_goods_ratio' : 'normal_rate';
  set(w, 'sales_orders.shipping_billed_on', billing);
  set(w, 'sales_orders.shipping_vat_split', split);
  const pool = ['UST81', 'UST26', 'UST38'];
  const codes = pool.slice(0, 1 + pick(3));
  const goods = [];
  const lineCount = codes.length + pick(3);
  for (let i = 0; i < lineCount; i++) {
    goods.push({
      description: `Ware ${i + 1}`,
      quantityMilli: 1000 + pick(3000),
      unitPriceMinor: 100 + pick(250000),
      taxCode: i < codes.length ? codes[i] : codes[pick(codes.length)],
    });
  }
  // Sometimes a tiny line beside a large one on the same code, the shape where a share's quantity rounds to the
  // whole allocation before its amount does (P1).
  if (r() < 0.4) goods.push({ description: 'Kleinteil', quantityMilli: 1000, unitPriceMinor: 2 + pick(600), taxCode: codes[0] });
  const charge = FREIGHT(r() < 0.5 ? 50000 + pick(100000) : 1 + pick(150000));
  const id = confirmedOrder(w, [...goods, charge]);
  const lines = orderOf(w, id).lines;
  const chargeId = lines[lines.length - 1].id;
  const fail = (what, extra) => assert.fail(`seed ${seed} (${billing}, ${split}): ${what} ${JSON.stringify(extra)}`);
  const issueOrFail = (invoiceId) => {
    const iss = w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
    if (!iss.ok) fail('issue refused', { error: iss.error, lines: invoiceLines(w, invoiceId).map((l) => [l.description, l.tax_code, l.quantity_milli, l.line_total_minor]) });
  };
  // The whole charge at the normal rate and a share per invoice do not go together for goods of several rates (US-D03.54,
  // critic round 7): refused by name, and billed once the company picked one of the two.
  if (billing === 'each_invoice' && split === 'normal_rate' && codes.length > 1) {
    const both = w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
    if (both.error !== 'shipping_rules_conflict') fail('not refused by name', both);
    set(w, 'sales_orders.shipping_billed_on', 'first_invoice');
  }
  const invoices = 1 + pick(4);
  for (let n = 0; n < invoices; n++) {
    const rows = lineRows(w, id).filter((l) => l.ancillary !== 1 && l.qty - l.invoiced_qty > 0);
    if (rows.length === 0) break;
    // Sometimes the first invoice bills every goods line but the small one in full (the P1 shape).
    const allButSmall = n === 0 && rows.some((l) => l.description === 'Kleinteil') && r() < 0.6;
    const chosen = allButSmall ? rows.filter((l) => l.description !== 'Kleinteil') : rows.filter(() => r() < 0.6);
    // A goods quantity worth at least one Rappen, else the whole open quantity (a zero-Rappen line is A11's to refuse).
    const goodsQty = (l) => {
      const open = l.qty - l.invoiced_qty;
      const least = Math.ceil(500 / Math.max(1, l.unit_price_rappen)) + 1;
      if (2 * least >= open) return open;
      const want = least + pick(open - least + 1);
      return open - want < least ? open : want;
    };
    const named = (chosen.length > 0 ? chosen : [rows[pick(rows.length)]]).map((l) => ({ soLineId: l.id, quantityMilli: allButSmall ? l.qty - l.invoiced_qty : goodsQty(l) }));
    const inv = w.run('sales_order_invoice', { salesOrderId: id, lines: named, idempotencyKey: w.key('i') });
    if (!inv.ok) fail('invoice refused', inv);
    issueOrFail(inv.invoiceId);
    if (r() < 0.4) {
      // A partial credit: one goods line (so a later invoice bills again) and, sometimes, part of one charge part.
      const ls = invoiceLines(w, inv.invoiceId);
      const soOf = new Map(
        w.store.db.prepare('SELECT invoice_line_id, so_line_id FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').all(w.workspaceId, inv.invoiceId).map((x) => [x.invoice_line_id, x.so_line_id]),
      );
      const goodsLines = ls.filter((l) => soOf.get(l.id) !== chargeId);
      // A credited quantity worth at least one Rappen (a zero-Rappen credit line is A13's to refuse, not this test's).
      const creditQty = (l) => {
        const least = Math.ceil(500 / Math.max(1, l.unit_price_minor)) + 1;
        if (least > l.quantity_milli) return null;
        const want = least + pick(l.quantity_milli - least + 1);
        return l.quantity_milli - want < least ? l.quantity_milli : want;
      };
      const g = goodsLines[pick(goodsLines.length)];
      const gq = creditQty(g);
      if (gq === null) continue;
      const parts = [{ position: g.position, quantityMilli: gq, soLineId: soOf.get(g.id) }];
      const chargeLines = ls.filter((l) => soOf.get(l.id) === chargeId);
      if (chargeLines.length > 0 && r() < 0.7) {
        const c = chargeLines[pick(chargeLines.length)];
        const cq = creditQty(c);
        if (cq !== null) parts.push({ position: c.position, quantityMilli: cq, soLineId: chargeId });
      }
      const cn = w.run('create_credit_note', { fromInvoiceId: inv.invoiceId, mode: 'partial', lines: parts, idempotencyKey: w.key('cn') });
      if (!cn.ok) fail('credit refused', cn);
      const icn = w.run('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('icn') });
      if (!icn.ok) fail('credit issue refused', icn);
    }
  }
  // Invoice the rest until nothing is left.
  for (let n = 0; n < 8; n++) {
    const inv = w.run('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('i') });
    if (!inv.ok) {
      if (inv.error === 'nothing_to_invoice') break;
      fail('final invoice refused', inv);
    }
    issueOrFail(inv.invoiceId);
  }
  const live = net(w, chargeId);
  const expected = expectedAllocation(goods, charge, split);
  if (JSON.stringify(live) !== JSON.stringify(expected)) fail('live charge per code differs from the allocation', { live, expected, goods, charge });
}

test('invariant: over 200 seeded orders, a fully invoiced order carries its charge exactly at its allocation per code', () => {
  for (let seed = 1; seed <= 200; seed++) runCase(seed);
});

// ---------------------------------------------------------------- MAJOR 2 (P2)

test('P2: a posted accrual for the order and period is never proposed again; a changed amount is flagged, no create offered', () => {
  const w = book({ at: '2026-12-10T09:00:00.000Z' });
  set(w, 'sales_orders.year_end_accrual', 'propose');
  const id = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 480000, taxCode: 'UST81' }]);
  const [p] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  const first = w.must('accrual_create', p.accrualCreate);
  w.must('accrual_post', { accrualId: first.accrual.id, idempotencyKey: w.key('post') });
  const so = orderOf(w, id).lines[0];
  const dec = later(w, '2026-12-20T09:00:00.000Z');
  const inv = dec('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId: so.id, quantityMilli: 1000 }], idempotencyKey: w.key('i') });
  assert.ok(dec('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: w.key('iss') }).ok);
  const [p2] = dec('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  assert.equal(p2.amountMinor, 480000);
  assert.deepEqual(p2.existingAccrual, { id: first.accrual.id, amountMinor: 960000, status: 'posted' });
  assert.deepEqual(p2.staleAccrual, { id: first.accrual.id, amountMinor: 960000 });
  assert.equal(p2.accrualCreate, null, 'no second accrual is offered for this order and period');
  const live = w.store.db.prepare("SELECT COUNT(*) AS n FROM accrual WHERE workspace_id = ? AND status <> 'discarded'").get(w.workspaceId);
  assert.equal(live.n, 1);
});

test('P2: the same amount posted is named as the proposal, with no stale flag and no create', () => {
  const w = book();
  set(w, 'sales_orders.year_end_accrual', 'propose');
  confirmedOrder(w, [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 480000, taxCode: 'UST81' }]);
  const [p] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  const first = w.must('accrual_create', p.accrualCreate);
  w.must('accrual_post', { accrualId: first.accrual.id, idempotencyKey: w.key('post') });
  const [p2] = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  assert.equal(p2.accrualId, first.accrual.id);
  assert.equal(p2.staleAccrual, null);
  assert.deepEqual(p2.existingAccrual, { id: first.accrual.id, amountMinor: 480000, status: 'posted' });
});
