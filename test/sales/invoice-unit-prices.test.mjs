// @ts-nocheck
/**
 * D315, D00 G1 (critic r1, H1 and L1): a price belongs to its unit, and what an order still allows is counted exactly in
 * every unit. One order against one invoice first, then random orders over many. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { convertedPrice, priceInUnit, samePriceAcrossUnits } from '../../dist/core/sales/unitMath.js';

const PIECE = { unitNum: null, unitDen: null };
const UNITS = { piece: { unit: 'piece', unitNum: 1, unitDen: 1 }, box: { unit: 'box', unitNum: 12, unitDen: 1 }, pallet: { unit: 'pallet', unitNum: 144, unitDen: 1 }, third: { unit: 'third', unitNum: 1, unitDen: 3 } };
const edit = (w, documentId, ...ops) => w.run('document_edit', { documentId, ops });
const lineOf = (w, documentId) => w.must('get_document', { documentId }).lines[0];

/** An article counted in pieces and sold in boxes of 12, pallets of 144 and thirds of a piece. */
function world() {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  for (const name of ['box', 'pallet', 'third']) w.must('item_unit_set', { itemId, unit: name, num: UNITS[name].unitNum, den: UNITS[name].unitDen, idempotencyKey: name });
  const order = (unit, quantityMilli, unitPriceMinor) => confirmedOrder(w, [{ itemId, description: 'Mineral', taxCode: 'UST81', quantityMilli, unitPriceMinor, ...(unit === 'piece' ? {} : UNITS[unit]) }]);
  const bill = (salesOrderId) => w.run('sales_order_invoice', { salesOrderId, idempotencyKey: w.key('i') });
  return { w, itemId, order, bill };
}
const codes = (r) => (r.warnings ?? []).map((x) => x.code);

test('one conversion: exact, or rounded once half away from zero; the comparison takes that price and no neighbour', () => {
  const box = { unitNum: 12, unitDen: 1 };
  assert.deepEqual(priceInUnit(1200, box, PIECE), { priceMinor: 100, exact: true });
  assert.deepEqual(priceInUnit(100, PIECE, box), { priceMinor: 1200, exact: true });
  assert.deepEqual(priceInUnit(1206, box, PIECE), { priceMinor: 101, exact: false }, '100.5 is rounded up');
  assert.deepEqual(priceInUnit(-1206, box, PIECE), { priceMinor: -101, exact: false });
  assert.deepEqual(priceInUnit(7, { unitNum: 1, unitDen: 3 }, { unitNum: 5, unitDen: 2 }), { priceMinor: 53, exact: false }, '7 a third is 21 a piece is 52.5');
  const order = { itemId: 'i', ...box, priceMinor: 1206 };
  for (const [priceMinor, same] of [[100, false], [101, true], [102, false], [1206, false]]) assert.equal(samePriceAcrossUnits({ itemId: 'i', ...PIECE, priceMinor }, order), same, String(priceMinor));
  assert.equal(samePriceAcrossUnits({ itemId: 'j', ...PIECE, priceMinor: 1206 }, order), true, 'two articles have no common unit');
  assert.deepEqual(convertedPrice(144000, 10000, { unit: 'pallet', unitNum: 144, unitDen: 1 }, { unit: 'piece', ...PIECE }), { fromUnit: 'pallet', toUnit: 'piece', beforeMinor: 10000, afterMinor: 69, exact: false, differenceMinor: -64 });
});

test('a rounded price is named with both prices and the difference, issues without a reason, and the way back is the first price', () => {
  const { w, order, bill } = world();
  const { invoiceId } = bill(order('pallet', 1000, 10000));
  const lineId = lineOf(w, invoiceId).id;
  const there = edit(w, invoiceId, { op: 'line_set', lineId, fields: { unit: 'piece', quantityMilli: 144000 } });
  const said = { lineId, position: 1, fromUnit: 'pallet', toUnit: 'piece', beforeMinor: 10000, afterMinor: 69, exact: false, differenceMinor: -64 };
  assert.deepEqual([there.lines[0].unitPriceMinor, there.lines[0].priceOrigin, there.priceConverted, there.warnings], [69, 'source', [said], [{ code: 'price_rounded', lines: [said], count: 1 }]]);
  const back = edit(w, invoiceId, { op: 'line_set', lineId, fields: { ...UNITS.pallet, quantityMilli: 1000 } });
  assert.deepEqual([back.lines[0].unitPriceMinor, codes(back)], [10000, []]);
  edit(w, invoiceId, { op: 'line_set', lineId, fields: { unit: 'piece', quantityMilli: 144000 } });
  for (const unitPriceMinor of [70, 68, 10000]) {
    edit(w, invoiceId, { op: 'line_set', lineId, fields: { unitPriceMinor } });
    assert.equal(w.run('issue_invoice', { invoiceId, idempotencyKey: `x${unitPriceMinor}` }).error, 'order_line_differs', String(unitPriceMinor));
  }
  edit(w, invoiceId, { op: 'line_set', lineId, fields: { unitPriceMinor: 69 } });
  assert.equal(w.must('issue_invoice', { invoiceId, idempotencyKey: 'y' }).document.subtotalMinor, 9936);
});

