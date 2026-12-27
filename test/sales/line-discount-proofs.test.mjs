// @ts-nocheck
/**
 * D04.3a (spec D04 §4.10 point 11, rows 3 and 4): random orders through the book against a second calculator, written from the
 * paper and sharing no line with the engine, and the hard cases that need units, eras or an issue. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ordered, pct, piece, shop } from './line-discount-support.mjs';
import { book, confirmedOrder, deliver, lineRows, stockItem } from './so-w0-support.mjs';

// ---- the second calculator: whole pieces, fractions as pairs, one rounding, half away from zero ----
const half = (n, d) => { const q = n / d; const r = n % d; return 2n * r >= d ? q + 1n : q; };
const agreed = (o, x) => {
  const gross = BigInt(x) * BigInt(o.price);
  const v = BigInt(o.value);
  if (o.kind === 'percent') return Number(gross - half(gross * v, 10000n));
  if (o.kind === 'amount') return Number(gross - half(v * BigInt(Math.min(x, o.typedFor)), BigInt(o.typedFor)));
  const net = gross - half(v * BigInt(x), BigInt(o.typedFor));
  return net < 0n ? 0 : Number(net);
};
const standing = (o, but) => o.docs.filter((d) => d !== but).reduce((s, d) => ({ q: s.q + d.q - d.backQ, net: s.net + d.net - d.back }), { q: 0, net: 0 });
const orderNet = (o, s = standing(o)) => Math.max(s.net, Math.min(s.net + (o.q - s.q) * o.price, agreed(o, o.q)));
const nextPart = (o, q, but) => {
  const s = standing(o, but);
  const open = orderNet(o, s) - s.net;
  const rest = o.q - s.q - q;
  if (rest === 0) return open;
  return Math.min(q * o.price, open, Math.max(0, open - rest * o.price, agreed(o, s.q + q) - s.net));
};
const dice = (seed) => { let s = seed; return (n) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return Math.floor((s / 4294967296) * n); }; };

const KINDS = { percent: (v) => ({ percentBp: v }), amount: (v) => ({ amountMinor: v, grows: false }), amount_grows: (v) => ({ amountMinor: v, grows: true }) };
for (const kind of Object.keys(KINDS)) {
  test(`random orders with ${kind}: every part, every order net and every refusal as a second calculator has them`, () => {
    let refused = 0;
    let credits = 0;
    for (let seed = 1; seed <= 70; seed++) {
      const r = dice(seed * 7919);
      const q = 1 + r(9);
      const price = 1 + r(r(3) === 0 ? 30 : 20000);
      const value = 1 + r(kind === 'percent' ? 10000 : q * price);
      const o = { kind, value, price, q, typedFor: q, docs: [] };
      const b = ordered(piece(q * 1000, price, KINDS[kind](value)));
      const at = `${kind}, seed ${seed}: ${JSON.stringify({ q, price, value })}`;
      for (let act = 0; act < 12; act++) {
        const open = o.q - standing(o).q;
        const drafts = o.docs.filter((d) => !d.issued);
        const what = r(8);
        if (what <= 1 && open > 0) {
          const part = 1 + r(open);
          const net = nextPart(o, part);
          o.docs.push({ id: b.bill(part * 1000), q: part, net, issued: false, back: 0, backQ: 0 });
        } else if (what === 2 && drafts.length > 0) {
          const d = drafts[r(drafts.length)];
          const to = 1 + r(o.q + 2);
          const most = o.q - standing(o, d).q;
          if (to > most) {
            const before = b.snapshot();
            const no = b.tooMuch(d.id, to * 1000);
            assert.deepEqual([no.error, no.maxQuantityMilli, no.quantityMilli], ['exceeds_order', most * 1000, to * 1000], at);
            assert.equal(b.snapshot(), before, at);
            refused += 1;
          } else if (to !== d.q) {
            d.net = nextPart(o, to, d);
            d.q = to;
            b.set(d.id, to * 1000);
          }
        } else if (what === 3 && drafts.length > 0) {
          const d = drafts[r(drafts.length)];
          b.drop(d.id);
          o.docs.splice(o.docs.indexOf(d), 1);
        } else if (what === 4 && drafts.length > 0) {
          // An invoice of 0.00 is refused as today: such a draft stays one.
          const d = drafts.find((x) => x.net > 0);
          if (d !== undefined) { b.issue(d.id); d.issued = true; }
        } else if (what === 5) {
          const d = o.docs.find((x) => x.issued && x.backQ < x.q);
          if (d !== undefined) {
            const part = 1 + r(d.q - d.backQ);
            // Point 4: the invoice's part is the whole, its discount in Rappen the amount.
            const share = (n) => n * o.price - Number(half(BigInt(d.q * o.price - d.net) * BigInt(n), BigInt(d.q)));
            const back = share(d.backQ + part) - share(d.backQ);
            if (back > 0) {
              b.credit(d.id, part * 1000);
              credits += 1;
              d.backQ += part;
              d.back += back;
            }
          }
        } else if (what >= 6) {
          const to = Math.max(1, standing(o).q, o.q + r(14) - 6);
          if (to !== o.q) {
            o.q = to;
            const answer = b.raise(to * 1000);
            const warned = (answer.warnings ?? []).find((w) => w.code === 'billed_not_as_agreed');
            const off = orderNet(o) - agreed(o, o.q);
            assert.equal(warned?.lines[0].differenceMinor ?? 0, off, `${at} ${JSON.stringify(answer.warnings)}`);
          }
        }
        assert.deepEqual(o.docs.map((d) => b.net(d.id)[0]), o.docs.map((d) => d.net), `${at}, act ${act}`);
        assert.equal(b.orderNet(), orderNet(o), `${at}, act ${act}`);
        for (const d of o.docs) assert.ok(d.net >= 0 && d.net <= d.q * o.price, at);
      }
      const left = o.q - standing(o).q;
      if (left > 0) {
        const net = nextPart(o, left);
        const id = b.bill();
        assert.deepEqual(b.net(id), [net], at);
        o.docs.push({ id, q: left, net, issued: true, back: 0, backQ: 0 });
      }
      assert.equal(b.links().reduce((sum, l) => sum + l.net, 0), b.orderNet(), `${at}: the parts are the order`);
      b.w.store.db.close(); // 210 open books are 4 GB
    }
    assert.ok(refused > 0 && credits > 0, `the dice reached a refusal (${refused}) and a credit (${credits})`);
  });
}

for (const [name, price, discount, line, link] of [
  ['104.90 less 2 %', 10490, { percentBp: 200 }, 8820, 9252],
  ['105.00 less 10 %', 10500, pct, null, 8505],
]) {
  test(`a pallet of 1'000 at ${name}, 900 pieces of it: the line takes its discount on its own gross, and issues without a deviation`, () => {
    const w = book();
    w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
    w.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: 's2' });
    const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 10, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
    w.must('item_unit_set', { itemId, unit: 'pallet', num: 1000, den: 1, idempotencyKey: 'u' });
    const id = confirmedOrder(w, [{ itemId, description: 'Mineral', taxCode: 'UST81', quantityMilli: 1000, unitPriceMinor: price, unit: 'pallet', unitNum: 1000, unitDen: 1, discount }]);
    const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: 'i' });
    const lineId = w.must('get_document', { documentId: invoiceId }).lines[0].id;
    const r = w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId, fields: { unit: 'piece', quantityMilli: 900000 } }], idempotencyKey: 'e' });
    const [l] = r.lines;
    const gross = 900 * l.unitPriceMinor;
    const [part] = w.store.db.prepare('SELECT net_minor AS net FROM so_line_invoice').all();
    assert.equal(part.net, link);
    // round(line gross x net_minor / gross(q)), counted here once more.
    assert.equal(l.lineTotalMinor, Number(half(BigInt(gross) * BigInt(link), half(BigInt(price) * 900n, 1000n))));
    if (line !== null) assert.deepEqual([gross, l.lineTotalMinor], [9000, line]);
    assert.ok(!(r.warnings ?? []).some((x) => x.code === 'order_line_differs'), JSON.stringify(r.warnings));
    assert.equal(w.must('issue_invoice', { invoiceId, idempotencyKey: 'x' }).document.subtotalMinor, l.lineTotalMinor);
  });
}

test('two VAT eras on one invoice: 3 x 50.00 less 1.00 is two parts, each with its own rate, 149.00 together', () => {
  const w = book();
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81', discount: { amountMinor: 100 } }]);
  const soLineId = lineRows(w, id)[0].id;
  deliver(w, id, locationId, [{ soLineId, qty: 1000 }], { shippedOn: '2023-12-20' });
  deliver(w, id, locationId, undefined, { shippedOn: '2024-01-05' });
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: 'i' });
  const lines = w.must('get_document', { documentId: invoiceId }).lines;
  assert.deepEqual(lines.map((l) => [l.quantityMilli, l.lineTotalMinor, l.discountMinor]), [[1000, 4967, 33], [2000, 9933, 67]]);
  assert.deepEqual(w.store.db.prepare('SELECT qty, net_minor AS net FROM so_line_invoice ORDER BY qty').all().map((r) => ({ ...r })), [{ qty: 1000, net: 4967 }, { qty: 2000, net: 9933 }]);
});

test('the setting changed under an amount: a line typed before keeps its kind, its quantity moves it as it was typed', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100, grows: true }));
  o.must('settings_set', { key: 'documents.discount_on_quantity', value: 'stays' });
  const d = o.doc([o.line(3000, 1000, { amountMinor: 100, grows: true })]).document.id;
  o.set(d, 6000);
  assert.deepEqual(o.columns(d), [{ kind: 'amount_grows', value: 100, qty: 3000, net: 5800 }]);
  o.raise(6000);
  assert.deepEqual([o.orderNet(), o.net(o.bill())], [5800, [5800]]);
});

test('the VAT return: the net stands under 200 and nothing under 235, also with a line at 100 %', () => {
  const s = shop();
  const id = s.doc([s.line(3000, 1000, pct), s.line(1000, 5000, { percentBp: 10000 }), s.line(2000, 41250, { amountMinor: 5000 })]).document.id;
  s.issue(id);
  const { lines } = s.w.must('vat_return', { periodStart: '2026-07-01', periodEnd: '2026-09-30' });
  assert.equal(lines.find((l) => l.code === '200').baseMinor, 2700 + 77500);
  assert.equal(lines.find((l) => l.code === '235'), undefined);
  // One leg per code: VAT counted per line, 2.19 and 62.78.
  assert.equal(lines.find((l) => l.code === '303').taxMinor, 219 + 6278);
});

test('a revised quote carries the discounts, and an accrual booked at the net stands after the order is raised', () => {
  const s = shop();
  const quoteId = s.must('quotes_create', { contactId: s.customer, validUntil: '2027-01-31', lines: [s.line(3000, 1000, { amountMinor: 100, grows: true }), s.line(1000, 1000, pct)] }).document.id;
  s.must('quotes_send', { quoteId });
  const next = s.must('quotes_revise', { quoteId });
  assert.deepEqual(s.columns(next.document.id), s.columns(quoteId));

  const o = ordered({ ...piece(4500, 10000, { amountMinor: 1000 }) });
  o.must('settings_set', { key: 'sales_orders.year_end_accrual', value: 'propose' });
  const proposed = () => o.w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals;
  const [p] = proposed();
  assert.equal(p.amountMinor, 44000);
  const booked = o.w.must('accrual_create', p.accrualCreate);
  const accruals = () => JSON.stringify([o.rows('SELECT * FROM accrual'), o.rows('SELECT * FROM journal_line')]);
  const before = accruals();
  assert.ok(booked.ok);
  o.raise(9000);
  assert.equal(accruals(), before);
});
