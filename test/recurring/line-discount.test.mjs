// @ts-nocheck
/** D04.3a (spec D04 §4.10): A DISCOUNT ON A LINE OF A SERIE. The template keeps it, every run carries it. Invented data. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { call, invoiceCount, on, runs, scheduleRow, serie, setSetting, tick, world } from './w2-support.mjs';

const LINE = { description: 'Gartenpflege', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81' };
const pct = { percentBp: 1000 };
let n = 0;
const send = (w, verb, input, day) => call(day ? on(w, day) : w.deps, verb, { workspaceId: w.workspaceId, ...input, idempotencyKey: `ld-${(n += 1)}` });
const template = (w, id) => JSON.parse(scheduleRow(w, id).lines_json);
const drawn = (w, documentId) => w.deps.store.db.prepare('SELECT quantity_milli AS qty, unit_price_minor AS price, line_total_minor AS net, discount_kind AS kind, discount_value AS value, discount_qty AS dq FROM document_line WHERE document_id = ? ORDER BY position').all(documentId).map((r) => ({ ...r }));
const lastDraft = (w, scheduleId) => runs(w, scheduleId).at(-1).document_id;

for (const [name, discount, net, stored] of [
  ['10 %', pct, 2700, { kind: 'percent', value: 1000, dq: null }],
  ['1.00 off', { amountMinor: 100, grows: false }, 2900, { kind: 'amount', value: 100, dq: null }],
  ['1.00 that grows, typed for 6', { amountMinor: 100, grows: true, quantityMilli: 6000 }, 2950, { kind: 'amount_grows', value: 100, dq: 6000 }],
]) {
  test(`every run carries ${name}, and the preview, the dry run and the summary count the net`, () => {
    const w = world(`d${n}`, { registered: true });
    const s = serie(w, { lines: [{ ...LINE, discount }] });
    assert.deepEqual(s.lines[0].discount, discount);
    const p = send(w, 'preview_recurring_invoice', { scheduleId: s.id });
    assert.deepEqual([p.lines[0].netMinor, p.lines[0].discount, p.lines[0].discountMinor, p.netMinor], [net, discount, 3000 - net, net]);
    assert.equal(tick(w, '2026-07-02', { dryRun: true }).results.find((r) => r.outcome === 'due').amountMinor, net);
    assert.equal(call(w.deps, 'recurring_summary', { workspaceId: w.workspaceId }).totalMinor, net);
    tick(w, '2026-07-02');
    assert.deepEqual(drawn(w, lastDraft(w, s.id)), [{ qty: 3000, price: 1000, net, ...stored }]);
    tick(w, '2026-07-02');
    assert.equal(invoiceCount(w), 1, 'a second tick writes nothing twice');
  });
}

test('a template without a discount is stored as before, without a key and without ids', () => {
  const w = world('plain');
  const s = serie(w, { lines: [{ ...LINE, discount: null }, { ...LINE, discount: { percentBp: 0 } }] });
  assert.equal(scheduleRow(w, s.id).lines_json, JSON.stringify([{ unitPriceMinor: 1000, description: 'Gartenpflege', quantityMilli: 3000, taxCode: 'UST81' }, { unitPriceMinor: 1000, description: 'Gartenpflege', quantityMilli: 3000, taxCode: 'UST81' }]));
});

test('sent back by its id without the key a line keeps its discount, null takes it away, its own figure changes nothing', () => {
  const w = world('id');
  const s = serie(w, { lines: [{ ...LINE, discount: { amountMinor: 100, grows: true } }, LINE] });
  const [a, b] = s.lines;
  assert.ok(a.id && b.id && a.id !== b.id, 'the lines of a Serie with a discount are named');
  const { discount: _d, ...known } = a;
  const update = (lines) => send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: { lines } });
  assert.equal(update([{ ...known, quantityMilli: 6000 }, b]).ok, true);
  assert.deepEqual(template(w, s.id).map((l) => l.discount), [{ amountMinor: 100, grows: true, quantityMilli: 3000 }, undefined]);
  // What comes off six pieces now is 2.00: sent back, it is the same discount.
  const now = template(w, s.id);
  assert.equal(update([{ ...now[0], discount: { amountMinor: 200, grows: true } }, now[1]]).ok, true);
  assert.deepEqual(template(w, s.id)[0].discount, { amountMinor: 100, grows: true, quantityMilli: 3000 });
  assert.equal(update([{ ...template(w, s.id)[0], discount: null }, template(w, s.id)[1]]).ok, true);
  assert.deepEqual(template(w, s.id).map((l) => 'discount' in l), [false, false]);
});

test('refused at save: more than the line costs, and what is no discount', () => {
  const w = world('no');
  const make = (discount) => send(w, 'create_recurring_schedule', { contactId: w.contactId, interval: 'monthly', anchorDate: '2026-07-01', lines: [LINE, { ...LINE, discount }] });
  const above = make({ amountMinor: 3001 });
  assert.deepEqual([above.error, above.position, above.grossMinor, above.discountMinor], ['discount_above_line', 2, 3000, 3001]);
  assert.equal(make({ amountMinor: 3000 }).ok, true);
  for (const bad of [{ percentBp: 10001 }, { percentBp: 10, amountMinor: 1 }, { amountMinor: -1 }, 'viel']) assert.equal(make(bad).error, 'invalid_input', JSON.stringify(bad));
});

test('under an indexed price a percent and an amount stay', () => {
  const w = world('ix');
  const s = serie(w, { lines: [{ ...LINE, unitPriceMinor: 10000, discount: { amountMinor: 1000, grows: false } }, { ...LINE, unitPriceMinor: 10000, discount: pct }] });
  assert.equal(send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: { indexation: 'lik', indexDate: '2026-09-15' } }).ok, true);
  tick(w, '2026-09-15');
  const r = send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, confirmIndex: { likFrom: 100, likTo: 110 } }, '2026-10-02');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.schedule.pendingChange.lines.map((l) => [l.unitPriceMinor, l.discount]), [[11000, { amountMinor: 1000, grows: false }], [11000, pct]]);
});

test('the price of the run day below the amount: that run fails by name, the other Serie bills, and the next tick tries again', () => {
  const w = world('low', { registered: true });
  setSetting(w, 'recurring.item_price', 'item_current');
  const item = send(w, 'create_item', { name: 'Beratung', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81' }).item.id;
  const s = serie(w, { lines: [{ itemId: item, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81', discount: { amountMinor: 5000, grows: false } }] });
  const other = serie(w, { lines: [{ ...LINE, discount: pct }] });
  const price = (defaultUnitPriceMinor) => assert.equal(send(w, 'update_item', { itemId: item, patch: { defaultUnitPriceMinor } }).ok, true);
  price(4000);
  const p = send(w, 'preview_recurring_invoice', { scheduleId: s.id });
  assert.equal(p.error, 'discount_above_line');
  tick(w, '2026-07-02');
  assert.deepEqual(runs(w, s.id).map((r) => [r.outcome, r.error]), [['failed', 'discount_above_line']]);
  assert.deepEqual(runs(w, other.id).map((r) => r.outcome), ['drafted']);
  price(6000);
  tick(w, '2026-07-03');
  assert.deepEqual(drawn(w, lastDraft(w, s.id)).map((l) => [l.price, l.net]), [[6000, 1000]]);
});

test('a Serie made from an invoice, and a duplicate of a Serie, take the discount along', () => {
  const w = world('from', { registered: true });
  const doc = send(w, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ ...LINE, discount: { amountMinor: 100 } }, LINE] });
  const s = serie(w, { lines: undefined, templateDocumentId: doc.document.id });
  assert.deepEqual(s.lines.map((l) => l.discount), [{ amountMinor: 100, grows: false }, undefined]);
  const d = send(w, 'duplicate_recurring_schedule', { scheduleId: s.id });
  assert.deepEqual((d.schedule ?? d).lines.map((l) => l.discount), [{ amountMinor: 100, grows: false }, undefined], JSON.stringify(d));
});

test('the year-end accrual of a Serie in arrears counts the net', () => {
  const w = world('ye', { registered: true });
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const s = serie(w, { lines: [{ ...LINE, unitPriceMinor: 10000, discount: pct }], billingTiming: 'arrears', anchorDate: '2026-12-01' }, on(w, '2026-11-20'));
  const r = call(on(w, '2027-01-05'), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2026-12-31' });
  assert.deepEqual(r.proposals.filter((p) => p.scheduleId === s.id).map((p) => p.amountMinor), [27000], JSON.stringify(r));
});