test('every way to change a unit follows the origin of the price: from the list asked again, from a source converted, typed kept and named', () => {
  const { w, itemId, order, bill } = world();
  const send = (l, change) => ({ id: l.id, itemId, description: 'Mineral', quantityMilli: 1000, unitPriceMinor: l.unitPriceMinor, taxCode: 'UST81', ...change });
  const create = (line, type = 'invoice') => w.must('create_document', { type, contactId: w.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli: 1000, taxCode: 'UST81', ...line }], idempotencyKey: w.key('d') });
  const typed = () => create({ ...UNITS.box, unitPriceMinor: 1100 });
  const paths = {
    document_edit: (id, l) => edit(w, id, { op: 'line_set', lineId: l.id, fields: { unit: 'piece' } }),
    update_document: (id, l) => w.run('update_document', { documentId: id, patch: { lines: [send(l, UNITS.piece)] }, idempotencyKey: w.key('u') }),
  };
  for (const [name, change] of Object.entries(paths)) {
    const kept = typed();
    const r = change(kept.document.id, kept.lines[0]);
    assert.deepEqual([r.lines[0].unitPriceMinor, lineOf(w, kept.document.id).priceOrigin, r.warnings], [1100, 'typed', [{ code: 'price_kept', lines: [{ lineId: kept.lines[0].id, position: 1, priceMinor: 1100, fromUnit: 'box', toUnit: 'piece' }], count: 1 }]], name);
    const { invoiceId } = bill(order('box', 1000, 1100));
    const s = change(invoiceId, lineOf(w, invoiceId));
    assert.deepEqual([s.lines[0].unitPriceMinor, lineOf(w, invoiceId).priceOrigin, codes(s)], [92, 'source', ['price_rounded', 'order_reduced']], name);
    const listed = create({ unit: 'box', fillFromItem: true });
    const l = change(listed.document.id, listed.lines[0]);
    assert.deepEqual([listed.lines[0].unitPriceMinor, l.lines[0].unitPriceMinor, lineOf(w, listed.document.id).priceOrigin], [1200, 100, 'calculated'], name);
    // A duplicate keeps where the price came from, so it follows the same rule.
    const dup = w.must('duplicate_document', { documentId: invoiceId, idempotencyKey: w.key('dup') });
    const again = edit(w, dup.document.id, { op: 'line_set', lineId: dup.lines[0].id, fields: { ...UNITS.box } });
    // US-A10.32: it bills no order, but it remembers what the price was agreed at: 11.00 a box, not twelve times 0.92.
    assert.deepEqual([again.priceConverted[0].beforeMinor, again.priceConverted[0].afterMinor, codes(again)], [1100, 1100, []], name);
  }
  const q = w.must('quotes_create', { contactId: w.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli: 1000, taxCode: 'UST81', ...UNITS.box, unitPriceMinor: 1100 }], idempotencyKey: 'q' });
  const quoteId = q.document.id;
  const kept = w.must('quotes_update', { quoteId, patch: { lines: [send(q.lines[0], UNITS.piece)] }, idempotencyKey: 'qu' });
  assert.deepEqual([kept.lines[0].unitPriceMinor, codes(kept)], [1100, ['price_kept']]);
  // A quote that was copied carries the price of its source.
  w.store.db.prepare("UPDATE document_line SET price_origin = 'source' WHERE document_id = ?").run(quoteId);
  const moved = w.must('quotes_update', { quoteId, patch: { lines: [send({ ...q.lines[0], unitPriceMinor: 1100 }, UNITS.box)] }, idempotencyKey: 'qv' });
  assert.deepEqual([moved.lines[0].unitPriceMinor, lineOf(w, quoteId).priceOrigin, moved.priceConverted.map((c) => [c.fromUnit, c.toUnit, c.exact])], [13200, 'source', [['piece', 'box', true]]]);
  // Converted into an invoice, the price is the quote's and follows the unit there too.
  w.must('quotes_send', { quoteId, idempotencyKey: 'qs' });
  w.must('quotes_accept', { quoteId, idempotencyKey: 'qa' });
  const inv = w.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice', idempotencyKey: 'qc' });
  const invoiceId = inv.document?.id ?? inv.invoice?.id ?? inv.documentId;
  const piece = edit(w, invoiceId, { op: 'line_set', lineId: lineOf(w, invoiceId).id, fields: { unit: 'piece' } });
  assert.deepEqual([piece.lines[0].unitPriceMinor, codes(piece)], [1100, []]);
});

