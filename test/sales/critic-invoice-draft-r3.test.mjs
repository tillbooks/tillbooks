// @ts-nocheck
/**
 * Independent critic, unit 1a (the draft engine of the invoice editor), round 3, on 90d7526fd. Findings are `todo`; the rest held.
 * Report: docs/critics/invoice-draft-engine-r3.md. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { upsertStockLocation, recordStockMove } from '../../dist/core/stock/index.js';

const FREE = { description: 'Transport', unitPriceMinor: 5000, taxCode: 'UST81' };
const FACTORS = { box: [12, 1], gross: [144, 1], pallet: [2400, 1], third: [1, 3], grain: [1, 2400], odd: [1000, 7] };
const factor = (u) => FACTORS[u] ?? [1, 1];
const codes = (r) => (r.warnings ?? []).map((x) => x.code);

/** An article counted in pieces (CHF 1.00) with every unit of `FACTORS`. */
function world() {
  const w = book();
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  setting('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  for (const [unit, [num, den]] of Object.entries(FACTORS)) w.must('item_unit_set', { itemId, unit, num, den, idempotencyKey: unit });
  const U = (unit) => (FACTORS[unit] ? { unit, unitNum: FACTORS[unit][0], unitDen: FACTORS[unit][1] } : { unit });
  const line = (unit, quantityMilli, unitPriceMinor) => ({ itemId, description: 'Schraube', taxCode: 'UST81', quantityMilli, unitPriceMinor, ...(unit === 'piece' ? {} : U(unit)) });
  const lines = (documentId) => w.must('get_document', { documentId }).lines;
  const row = (documentId) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').get(documentId);
  const set = (documentId, fields) => w.run('document_edit', { documentId, ops: [{ op: 'line_set', lineId: lines(documentId)[0].id, fields }] });
  const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
  const bill = (salesOrderId) => w.run('sales_order_invoice', { salesOrderId, idempotencyKey: w.key('i') });
  const cancel = (documentId) => w.run('transition_document', { documentId, to: 'cancelled', idempotencyKey: w.key('x') });
  const dup = (documentId) => w.must('duplicate_document', { documentId, idempotencyKey: w.key('dup') }).document.id;
  const undo = (documentId) => w.run('document_undo', { documentId, revisionId: w.must('document_history', { documentId }).undoable, idempotencyKey: w.key('un') });
  const accepted = (quoted) => {
    const quoteId = w.must('quotes_create', { contactId: w.contactId, lines: quoted, idempotencyKey: w.key('q') }).document.id;
    w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
    w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
    return quoteId;
  };
  const fromQuote = (quoted) => w.must('quotes_convert', { quoteId: accepted(quoted), to: 'invoice', target: 'invoice', idempotencyKey: w.key('qc') }).document.id;
  return { w, itemId, U, line, lines, row, set, issue, bill, cancel, dup, undo, accepted, fromQuote, setting };
}

const random = (seed) => {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 5; i += 1) rnd();
  return { rnd, pick: (a) => a[Math.floor(rnd() * a.length)] };
};

// --- findings -----------------------------------------------------------------------------------

test('M1 an amount credit is issued although one line of the invoice is 0.998 kg at 1.20', () => {
  const { w, issue } = world();
  const kg = (quantityMilli, unitPriceMinor) => ({ description: 'Kartoffeln', taxCode: 'UST26', quantityMilli, unitPriceMinor });
  const invoiceId = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [kg(998, 120), kg(10000, 1500)], idempotencyKey: 'd' }).document.id;
  assert.equal(issue(invoiceId).document.subtotalMinor, 15120);
  const credit = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: 15120, idempotencyKey: 'c' });
  const r = w.run('issue_credit_note', { creditNoteId: credit.document.id, idempotencyKey: 'ci' });
  assert.equal(r.ok, true, `${r.error} ${r.reason}: ${r.quantityMilli} of ${r.remainingQuantityMilli}, a quantity nobody named`);
});

