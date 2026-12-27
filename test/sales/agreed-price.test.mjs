// @ts-nocheck
/**
 * A10 US-A10.32: a line keeps the price it was agreed at and the unit it was agreed in, beside the price it carries. Every
 * conversion starts there, and the issue judges against it. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';

const FACTORS = { piece: 1, box: 12, gross: 144, pallet: 2400, truck: 5000 };
const U = (unit) => (unit === 'piece' ? { unit } : { unit, unitNum: FACTORS[unit], unitDen: 1 });
const codes = (r) => (r.warnings ?? []).map((x) => x.code);

/** An article counted in pieces and sold in every unit of `FACTORS`; its list price is per gross when `perGross` is given. */
function world({ list = 100, asks = true } = {}) {
  const w = book();
  // Most of these tests watch the question itself; a new book only names the price (D287 point 6).
  if (asks) w.must('settings_set', { key: 'documents.agreed_price_differs', value: 'reason', idempotencyKey: 'asks' });
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: list, defaultTaxCode: 'UST81', idempotencyKey: 'it' }).item.id;
  for (const [unit, num] of Object.entries(FACTORS)) if (num > 1) w.must('item_unit_set', { itemId, unit, num, den: 1, idempotencyKey: unit });
  const line = (unit, quantityMilli, unitPriceMinor) => ({ itemId, description: 'Mineral', taxCode: 'UST81', quantityMilli, unitPriceMinor, ...(unit === 'piece' ? {} : U(unit)) });
  const read = (documentId) => w.must('get_document', { documentId }).lines;
  const row = (documentId, n = 0) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId)[n];
  const agreed = (documentId, n = 0) => {
    const r = row(documentId, n);
    return [r.agreed_price_minor, r.agreed_unit, r.agreed_unit_num, r.agreed_unit_den];
  };
  const set = (documentId, fields, n = 0) => w.run('document_edit', { documentId, ops: [{ op: 'line_set', lineId: read(documentId)[n].id, fields }] });
  const issue = (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('is') });
  const accepted = (lines) => {
    const quoteId = w.must('quotes_create', { contactId: w.contactId, lines, idempotencyKey: w.key('q') }).document.id;
    w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
    w.must('quotes_accept', { quoteId, idempotencyKey: w.key('qa') });
    return quoteId;
  };
  const fromQuote = (lines) => w.must('quotes_convert', { quoteId: accepted(lines), to: 'invoice', target: 'invoice', idempotencyKey: w.key('qc') }).document.id;
  const bill = (salesOrderId) => w.run('sales_order_invoice', { salesOrderId, idempotencyKey: w.key('i') });
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const undo = (documentId) => w.run('document_undo', { documentId, revisionId: w.must('document_history', { documentId }).undoable, idempotencyKey: w.key('un') });
  return { w, itemId, undo, line, read, row, agreed, set, issue, accepted, fromQuote, bill, setting };
}
const freeLine = (unitPriceMinor) => ({ description: 'Transport', quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' });

test('an order, a quote, their duplicate and its undo: the agreed price goes along, and there and back is the first price', () => {
  const o = world();
  const { invoiceId } = o.bill(confirmedOrder(o.w, [o.line('pallet', 1000, 10000)]));
  const quoted = o.fromQuote([o.line('pallet', 1000, 10000), freeLine(5000)]);
  assert.deepEqual(o.agreed(quoted, 1), [5000, null, null, null], 'a line without an article too');
  for (const documentId of [invoiceId, quoted]) {
    assert.deepEqual(o.agreed(documentId), [10000, 'pallet', 2400, 1]);
    const there = o.set(documentId, { unit: 'piece', quantityMilli: 2400000 });
    assert.deepEqual([there.lines[0].unitPriceMinor, o.agreed(documentId), there.priceConverted[0].differenceMinor], [4, [10000, 'pallet', 2400, 1], -400]);
    const copy = o.w.must('duplicate_document', { documentId, idempotencyKey: o.w.key('dup') }).document.id;
    assert.deepEqual([o.row(copy).unit_price_minor, o.agreed(copy)], [4, [10000, 'pallet', 2400, 1]]);
    const truck = o.set(copy, { ...U('truck'), quantityMilli: 1000 });
    assert.deepEqual([truck.lines[0].unitPriceMinor, truck.priceConverted[0].fromUnit, truck.priceConverted[0].exact], [20833, 'pallet', false], 'from the pallet, never 5000 times 0.04');
    assert.equal(o.set(copy, { ...U('pallet'), quantityMilli: 1000 }).lines[0].unitPriceMinor, 10000);
    assert.equal(o.undo(copy).ok, true);
    assert.deepEqual([o.row(copy).unit_price_minor, o.agreed(copy)], [20833, [10000, 'pallet', 2400, 1]]);
    const back = o.set(documentId, { ...U('pallet'), quantityMilli: 1000 });
    assert.deepEqual([back.lines[0].unitPriceMinor, codes(back).includes('price_rounded')], [10000, false]);
  }
});

test('a revision of a quote, an order of A10 and its invoice keep what was agreed; a credit note is never priced again', () => {
  const o = world();
  const quoteId = o.w.must('quotes_create', { contactId: o.w.contactId, lines: [o.line('gross', 1000, 10000)], idempotencyKey: 'q' }).document.id;
  o.w.must('quotes_send', { quoteId, idempotencyKey: 'qs' });
  const revised = o.w.run('quotes_revise', { quoteId, idempotencyKey: 'qr' });
  if (revised.ok) assert.equal(o.row(revised.document.id).unit_price_minor, 10000);
  const order = o.w.must('create_document', { type: 'order', contactId: o.w.contactId, lines: [o.line('gross', 1000, 10000)], idempotencyKey: 'o' }).document.id;
  o.w.must('transition_document', { documentId: order, to: 'issued', idempotencyKey: 'oi' });
  for (const to of ['sent', 'accepted', 'confirmed']) o.w.run('transition_document', { documentId: order, to, idempotencyKey: to });
  const invoiceId = o.w.must('convert_document', { documentId: order, toType: 'invoice', idempotencyKey: 'cv' }).document.id;
  assert.deepEqual(o.agreed(invoiceId), [10000, 'gross', 144, 1]);
  o.set(invoiceId, { unitPriceMinor: 9000 });
  const asked = o.issue(invoiceId);
  assert.deepEqual([asked.error, asked.deviations.map((d) => [d.agreedOn, d.order, d.invoice])], ['order_line_differs', [['order', 10000, 9000]]]);
  assert.equal(o.issue(invoiceId, { overrideReason: 'Abgemacht' }).ok, true);
  assert.equal(o.row(invoiceId).agreed_deviation_reason, 'Abgemacht');
  const credit = o.w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'full', idempotencyKey: 'cn' });
  assert.deepEqual(o.agreed(credit.document.id), [null, null, null, null]);
});