test('documents.reprice_lines = keep: the price of the pick is carried into the unit, never left per box on a piece', () => {
  const { w, itemId } = world();
  w.must('settings_set', { key: 'documents.reprice_lines', value: 'keep', idempotencyKey: 'k' });
  const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'd' });
  const r = edit(w, d.document.id, { op: 'line_set', lineId: d.lines[0].id, fields: { unit: 'piece' } });
  assert.deepEqual([d.lines[0].unitPriceMinor, r.lines[0].unitPriceMinor, r.lines[0].priceOrigin], [1200, 100, 'calculated']);
});

test('the last piece of a pallet billed by the piece is offered as a piece, and the order is then billed', () => {
  const { w, order, bill } = world();
  const orderId = order('pallet', 1000, 14400);
  const first = bill(orderId).invoiceId;
  const r = edit(w, first, { op: 'line_set', lineId: lineOf(w, first).id, fields: { unit: 'piece', quantityMilli: 143000 } });
  assert.equal(r.lines[0].unitPriceMinor, 100);
  const rest = bill(orderId);
  const line = lineOf(w, rest.invoiceId);
  assert.deepEqual([line.quantityMilli, line.unit ?? null, line.unitPriceMinor], [1000, null, 100], JSON.stringify(rest));
  assert.equal(bill(orderId).error, 'nothing_to_invoice');
  for (const invoiceId of [first, rest.invoiceId]) w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('is') });
  assert.equal(w.must('sales_order_get', { salesOrderId: orderId }).salesOrder.status, 'invoiced');
  assert.deepEqual(w.must('billing_link_check', {}).findings, []);
});

test('a price that rounds away to 0.00 in the new unit is no rounding: the issue asks for a reason', () => {
  const { w, order, bill } = world();
  const { invoiceId } = bill(order('pallet', 1000, 60));
  const there = edit(w, invoiceId, { op: 'line_set', lineId: lineOf(w, invoiceId).id, fields: { ...UNITS.piece, quantityMilli: 144000 } });
  assert.deepEqual([there.lines[0].unitPriceMinor, there.warnings[0].code], [0, 'price_rounded']);
  const r = w.run('issue_invoice', { invoiceId, idempotencyKey: 'x' });
  assert.deepEqual([r.error, r.deviations?.map((d) => [d.field, d.order, d.invoice])], ['order_line_differs', [['unitPriceMinor', 60, 0]]]);
});