test('M2 the Studio can answer the question the engine asks for an invoice made from a quote', () => {
  const o = world();
  o.setting('documents.agreed_price_differs', 'reason'); // the default was `reason` when this was found
  const id = o.fromQuote([o.line('gross', 1000, 10000), FREE]);
  o.set(id, { unitPriceMinor: 9000 });
  assert.equal(o.issue(id).error, 'order_line_differs');
  assert.equal(o.issue(id, { overrideReason: 'Rabatt' }).ok, true, 'the engine goes on with a reason');
  const studio = ['DocumentEditor.tsx', 'IssueDialog.tsx'].map((f) => readFileSync(new URL(`../../app/src/surfaces/Documents/${f}`, import.meta.url), 'utf8')).join('');
  assert.ok(studio.includes('overrideReason'), 'the dialog says "Gib einen Grund an" and has no field for it');
});

test('L1 2 pieces of a pallet of 2400 taken off a draft are told like every other quantity', () => {
  const o = world();
  const { invoiceId } = o.bill(confirmedOrder(o.w, [o.line('pallet', 1000, 240000), FREE]));
  o.set(invoiceId, { unit: 'piece', quantityMilli: 2000 });
  const r = o.w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_remove', lineId: o.lines(invoiceId)[0].id }] });
  assert.ok(codes(r).includes('order_released'), JSON.stringify(r.warnings));
});

test('L2 a duplicate whose price rounded away asks also after the currency went there and back', { todo: 'L2' }, () => {
  const o = world();
  o.w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9471', asOf: '2026-07-16', source: 'manual', idempotencyKey: 'fx' });
  const id = o.dup(o.fromQuote([o.line('gross', 100000, 50), FREE]));
  o.set(id, { unit: 'piece', quantityMilli: 14400000 });
  for (const currency of ['EUR', 'CHF']) o.w.must('document_edit', { documentId: id, ops: [{ op: 'set', fields: { currency } }] });
  assert.equal(o.issue(id).error, 'order_line_differs', 'goods of 50.00 leave as a free position');
});

// --- what held ----------------------------------------------------------------------------------

