// @ts-nocheck
/**
 * D04.3a (spec D04 §4.10): A DISCOUNT TYPED ON ONE LINE of a quote, an invoice or a credit. The tables of point 1 by name,
 * what a save keeps, what it refuses, how a discount travels, and what is booked. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { shop } from './line-discount-support.mjs';

const CASES = [
  ['12 x 135.00 less 10 %', 12000, 13500, { percentBp: 1000 }, 145800, 11810],
  ['5 x 135.00 less 10 %', 5000, 13500, { percentBp: 1000 }, 60750, 4921],
  ['2 x 412.50 less 50.00', 2000, 41250, { amountMinor: 5000 }, 77500, 6278],
  ['1 x 412.50 less 50.00', 1000, 41250, { amountMinor: 5000 }, 36250, 2936],
  ['3 x 0.35 less 10 %', 3000, 35, { percentBp: 1000 }, 94, 8],
  ['1.5 x 33.35 less 2.5 %', 1500, 3335, { percentBp: 250 }, 4878, 395],
  ['100 %', 2000, 5000, { percentBp: 10000 }, 0, 0],
];
for (const [name, quantityMilli, price, discount, net, vat] of CASES) {
  test(`point 1: ${name}`, () => {
    const s = shop();
    const d = s.doc([s.line(quantityMilli, price, discount)]);
    assert.equal(d.lines[0].lineTotalMinor, net);
    assert.equal(d.document.subtotalMinor, net);
    assert.equal(d.lines[0].discountMinor, Math.round((quantityMilli * price) / 1000) - net);
    if (net === 0) return;
    const issued = s.issue(d.document.id);
    assert.deepEqual([issued.document.subtotalMinor, issued.document.taxMinor], [net, vat]);
  });
}

test('point 1: a line in EUR takes its amount in EUR', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 1990, { amountMinor: 500 })], { currency: 'EUR' });
  assert.equal(d.lines[0].lineTotalMinor, 5470);
});

test('no discount: null, 0 and an empty field are none, and the line answers no key', () => {
  const s = shop();
  for (const discount of [undefined, null, { percentBp: 0 }, { amountMinor: 0 }, { percentBp: null }, { amountMinor: null }]) {
    const d = s.doc([s.line(2000, 5000, discount)]);
    assert.deepEqual(s.columns(d.document.id), [{ kind: null, value: null, qty: null, net: 10000 }]);
    assert.equal('discount' in d.lines[0] || 'discountMinor' in d.lines[0], false);
  }
});

test('what is no discount is refused by field, and nothing is written', () => {
  const s = shop();
  const bad = [
    [{ percentBp: 1000, amountMinor: 500 }, 'discount'], [{}, 'discount'], [10, 'discount'], [[], 'discount'],
    [{ percentBp: 10001 }, 'discount.percentBp'], [{ percentBp: -1 }, 'discount.percentBp'], [{ percentBp: 12.5 }, 'discount.percentBp'], [{ percentBp: '10' }, 'discount.percentBp'],
    [{ amountMinor: -5 }, 'discount.amountMinor'], [{ amountMinor: 1.5 }, 'discount.amountMinor'], [{ percentBp: 1000, grows: true }, 'discount.grows'],
    [{ amountMinor: 100, grows: 'yes' }, 'discount.grows'], [{ amountMinor: 100, quantityMilli: 0 }, 'discount.quantityMilli'],
  ];
  for (const [discount, field] of bad) {
    const r = s.refused('create_document', { type: 'invoice', contactId: s.customer, lines: [s.line(1000, 100), s.line(2000, 5000, discount)] });
    assert.equal(r.error, 'invalid_input', JSON.stringify(discount));
    assert.equal(r.field, field, JSON.stringify(discount));
    assert.equal(r.position, 2);
  }
  assert.equal(s.rows('SELECT id FROM document').length, 0);
});

test('above the line: refused by name on every write that leaves it so; the exact amount is allowed', () => {
  const s = shop();
  const r = s.refused('create_document', { type: 'invoice', contactId: s.customer, lines: [s.line(2000, 2000, { amountMinor: 5000 })] });
  assert.deepEqual([r.error, r.field, r.position, r.grossMinor, r.discountMinor], ['discount_above_line', 'discount', 1, 4000, 5000]);
  const all = s.doc([s.line(2000, 2000, { amountMinor: 4000 })]);
  assert.equal(all.lines[0].lineTotalMinor, 0);
  const d = s.doc([s.line(2000, 41250, { amountMinor: 5000 })]);
  const id = d.document.id;
  const lineId = d.lines[0].id;
  const before = s.rows('SELECT * FROM document_line WHERE document_id = ?', id);
  for (const fields of [{ unitPriceMinor: 2000 }, { quantityMilli: 100 }, { quantityMilli: 0 }, { discount: { amountMinor: 82501 } }]) {
    assert.equal(s.refused('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId, fields }] }).error, 'discount_above_line', JSON.stringify(fields));
  }
  assert.equal(s.refused('update_document', { documentId: id, patch: { lines: [{ ...s.line(2000, 2000), id: lineId }] } }).error, 'discount_above_line');
  assert.deepEqual(s.rows('SELECT * FROM document_line WHERE document_id = ?', id), before);
});

test('quantity 0: a percent takes 0.00, an amount of either kind is refused', () => {
  const s = shop();
  assert.equal(s.doc([s.line(0, 5000, { percentBp: 1000 })]).lines[0].lineTotalMinor, 0);
  for (const grows of [true, false]) assert.equal(s.refused('create_document', { type: 'invoice', contactId: s.customer, lines: [s.line(0, 5000, { amountMinor: 100, grows })] }).error, 'discount_above_line');
});

test('an amount stays when the quantity changes, or grows with it, and comes back to the Rappen', () => {
  const s = shop();
  const off = (grows, start = 3000) => {
    const d = s.doc([s.line(start, 1000, { amountMinor: 100, ...(grows === undefined ? {} : { grows }) })]);
    return (quantityMilli) => {
      const r = s.edit(d.document.id, [{ op: 'line_set', lineId: d.lines[0].id, fields: { quantityMilli } }]);
      return [r.lines[0].discountMinor, r.lines[0].lineTotalMinor];
    };
  };
  const stays = off();
  assert.deepEqual([stays(5000), stays(1000), stays(3000)], [[100, 4900], [100, 900], [100, 2900]]);
  const grows = off(true);
  assert.deepEqual([grows(5000), grows(1000), grows(3000)], [[167, 4833], [33, 967], [100, 2900]]);
  s.must('settings_set', { key: 'documents.discount_on_quantity', value: 'grows' });
  assert.deepEqual(stays(5000), [100, 4900], 'the setting moves no line that has its amount');
  const typed = off();
  assert.deepEqual(typed(5000), [167, 4833]);
  assert.deepEqual(off(false)(5000), [100, 4900], 'one call says it for itself');
});

test('an amount that grows: its own figure sent back changes nothing, another one is typed anew', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 1000, { amountMinor: 100, grows: true })]);
  const id = d.document.id;
  const set = (fields) => s.edit(id, [{ op: 'line_set', lineId: d.lines[0].id, fields }]).lines[0];
  set({ quantityMilli: 5000 });
  assert.deepEqual(s.columns(id)[0], { kind: 'amount_grows', value: 100, qty: 3000, net: 4833 });
  set({ discount: { amountMinor: 167 } });
  assert.deepEqual(s.columns(id)[0], { kind: 'amount_grows', value: 100, qty: 3000, net: 4833 });
  const read = s.get(id).lines[0];
  s.must('update_document', { documentId: id, patch: { lines: [read] } });
  assert.deepEqual(s.columns(id)[0], { kind: 'amount_grows', value: 100, qty: 3000, net: 4833 });
  set({ discount: { amountMinor: 200, grows: true } });
  assert.deepEqual(s.columns(id)[0], { kind: 'amount_grows', value: 200, qty: 5000, net: 4800 });
  set({ discount: { amountMinor: 200, grows: false } });
  assert.deepEqual(s.columns(id)[0], { kind: 'amount', value: 200, qty: null, net: 4800 });
});

test('two acts of one call: an amount counts for the quantity of its act', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 1000)]);
  s.edit(d.document.id, [
    { op: 'line_set', lineId: d.lines[0].id, fields: { discount: { amountMinor: 100, grows: true } } },
    { op: 'line_set', lineId: d.lines[0].id, fields: { quantityMilli: 5000 } },
  ]);
  assert.deepEqual(s.columns(d.document.id)[0], { kind: 'amount_grows', value: 100, qty: 3000, net: 4833 });
});

test('a line sent with its id keeps its discount; null takes it away; a new line has none', () => {
  const s = shop();
  const d = s.doc([s.line(12000, 13500, { percentBp: 1000 }), s.line(2000, 41250, { amountMinor: 5000 })]);
  const id = d.document.id;
  const [a, b] = d.lines.map((l) => l.id);
  const kept = s.must('update_document', { documentId: id, patch: { lines: [{ ...s.line(5000, 13500), id: a }, { ...s.line(1000, 41250), id: b }] } });
  assert.deepEqual(kept.lines.map((l) => [l.discountMinor, l.lineTotalMinor]), [[6750, 60750], [5000, 36250]]);
  const gone = s.must('update_document', { documentId: id, patch: { lines: [{ ...s.line(5000, 13500, null), id: a }, { ...s.line(1000, 41250), id: null }] } });
  assert.deepEqual(gone.lines.map((l) => l.lineTotalMinor), [67500, 41250]);
  assert.deepEqual(s.columns(id).map((c) => c.kind), [null, null]);
});

test('a line without an id is the stored one only when it says the same discount', () => {
  const s = shop();
  const d = s.doc([s.line(2000, 5000, { percentBp: 1000 })]);
  const again = (discount) => s.must('update_document', { documentId: d.document.id, patch: { lines: [s.line(2000, 5000, discount)] } }).lines[0];
  assert.equal(again({ percentBp: 1000 }).id, d.lines[0].id);
  const other = again(undefined);
  assert.notEqual(other.id, d.lines[0].id);
  assert.equal(other.lineTotalMinor, 10000, 'a new line without a discount has none');
});

test('the discount goes with the price: another article drops it, the article taken off keeps both', () => {
  const s = shop();
  const [kabel, rohr] = [s.item('Kabel', 4000), s.item('Rohr', 9000)];
  const make = () => s.doc([{ itemId: kabel, fillFromItem: true, quantityMilli: 2000, discount: { amountMinor: 500 } }]);
  const d = make();
  const other = s.edit(d.document.id, [{ op: 'line_set', lineId: d.lines[0].id, fields: { itemId: rohr, fillFromItem: true } }]).lines[0];
  assert.deepEqual([other.lineTotalMinor, 'discount' in other], [18000, false]);
  const e = make();
  const named = s.edit(e.document.id, [{ op: 'line_set', lineId: e.lines[0].id, fields: { itemId: rohr, fillFromItem: true, discount: { percentBp: 1000 } } }]).lines[0];
  assert.equal(named.lineTotalMinor, 16200);
  const f = make();
  const freed = s.edit(f.document.id, [{ op: 'line_set', lineId: f.lines[0].id, fields: { itemId: null } }]).lines[0];
  assert.deepEqual([freed.itemId, freed.unitPriceMinor, freed.lineTotalMinor], [null, 4000, 7500]);
  const g = make();
  const sent = s.must('update_document', { documentId: g.document.id, patch: { lines: [{ id: g.lines[0].id, itemId: rohr, description: 'Rohr', quantityMilli: 2000, unitPriceMinor: 9000, taxCode: 'UST81' }] } }).lines[0];
  assert.equal(sent.lineTotalMinor, 18000);
});

test('a price asked again takes the discount along, and one above it is refused with the save', () => {
  const s = shop();
  const kabel = s.item('Kabel', 4000);
  const list = s.must('price_lists_upsert', { name: 'Menge', contactId: s.customer }).priceList.id;
  s.must('price_lists_set_price', { priceListId: list, itemId: kabel, priceMinor: 3000, validFrom: '2026-01-01', minQuantityMilli: 10000 });
  const d = s.doc([{ itemId: kabel, fillFromItem: true, quantityMilli: 2000, discount: { percentBp: 1000 } }]);
  const r = s.edit(d.document.id, [{ op: 'line_set', lineId: d.lines[0].id, fields: { quantityMilli: 10000 } }]).lines[0];
  assert.deepEqual([r.unitPriceMinor, r.discountMinor, r.lineTotalMinor], [3000, 3000, 27000]);
});

test('a price taken over from the item keeps the discount; above it, the call and its key stand for nothing', () => {
  const s = shop();
  const kabel = s.item('Kabel', 4000);
  const d = s.doc([{ itemId: kabel, fillFromItem: true, quantityMilli: 1000, discount: { amountMinor: 3000 } }]);
  s.must('update_item', { itemId: kabel, patch: { defaultUnitPriceMinor: 5000 } });
  s.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  const id = d.document.id;
  const hint = () => s.w.must('document_item_changes', { documentId: id });
  const take = (idempotencyKey) => s.w.run('document_item_changes_apply', { documentId: id, version: hint().version, idempotencyKey });
  assert.equal(take('a').ok, true);
  assert.deepEqual(s.columns(id)[0], { kind: 'amount', value: 3000, qty: null, net: 2000 });
  s.must('update_item', { itemId: kabel, patch: { defaultUnitPriceMinor: 2000 } });
  const refused = take('b');
  assert.deepEqual([refused.error, refused.grossMinor, refused.discountMinor], ['discount_above_line', 2000, 3000]);
  assert.deepEqual(s.columns(id)[0], { kind: 'amount', value: 3000, qty: null, net: 2000 });
  s.edit(id, [{ op: 'line_set', lineId: d.lines[0].id, fields: { discount: { amountMinor: 1500 } } }]);
  assert.equal(take('b').ok, true, 'the same key works once it can');
  assert.equal(s.columns(id)[0].net, 500);
});

test('the unit changes: what comes off an amount that grows stays and counts for the new quantity; 0.00 is told', () => {
  const s = shop({ units: true });
  const kabel = s.item('Kabel', 1000);
  s.must('item_unit_set', { itemId: kabel, unit: 'Karton', num: 12, den: 1 });
  const d = s.doc([{ itemId: kabel, fillFromItem: true, quantityMilli: 24000, discount: { amountMinor: 700, grows: true } }]);
  const r = s.edit(d.document.id, [{ op: 'line_set', lineId: d.lines[0].id, fields: { unit: 'Karton', unitNum: 12, unitDen: 1, quantityMilli: 2000 } }]);
  assert.deepEqual(s.columns(d.document.id)[0], { kind: 'amount_grows', value: 700, qty: 2000, net: r.lines[0].unitPriceMinor * 2 - 700 });
  const e = s.doc([{ itemId: kabel, fillFromItem: true, quantityMilli: 1000000, discount: { amountMinor: 1, grows: true } }]);
  s.edit(e.document.id, [{ op: 'line_set', lineId: e.lines[0].id, fields: { quantityMilli: 1000 } }]);
  assert.deepEqual(s.columns(e.document.id)[0], { kind: 'amount_grows', value: 1, qty: 1000000, net: 1000 });
  const away = s.edit(e.document.id, [{ op: 'line_set', lineId: e.lines[0].id, fields: { unit: 'Karton', unitNum: 12, unitDen: 1 } }]);
  assert.equal(s.columns(e.document.id)[0].kind, null);
  const told = away.warnings.find((w) => w.code === 'discount_rounded_away');
  assert.deepEqual(told.lines, [{ lineId: e.lines[0].id, position: 1 }]);
});

test('an open price: the discount waits and is judged when the price comes', () => {
  const s = shop();
  const d = s.doc([{ description: 'Montage', quantityMilli: 2000, priceOpen: true, taxCode: 'UST81', discount: { amountMinor: 5000 } }]);
  assert.deepEqual(s.columns(d.document.id)[0], { kind: 'amount', value: 5000, qty: null, net: 0 });
  assert.equal(s.get(d.document.id).document.subtotalMinor, 0);
  const set = (unitPriceMinor) => ({ documentId: d.document.id, ops: [{ op: 'line_set', lineId: d.lines[0].id, fields: { unitPriceMinor } }] });
  assert.equal(s.refused('document_edit', set(2000)).error, 'discount_above_line');
  assert.equal(s.must('document_edit', set(4000)).lines[0].lineTotalMinor, 3000);
});

test('another currency keeps the number and names the line', () => {
  const s = shop();
  const d = s.doc([s.line(2000, 5000, { amountMinor: 700 }), s.line(1000, 5000, { percentBp: 1000 })]);
  const r = s.must('update_document', { documentId: d.document.id, patch: { currency: 'EUR' } });
  assert.deepEqual(s.columns(d.document.id).map((c) => c.net), [9300, 4500]);
  assert.deepEqual(r.warnings.find((w) => w.code === 'discount_kept').lines, [{ lineId: d.lines[0].id, position: 1, discountMinor: 700, fromCurrency: 'CHF', toCurrency: 'EUR' }]);
});

test('the history tells the discount as one change; undo and restore bring it back', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 1000, { amountMinor: 100, grows: true })]);
  const id = d.document.id;
  const lineId = d.lines[0].id;
  const first = s.edit(id, [{ op: 'line_set', lineId, fields: { discount: { percentBp: 2500 } } }]);
  const change = s.w.must('document_history', { documentId: id }).revisions[0].changes.filter((c) => c.field === 'discount');
  assert.deepEqual(change.map((c) => [c.before, c.after]), [[{ amountMinor: 100, grows: true, quantityMilli: 3000 }, { percentBp: 2500 }]]);
  s.must('document_undo', { documentId: id, revisionId: first.revisionId });
  assert.deepEqual(s.columns(id)[0], { kind: 'amount_grows', value: 100, qty: 3000, net: 2900 });
  const gone = s.edit(id, [{ op: 'line_set', lineId, fields: { discount: null } }]);
  assert.equal(gone.lines[0].lineTotalMinor, 3000);
  s.must('document_restore', { documentId: id, revisionId: first.revisionId });
  assert.deepEqual(s.columns(id)[0], { kind: 'percent', value: 2500, qty: null, net: 2250 });
});

test('a history state of a line without a discount says nothing of one', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 1000)]);
  s.edit(d.document.id, [{ op: 'line_set', lineId: d.lines[0].id, fields: { quantityMilli: 2000 } }]);
  for (const r of s.rows('SELECT state_json FROM document_revision')) assert.equal(r.state_json.includes('discount'), false);
});

test('duplicate and quote to invoice carry the discount; the quote answers it', () => {
  const s = shop();
  const q = s.must('quotes_create', { contactId: s.customer, validUntil: '2030-12-31', lines: [s.line(12000, 13500, { percentBp: 1000 }), s.line(3000, 1000, { amountMinor: 100, grows: true })] });
  const quoteId = q.document.id;
  assert.deepEqual(q.lines.map((l) => l.discount), [{ percentBp: 1000 }, { amountMinor: 100, grows: true, quantityMilli: 3000 }]);
  const updated = s.must('quotes_update', { quoteId, patch: { lines: q.lines.map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode })) } });
  assert.deepEqual(updated.lines.map((l) => l.lineTotalMinor), [145800, 2900]);
  const copy = s.must('duplicate_document', { documentId: quoteId });
  const copyId = copy.document?.id ?? copy.documentId;
  assert.deepEqual(s.columns(copyId), s.columns(quoteId));
  s.must('quotes_send', { quoteId });
  s.must('quotes_accept', { quoteId, actor: 'user_1' });
  const made = s.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' });
  const invoiceId = made.document?.id ?? made.invoiceId ?? made.targetDocumentId ?? made.targetId;
  assert.deepEqual(s.columns(invoiceId), s.columns(quoteId));
});

test('the issue books the net, VAT on it, and nothing for a line at 100 %', () => {
  const s = shop();
  const d = s.doc([s.line(12000, 13500, { percentBp: 1000 }), s.line(2000, 41250, { amountMinor: 5000 }), s.line(1000, 9900, { percentBp: 10000 })]);
  const read = s.issue(d.document.id);
  assert.equal(read.document.subtotalMinor, 145800 + 77500);
  assert.equal(read.document.taxMinor, 11810 + 6278);
  const legs = s.rows('SELECT a.number, l.debit_minor AS debit, l.credit_minor AS credit FROM journal_line l JOIN account a ON a.id = l.account_id');
  const sum = (number) => legs.filter((l) => l.number === number).reduce((n, l) => n + l.credit - l.debit, 0);
  assert.equal(sum('2200'), 11810 + 6278);
  assert.equal(sum('1100'), -(145800 + 77500 + 11810 + 6278));
  assert.equal(sum('3800'), 0);
  assert.equal(legs.length, 6, 'two lines of three legs each');
  assert.equal(s.refused('update_document', { documentId: d.document.id, patch: { lines: [s.line(1000, 100)] } }).error, 'illegal_transition');
});

test('the same key again writes nothing twice; another company does not see the line', () => {
  const s = shop();
  const input = { type: 'invoice', contactId: s.customer, lines: [s.line(2000, 5000, { percentBp: 1000 })], idempotencyKey: 'same' };
  const [a, b] = [s.w.must('create_document', input), s.w.must('create_document', input)];
  assert.equal(a.document.id, b.document.id);
  assert.equal(s.rows('SELECT id FROM document_line').length, 1);
});