test('random orders billed in other units over several invoices, with price changes, credits and Stornos: never more than ordered, never another value unasked', () => {
  let s = Number(process.env.TILL_UNIT_SEED ?? 77);
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const base = (l) => (l.quantity_milli * (l.unit_num ?? 1)) / (l.unit_den ?? 1);
  const seen = { asked: 0, over: 0, issued: 0, credits: 0, cancelled: 0, full: 0 };
  for (let n = 0; n < 10; n += 1) {
    const { w, order, bill } = world();
    const unit = pick(['piece', 'box', 'pallet', 'third']);
    const quantity = { piece: 144000, box: 7000, pallet: 1000, third: 90000 }[unit];
    const price = pick([100, 1200, 1234, 14400, 1207]);
    const orderId = order(unit, quantity, price);
    const ordered = base({ quantity_milli: quantity, unit_num: UNITS[unit].unitNum, unit_den: UNITS[unit].unitDen });
    // Every line that counts: its quantity in pieces, minus issued credits.
    const billed = () => {
      const of = (type, status) => w.store.db.prepare(`SELECT l.* FROM document_line l JOIN document d ON d.id = l.document_id JOIN so_line_invoice x ON x.invoice_line_id = l.id WHERE d.type = ? AND d.status NOT IN (${status})`).all(type).reduce((sum, l) => sum + base(l), 0);
      return of('invoice', "'cancelled'") - of('credit_note', "'cancelled', 'draft'");
    };
    const issued = [];
    const notes = [];
    const reasoned = new Set();
    for (let i = 0; i < 24; i += 1) {
      const act = rnd();
      if (act < 0.7) {
        const r = bill(orderId);
        if (!r.ok) {
          assert.equal(r.error, 'nothing_to_invoice');
          assert.ok(Math.abs(billed() - ordered) < 1e-6, `nothing left at ${billed()} of ${ordered}`);
          seen.full += 1;
          if (issued.length === 0) break;
        } else {
          const id = r.invoiceId;
          const l = lineOf(w, id);
          if (rnd() < 0.8) {
            const to = pick(['piece', 'box', 'pallet', 'third']);
            edit(w, id, { op: 'line_set', lineId: l.id, fields: { ...UNITS[to], quantityMilli: { piece: pick([1000, 5000, 37000, 144000]), box: pick([1000, 3000]), pallet: pick([250, 1000]), third: pick([3000, 9000]) }[to], ...(rnd() < 0.3 ? { unitPriceMinor: pick([price, 100, 99]) } : {}) } });
          }
          const now = w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ?').get(id);
          const due = priceInUnit(price, { unitNum: UNITS[unit].unitNum, unitDen: UNITS[unit].unitDen }, { unitNum: now.unit_num, unitDen: now.unit_den }).priceMinor;
          let done = w.run('issue_invoice', { invoiceId: id, idempotencyKey: w.key('x') });
          if (done.error === 'order_line_differs') {
            assert.ok(now.unit_price_minor !== due || due === 0, 'asked for the order price itself');
            seen.asked += 1;
            reasoned.add(id);
            done = w.run('issue_invoice', { invoiceId: id, overrideReason: 'Abgemacht', idempotencyKey: w.key('x') });
          }
          if (done.error === 'exceeds_order' || done.error === 'invalid_line') {
            if (done.error === 'invalid_line') assert.ok(now.line_total_minor === 0 && reasoned.has(id), 'a price that rounds to nothing is asked about first');
            else assert.ok(billed() > ordered + 1e-6, `${billed()} of ${ordered} is not too much`);
            seen.over += 1;
            w.must('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: w.key('dc') });
          } else {
            assert.equal(done.ok, true, JSON.stringify(done));
            if (!reasoned.has(id)) assert.ok(now.unit_price_minor === due && due > 0, 'another price needs a reason');
            issued.push(id);
            seen.issued += 1;
          }
        }
      } else if (act < 0.85 && issued.length > 0) {
        const id = pick(issued);
        const l = w.store.db.prepare('SELECT l.*, x.so_line_id FROM document_line l JOIN so_line_invoice x ON x.invoice_line_id = l.id WHERE l.document_id = ?').get(id);
        const half = Math.floor(l.quantity_milli / 2000) * 1000 || l.quantity_milli;
        const c = w.run('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: half, soLineId: l.so_line_id }], idempotencyKey: w.key('c') });
        if (c.ok) {
          const noteId = c.creditNote?.id ?? c.document?.id ?? c.documentId;
          const done = w.run('issue_credit_note', { creditNoteId: noteId, idempotencyKey: w.key('ci') });
          if (done.ok) {
            notes.push(noteId);
            seen.credits += 1;
          }
        }
      } else if (notes.length > 0) {
        const noteId = notes.pop();
        const back = w.run('transition_document', { documentId: noteId, to: 'cancelled', idempotencyKey: w.key('cc') });
        if (back.ok) seen.cancelled += 1;
        else notes.push(noteId);
      }
      assert.ok(billed() <= ordered + 1e-6, `seed ${n}.${i}: ${billed()} pieces billed of ${ordered}`);
    }
    w.store.close();
  }
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `${what} never happened: ${JSON.stringify(seen)}`);
});