test('documents.agreed_price_differs: reason asks for another price than the quote, warn issues it and names the line', () => {
  // `warn` is what a new book does: nothing is set for it.
  for (const value of ['reason', 'warn']) {
    const o = world({ asks: value === 'reason' });
    const invoiceId = o.fromQuote([o.line('gross', 1000, 10000), freeLine(5000)]);
    o.set(invoiceId, { unitPriceMinor: 9000 });
    o.set(invoiceId, { unitPriceMinor: 0 }, 1);
    const r = o.issue(invoiceId);
    const named = value === 'reason' ? r.deviations : r.warnings.find((x) => x.code === 'agreed_price_differs').lines;
    assert.deepEqual([r.ok, named.map((d) => [d.position, d.soLineId, d.agreedOn, d.order, d.invoice])], [value === 'warn', [[1, null, 'quote', 10000, 9000], [2, null, 'quote', 5000, 0]]], value);
    if (value === 'warn') {
      // Nobody has to say why under `warn`; who does is heard, and the lines are named all the same.
      const other = o.fromQuote([o.line('gross', 1000, 10000)]);
      o.set(other, { unitPriceMinor: 9000 });
      const said = o.issue(other, { overrideReason: 'Rabatt am Telefon' });
      assert.deepEqual([said.ok, said.warnings.some((x) => x.code === 'agreed_price_differs'), o.row(other).agreed_deviation_reason], [true, true, 'Rabatt am Telefon']);
      continue;
    }
    const done = o.issue(invoiceId, { overrideReason: 'Rabatt am Telefon' });
    assert.deepEqual([done.ok, o.row(invoiceId).agreed_deviation_reason, o.row(invoiceId, 1).agreed_deviation_reason], [true, 'Rabatt am Telefon', 'Rabatt am Telefon']);
    assert.equal(o.w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'order_line_override'").get(invoiceId).n, 1);
  }
});

test('the same number in another currency is another price, for an order and for a quote', () => {
  for (const kind of ['order', 'quote', 'warn']) {
    const o = world();
    if (kind === 'warn') o.setting('documents.agreed_price_differs', 'warn');
    o.w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9471', asOf: '2026-07-16', source: 'manual', idempotencyKey: 'fx' });
    const lines = [o.line('box', 1000, 10000)];
    const invoiceId = kind === 'order' ? o.bill(confirmedOrder(o.w, lines)).invoiceId : o.fromQuote(lines);
    const edited = o.w.run('document_edit', { documentId: invoiceId, ops: [{ op: 'set', fields: { currency: 'EUR' } }] });
    assert.equal(edited.ok, true, JSON.stringify(edited));
    const r = o.issue(invoiceId);
    const named = kind === 'warn' ? r.warnings.find((x) => x.code === 'agreed_price_differs').lines : r.deviations;
    assert.deepEqual([r.ok, named.map((d) => [d.field, d.order, d.invoice])], [kind === 'warn', [['currency', 'CHF', 'EUR']]], kind);
    if (kind !== 'warn') assert.equal(o.issue(invoiceId, { overrideReason: 'Kunde zahlt in EUR' }).ok, true);
  }
});

test('a price that is the agreed one rounded into the unit is named at the issue with what it costs, whoever typed it', () => {
  for (const kind of ['order', 'quote', 'duplicate']) {
    for (const typed of [false, true]) {
      const o = world();
      // 14.40 a pallet of 2400 is 0.6 Rappen a piece: at 0.01 the pallet costs 24.00.
      const lines = [o.line('pallet', 1000, 1440)];
      let invoiceId = kind === 'order' ? o.bill(confirmedOrder(o.w, lines)).invoiceId : o.fromQuote(lines);
      if (kind === 'duplicate') invoiceId = o.w.must('duplicate_document', { documentId: invoiceId, idempotencyKey: 'dup' }).document.id;
      o.set(invoiceId, { unit: 'piece', quantityMilli: 2400000, ...(typed ? { unitPriceMinor: 1 } : {}) });
      if (typed) o.set(invoiceId, { unitPriceMinor: 1 });
      const r = o.issue(invoiceId);
      const said = r.warnings?.find((x) => x.code === 'price_rounded')?.lines.map((l) => [l.position, l.fromUnit, l.beforeMinor, l.afterMinor, l.differenceMinor]);
      assert.deepEqual([r.ok, said], [true, [[1, 'pallet', 1440, 1, 960]]], `${kind} ${typed}: ${JSON.stringify(r.warnings ?? r)}`);
    }
  }
});

test('a price that rounded away to 0.00 asks for a reason wherever it came from; a stated 0.00 is a free position', () => {
  const o = world();
  const paths = {
    order: () => o.bill(confirmedOrder(o.w, [o.line('gross', 100000, 50), freeLine(5000)])).invoiceId,
    quote: () => o.fromQuote([o.line('gross', 100000, 50), freeLine(5000)]),
    duplicate: () => o.w.must('duplicate_document', { documentId: paths.quote(), idempotencyKey: o.w.key('dup') }).document.id,
  };
  for (const [name, path] of Object.entries(paths)) {
    const invoiceId = path();
    o.set(invoiceId, { unit: 'piece', quantityMilli: 14400000 });
    const r = o.issue(invoiceId);
    assert.deepEqual([r.error, r.deviations?.map((d) => [d.position, d.order, d.invoice])], ['order_line_differs', [[1, 50, 0]]], name);
    assert.equal(o.issue(invoiceId, { overrideReason: 'Geschenkt' }).ok, true, name);
  }
  // The offer already went out at 0.00 a piece: what it lost on the way stays with the order and its invoice.
  const quoteId = o.w.must('duplicate_document', { documentId: o.accepted([o.line('gross', 100000, 50), freeLine(5000)]), idempotencyKey: 'dq' }).document.id;
  o.w.store.db.prepare("UPDATE document_line SET price_origin = 'source' WHERE document_id = ?").run(quoteId);
  o.set(quoteId, { unit: 'piece', quantityMilli: 14400000 });
  o.w.must('quotes_send', { quoteId, idempotencyKey: 'ds' });
  o.w.must('quotes_accept', { quoteId, idempotencyKey: 'da' });
  const salesOrderId = o.w.must('sales_order_from_quote', { quoteId, idempotencyKey: 'dc' }).salesOrder.id;
  o.w.must('sales_order_confirm', { salesOrderId, idempotencyKey: 'do' });
  o.setting('sales_orders.invoicing_policy', 'ordered');
  const { invoiceId } = o.bill(salesOrderId);
  assert.deepEqual(o.agreed(invoiceId), [50, 'gross', 144, 1]);
  assert.equal(o.issue(invoiceId).error, 'order_line_differs');
  // Stated on the invoice of nobody's quote: a free position, no question.
  const own = o.w.must('create_document', { type: 'invoice', contactId: o.w.contactId, lines: [o.line('piece', 1000, 0), freeLine(5000)], idempotencyKey: 'own' }).document.id;
  assert.equal(o.issue(own).ok, true);
});

test('what ends an agreement: a price of the list, another article, another currency; a typed price does not', () => {
  const o = world();
  const other = o.w.must('create_item', { name: 'Sirup', unit: 'piece', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', idempotencyKey: 'ot' }).item.id;
  const fresh = () => o.fromQuote([o.line('gross', 1000, 10000)]);
  const kept = [10000, 'gross', 144, 1];
  const none = [null, null, null, null];
  const typed = fresh();
  o.set(typed, { unitPriceMinor: 9000 });
  assert.deepEqual(o.agreed(typed), kept);
  const listed = fresh();
  assert.equal(o.set(listed, { price: 'calculated' }).ok, true);
  assert.deepEqual([o.row(listed).unit_price_minor, o.agreed(listed)], [14400, none]);
  assert.equal(o.issue(listed).error, 'order_line_differs', 'the quote still says 100.00');
  const swapped = fresh();
  const l = o.read(swapped)[0];
  o.w.must('update_document', { documentId: swapped, patch: { lines: [{ id: l.id, itemId: other, description: 'Sirup', quantityMilli: 1000, unitPriceMinor: 300, taxCode: 'UST81' }] }, idempotencyKey: 'sw' });
  assert.deepEqual(o.agreed(swapped), none);
  const abroad = fresh();
  assert.equal(o.w.run('update_document', { documentId: abroad, patch: { currency: 'EUR' }, idempotencyKey: 'eu' }).ok, true);
  assert.deepEqual(o.agreed(abroad), none);
});

test('a line stored before the columns reads what was agreed from its order line or from the line of its quote', () => {
  const o = world();
  const { invoiceId } = o.bill(confirmedOrder(o.w, [o.line('gross', 1000, 10000)]));
  const quoted = o.fromQuote([o.line('gross', 1000, 10000)]);
  for (const documentId of [invoiceId, quoted]) {
    o.set(documentId, { unit: 'piece', quantityMilli: 144000 });
    o.w.store.db.prepare('UPDATE document_line SET agreed_price_minor = NULL, agreed_unit = NULL, agreed_unit_num = NULL, agreed_unit_den = NULL, price_origin = NULL WHERE document_id = ?').run(documentId);
    const back = o.set(documentId, { ...U('gross'), quantityMilli: 1000 });
    assert.deepEqual([back.lines[0].unitPriceMinor, back.lines[0].priceOrigin, o.agreed(documentId)], [10000, 'source', [10000, 'gross', 144, 1]]);
    o.set(documentId, { unitPriceMinor: 9000 });
    o.w.store.db.prepare('UPDATE document_line SET agreed_price_minor = NULL WHERE document_id = ?').run(documentId);
    assert.equal(o.issue(documentId).error, 'order_line_differs');
  }
});

test('a free position is credited at most in the quantity it has, at the draft and again at its issue', () => {
  const o = world();
  const invoiceId = o.w.must('create_document', { type: 'invoice', contactId: o.w.contactId, lines: [{ ...o.line('piece', 3000, 0) }, freeLine(5000)], idempotencyKey: 'inv' }).document.id;
  assert.equal(o.issue(invoiceId).ok, true);
  const credit = (quantityMilli) => o.w.run('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines: [{ position: 1, quantityMilli }, { position: 2, quantityMilli: 100 }], idempotencyKey: o.w.key('cn') });
  const close = (r) => o.w.run('issue_credit_note', { creditNoteId: r.document.id, idempotencyKey: o.w.key('ci') });
  const [first, second] = [credit(2000), credit(2000)];
  assert.equal(close(first).ok, true);
  const no = close(second);
  assert.deepEqual([no.error, no.reason, no.position, no.remainingQuantityMilli], ['over_credit', 'line_quantity_over_credit', 1, 1000]);
  assert.deepEqual([credit(2000).error, credit(2000).max], ['invalid_input', 1000]);
  assert.equal(close(credit(1000)).ok, true);
  assert.equal(credit(1).error, 'invalid_input');
});

test('random lives of an agreed price: there and back is the first price, another amount is a named rounding or a reason, and no order bills more than it has', () => {
  let s = Number(process.env.TILL_UNIT_SEED ?? 1);
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const units = Object.keys(FACTORS);
  const seen = { back: 0, rounded: 0, asked: 0, lost: 0, tiny: 0, over: 0, keep: 0, duplicate: 0, order: 0, quote: 0, undone: 0 };
  // Quantities in thousandths of a piece, amounts as fractions of a Rappen: integers, so nothing here is rounded.
  const pieces = (r) => r.quantity_milli * (r.unit_num ?? 1);
  for (let n = 0; n < Number(process.env.TILL_UNIT_RUNS ?? 20); n += 1) {
    const o = world({ list: 7 });
    const kind = ['order', 'quote', 'keep'][n % 3];
    seen[kind] += 1;
    if (kind === 'keep') o.setting('documents.reprice_lines', 'keep');
    if (kind === 'order' && rnd() < 0.5) o.setting('sales_orders.invoicing_policy', 'ordered');
    const unit = pick(kind === 'order' ? ['pallet', 'truck', 'gross'] : ['pallet', 'truck', 'gross', 'box']);
    const price = kind === 'keep' ? 7 * FACTORS[unit] : pick([10000, 1440, 50, 999, 24000, 12345, 1100000]);
    const orderedMilli = pick([1000, 2000]);
    const orderId = kind === 'order' ? confirmedOrder(o.w, [o.line(unit, orderedMilli, price)]) : null;
    const start = () => {
      if (kind === 'order') return o.bill(orderId).invoiceId;
      if (kind === 'quote') return o.fromQuote([o.line(unit, orderedMilli, price)]);
      return o.w.must('create_document', { type: 'invoice', contactId: o.w.contactId, lines: [{ itemId: o.itemId, quantityMilli: orderedMilli, unit, fillFromItem: true }], idempotencyKey: o.w.key('d') }).document.id;
    };
    for (let i = 0; i < 6; i += 1) {
      let id = start();
      if (id === undefined) break;
      let typed = null;
      let linked = kind === 'order';
      let judged = kind !== 'keep';
      for (let step = 0; step < 7; step += 1) {
        const act = rnd();
        if (act < 0.6) {
          const to = pick(units);
          const quantityMilli = to === 'piece' ? pick([1000, 2000, 3000, 144000, 2400000]) : pick([1000, 250, 2000]);
          const r = o.set(id, { ...U(to), quantityMilli });
          assert.equal(r.ok, true, JSON.stringify(r));
          if (typed === null) {
            const num = BigInt(price) * BigInt(FACTORS[to]) * 2n + BigInt(FACTORS[unit]);
            const due = Number(num / (BigInt(FACTORS[unit]) * 2n));
            assert.equal(o.row(id).unit_price_minor, due, `${kind} ${price}/${unit} to ${to}`);
            if (to === unit) seen.back += 1;
          }
        } else if (act < 0.68) {
          typed = pick([price, 1, 5]);
          assert.equal(o.set(id, { unitPriceMinor: typed }).ok, true);
        } else if (act < 0.78 && typed === null) {
          if (o.undo(id).ok) seen.undone += 1;
        } else if (act < 0.82) {
          id = o.w.must('duplicate_document', { documentId: id, idempotencyKey: o.w.key('dup') }).document.id;
          linked = false;
          judged = false;
          seen.duplicate += 1;
        }
      }
      // Often a few pieces of the large unit at the end: less than a thousandth of it.
      if (linked && rnd() < 0.5) o.set(id, { unit: 'piece', quantityMilli: pick([1000, 2000, 3000]) });
      const row = o.row(id);
      if (linked && row.quantity_milli * (row.unit_num ?? 1) < FACTORS[unit]) seen.tiny += 1;
      let done = o.issue(id);
      let reason = false;
      if (done.error === 'order_line_differs') {
        reason = true;
        seen.asked += 1;
        if (row.unit_price_minor === 0) seen.lost += 1;
        done = o.issue(id, { overrideReason: 'Abgemacht' });
      }
      const factor = BigInt(row.unit_num ?? 1);
      // agreed = price / FACTORS[unit] a piece; both sides times 1000 * FACTORS[unit].
      const agreedAmount = BigInt(price) * BigInt(pieces(row));
      const exact = BigInt(price) * factor === BigInt(row.unit_price_minor) * BigInt(FACTORS[unit]);
      if (done.error === 'exceeds_order') {
        assert.ok(linked, 'only an order has a quantity to exceed');
        seen.over += 1;
        o.w.must('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: o.w.key('dc') });
      } else if (done.ok) {
        const named = (done.warnings ?? []).filter((x) => x.code === 'price_rounded').flatMap((x) => x.lines);
        if (!exact && !reason && (judged || typed === null)) {
          assert.equal(named.length, 1, `${kind}: ${row.unit_price_minor} for ${price}/${unit} on factor ${factor} left unnamed`);
          const own = BigInt(row.line_total_minor) * 1000n * BigInt(FACTORS[unit]);
          const off = Number(own - agreedAmount) / (1000 * FACTORS[unit]);
          assert.ok(Math.abs(off - named[0].differenceMinor) <= 1, `said ${named[0].differenceMinor}, is ${off}`);
          seen.rounded += 1;
        }
        if (exact) assert.deepEqual([named.length, reason], [0, false], 'the agreed price itself is neither named nor asked about');
      } else assert.equal(done.error, 'invalid_line', JSON.stringify(done));
      if (kind === 'order') {
        const billed = o.w.store.db.prepare("SELECT l.* FROM document_line l JOIN document d ON d.id = l.document_id JOIN so_line_invoice x ON x.invoice_line_id = l.id WHERE d.status = 'issued'").all().reduce((sum, l) => sum + pieces(l), 0);
        assert.ok(billed <= orderedMilli * FACTORS[unit], `${billed} of ${orderedMilli * FACTORS[unit]} thousandths of a piece`);
      }
    }
    o.w.store.close();
  }
  // The seed of every run meets each case at least once; another seed (TILL_UNIT_SEED) need not.
  if (process.env.TILL_UNIT_SEED === undefined) for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `${what} never happened: ${JSON.stringify(seen)}`);
});