test('H1 random lives of a quoted price (12, 144, 2400, 1:3, 1:2400, 1000:7; undo, restore, duplicate, an order between): right, named or asked', () => {
  const quantity = { piece: [1000, 7000, 1234], box: [1000, 250], gross: [1000, 125], pallet: [1000, 5], third: [3000, 3], grain: [2400, 240000], odd: [7000, 7] };
  const units = Object.keys(quantity);
  const convert = (price, a, b) => {
    const num = BigInt(price) * BigInt(factor(a)[1]) * BigInt(factor(b)[0]);
    const den = BigInt(factor(a)[0]) * BigInt(factor(b)[1]);
    return [Number((num * 2n + den) / (den * 2n)), num % den === 0n];
  };
  const unitOf = (l) => (FACTORS[l.unit] ? l.unit : 'piece');
  const seen = { right: 0, asked: 0, named: 0, undone: 0, restored: 0 };
  for (let n = 1; n <= 40; n += 1) {
    const { rnd, pick } = random(n * 15485863 % 0x7fffffff);
    const o = world();
    const { w } = o;
    const warn = rnd() < 0.4;
    o.setting('documents.agreed_price_differs', warn ? 'warn' : 'reason');
    const unit = pick(units);
    const price = pick([0, 1, 50, 1440, 9999, 240000]);
    const quoteId = o.accepted([o.line(unit, pick(quantity[unit].filter((q) => q >= 1000)), price), FREE]);
    const viaOrder = rnd() < 0.4;
    let id;
    if (viaOrder) {
      const salesOrderId = w.must('sales_order_from_quote', { quoteId, idempotencyKey: 'so' }).salesOrder.id;
      w.must('sales_order_confirm', { salesOrderId, idempotencyKey: 'sc' });
      id = o.bill(salesOrderId).invoiceId;
    } else id = w.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: 'qc' }).document.id;
    let copied = false;
    for (let k = 0; k < 9; k += 1) {
      const act = rnd();
      if (act < 0.55) {
        const to = pick(units);
        const r = o.set(id, { ...o.U(to), quantityMilli: pick(quantity[to]) });
        const l = o.row(id);
        if (r.ok && l.price_origin !== 'typed') assert.equal(l.unit_price_minor, convert(price, unit, to)[0], `${n}: ${price} a ${unit} in ${to}`);
      } else if (act < 0.65) o.set(id, { unitPriceMinor: pick([price, 3, 500]) });
      else if (act < 0.8) seen.undone += o.undo(id).ok ? 1 : 0;
      else if (act < 0.88) {
        const { revisions } = w.must('document_history', { documentId: id });
        if (revisions.length > 0 && w.run('document_restore', { documentId: id, revisionId: pick(revisions).revisionId, idempotencyKey: w.key('re') }).ok) seen.restored += 1;
      } else if (act < 0.93) {
        id = o.dup(id);
        copied = true;
      }
    }
    const l = o.row(id);
    const [due, exact] = convert(price, unit, unitOf(l));
    const lost = l.unit_price_minor === 0 && price !== 0;
    const same = l.unit_price_minor === due && !lost;
    const r = o.issue(id);
    if (r.error === 'exceeds_order' || r.error === 'invalid_line') continue;
    if (same) assert.ok(r.ok && codes(r).includes('price_rounded') === !exact, `${n}: ${JSON.stringify(r)}`);
    else if (r.ok) assert.ok(!lost && (copied || (warn && !viaOrder && codes(r).includes('agreed_price_differs'))), `${n}: ${l.unit_price_minor} for ${due} unasked`);
    if (!r.ok) assert.equal(o.issue(id, { overrideReason: 'Abgemacht' }).ok, true);
    seen[same ? 'right' : r.ok ? 'named' : 'asked'] += 1;
    w.store.close();
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `${what}: ${JSON.stringify(seen)}`);
});

test('H2 random orders with deliveries, their reversal, credits, Stornos and any unit: open and billed are the order to the piece, the year end to the Rappen', () => {
  const seen = { issued: 0, credited: 0, storno: 0, reversed: 0, accrued: 0 };
  for (let n = 1; n <= 30; n += 1) {
    const { rnd, pick } = random(n * 104729 + 7);
    const o = world();
    const { w } = o;
    const { db } = w.store;
    db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(o.itemId);
    const locationId = upsertStockLocation(w.ctx, { name: 'Lager', idempotencyKey: 'loc' }).location.id;
    assert.equal(recordStockMove(w.ctx, { itemId: o.itemId, locationId, qty: 100000, reason: 'receipt', unitCostMinor: 1, movedAt: '2026-03-01', idempotencyKey: 'r' }).ok, true);
    const ordered = rnd() < 0.3;
    o.setting('sales_orders.invoicing_policy', ordered ? 'ordered' : 'delivered');
    if (rnd() < 0.5) o.setting('sales_orders.shipping_billed_on', 'each_invoice');
    o.setting('sales_orders.year_end_accrual', 'propose');
    const unit = pick(['box', 'gross', 'pallet', 'piece']);
    const price = pick([240000, 14400, 99999]);
    const orderId = confirmedOrder(w, [o.line(unit, pick([2000, 3000, 5000]), price), { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1500, taxCode: 'UST81', ancillary: true }]);
    const f = BigInt(factor(unit)[0]);
    const so = () => db.prepare('SELECT * FROM so_line WHERE sales_order_id = ? AND item_id IS NOT NULL').get(orderId);
    const rows = (goods) => db.prepare(`SELECT dl.*, d.type AS t FROM so_line_invoice x JOIN document d ON d.id = x.invoice_id JOIN document_line dl ON dl.id = x.invoice_line_id JOIN so_line s ON s.id = x.so_line_id WHERE s.item_id IS ${goods ? 'NOT ' : ''}NULL AND d.status NOT IN ('cancelled', 'draft')`).all();
    const billed = () => rows(true).reduce((t, r) => t + (r.t === 'credit_note' ? -1n : 1n) * BigInt(r.quantity_milli) * BigInt(r.unit_num ?? 1), 0n);
    const deliver = (lines) => {
      const note = w.run('delivery_note_create', { salesOrderId: orderId, locationId, ...lines, idempotencyKey: w.key('dn') });
      return note.ok && w.run('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('di') }).ok ? note.deliveryNote.id : null;
    };
    const notes = [];
    const issued = [];
    for (let i = 0; i < 14; i += 1) {
      const act = rnd();
      if (act < 0.25) notes.push(deliver({ lines: [{ soLineId: so().id, qty: 1000 }] }));
      else if (act < 0.4 && notes.length > 0) seen.reversed += w.run('delivery_note_reverse', { deliveryNoteId: pick(notes) ?? 'none', reason: 'falsch', idempotencyKey: w.key('dr') }).ok ? 1 : 0;
      else if (act < 0.8) {
        const { invoiceId } = o.bill(orderId);
        if (invoiceId === undefined) continue;
        if (rnd() < 0.7) o.set(invoiceId, { ...o.U(pick(['piece', 'piece', 'box'])), quantityMilli: pick([1000, 2000, 5000]) });
        const r = o.issue(invoiceId);
        if (r.ok) issued.push(invoiceId);
        else {
          assert.equal(r.error, 'exceeds_order');
          assert.equal(o.cancel(invoiceId).ok, true);
        }
        seen.issued += r.ok ? 1 : 0;
      } else if (act < 0.9 && issued.length > 0) {
        const id = pick(issued);
        const l = db.prepare('SELECT dl.position, dl.quantity_milli AS q FROM document_line dl WHERE dl.document_id = ? AND dl.item_id IS NOT NULL').get(id);
        const c = w.run('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: l.position, quantityMilli: rnd() < 0.5 ? l.q : 1000, soLineId: so().id }], idempotencyKey: w.key('c') });
        if (c.ok && w.run('issue_credit_note', { creditNoteId: c.document.id, idempotencyKey: w.key('ci') }).ok) seen.credited += 1;
      } else if (issued.length > 0 && o.cancel(pick(issued)).ok) seen.storno += 1;
      const cap = BigInt(ordered ? so().qty : so().delivered_qty) * f;
      assert.ok(billed() <= cap, `${n}.${i}: ${billed()} of ${cap}`);
      const open = BigInt(so().delivered_qty) * f - billed();
      const want = open > 0n ? Number((open * BigInt(price) * 2n + 1000n * f) / (2000n * f)) : 0;
      const got = w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals.flatMap((p) => p.lines).reduce((t, l) => t + l.netMinor, 0);
      assert.equal(got, want, `${n}.${i}`);
      seen.accrued += want > 0 ? 1 : 0;
    }
    if (so().delivered_qty < so().qty) assert.notEqual(deliver({}), null);
    for (let last = o.bill(orderId); last.ok; last = o.bill(orderId)) assert.equal(o.issue(last.invoiceId).ok, true);
    assert.equal(billed(), BigInt(so().qty) * f, `${n}: left unbilled`);
    assert.equal(rows(false).reduce((t, r) => t + (r.t === 'credit_note' ? -1 : 1) * r.line_total_minor, 0), 1500, `${n}: the charge`);
    assert.equal(db.prepare('SELECT status FROM sales_order').get().status, 'invoiced');
    assert.deepEqual(w.must('billing_link_check', {}).findings, []);
    w.store.close();
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `${what}: ${JSON.stringify(seen)}`);
});
