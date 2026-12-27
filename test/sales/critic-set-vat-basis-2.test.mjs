// @ts-nocheck
/**
 * Second critic's probes of the set basis repair (MWSTG Art. 19 para. 2, 70 %), 22.12.2026. Non-author. Synthetic data
 * only. It adds what `critic-set-vat-basis.test.mjs` leaves out. A line named FINDING asserts what the head does today:
 * turn it round with the repair (V2 was, on 22.12.2026, with `version: 2` in the basis).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDocument, issueInvoice, createCreditNote, issueCreditNote, createItem, updateItem, setItemComponents, checkSetLine, resolvePrice, getDocument, updateDocument,
} from '../../dist/core/sales/index.js';
import { itemUnitSet } from '../../dist/core/sales/itemUnits.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { setVatDifferences } from '../../scripts/check-set-vat-basis.mjs';
import { book, accountId, setSetting } from './line-fill-support.mjs';

const DAY = '2026-07-16';
const okR = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
let seq = 0;
const key = (k) => `csv2-${k}-${(seq += 1)}`;
const unitBook = () => { const b = book(); setSetting(b.ctx, 'items.units', 'on'); return b; };
function item(b, name, price, code, per, extra = {}) {
  const id = okR(createItem(b.ctx, { name, defaultUnitPriceMinor: price, defaultTaxCode: code, kind: 'product', unit: 'piece', revenueAccountId: accountId(b.ctx, '3400'), idempotencyKey: key('i'), ...extra })).item.id;
  if (per !== undefined) {
    okR(itemUnitSet(b.ctx, { itemId: id, unit: per[0], num: per[1], den: per[2] ?? 1, idempotencyKey: key('u') }));
    okR(updateItem(b.ctx, { itemId: id, patch: { unitPrice: per[0] } }));
  }
  return id;
}
const list = (...p) => p.map(([itemId, quantityMilli = 1000]) => ({ itemId, quantityMilli }));
const compose = (b, set, components) => okR(setItemComponents(b.ctx, { itemId: set, components, idempotencyKey: key('s') }));
const invoice = (b, itemId, quantityMilli = 1000) => okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId, fillFromItem: true, quantityMilli }] })).document.id;
const issue = (b, id) => issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('iss') });
const vat = (b, id) => b.store.db.prepare(
  "SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? AND a.number = '2200'").get(id).n;
const revenue = (b, id) => b.store.db.prepare(
  "SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? AND a.number = '3400'").get(id).n;

test('the sum price of a set and the weight of its parts are one figure, also for parts priced per box', () => {
  const b = unitBook();
  setSetting(b.ctx, 'items.price.kit_mode', 'sum');
  for (const [per, price, qty] of [[['box', 12], 11400, 1000], [['box', 6], 4200, 3000], [['pallet', 480], 96000, 7000], [['half', 1, 2], 250, 5000]]) {
    const x = item(b, `Teil ${price}`, price, 'UST81', per);
    const y = item(b, `Beilage ${price}`, 100, 'UST26');
    const set = item(b, `Set ${price}`, 1, 'UST81');
    compose(b, set, list([x, qty], [y]));
    const basis = okR(checkSetLine(b.ctx, { setItemId: set, taxCode: 'UST81', supplyDate: DAY })).basis;
    assert.equal(okR(resolvePrice(b.ctx, { itemId: set, at: DAY })).priceMinor * 1000, basis.totalMilli, JSON.stringify(basis));
  }
});

test('a set sold three at a time at the old rate, credited in two parts after the repair: exactly what was issued comes back', () => {
  const b = unitBook();
  const honey = item(b, 'Honig', 11400, 'UST26', ['box', 12]);
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Geschenkset', 3950, 'UST26');
  setSetting(b.ctx, 'items.units', 'off'); // the old weight
  compose(b, set, list([honey], [wine]));
  const inv = invoice(b, set, 3000);
  okR(issue(b, inv));
  const [v, r] = [vat(b, inv), revenue(b, inv)];
  assert.deepEqual([r, v], [11850, 308]);
  setSetting(b.ctx, 'items.units', 'on');
  let [back, rev] = [0, 0];
  for (const q of [1000, 2000]) {
    const cn = okR(createCreditNote(b.ctx, { fromInvoiceId: inv, mode: 'partial', lines: [{ position: 1, quantityMilli: q }], idempotencyKey: key('c') }));
    okR(issueCreditNote(b.ctx, { creditNoteId: cn.document.id, idempotencyKey: key('c') }));
    console.log('PARTIAL', q, vat(b, cn.document.id), revenue(b, cn.document.id));
    back += vat(b, cn.document.id);
    rev += revenue(b, cn.document.id);
  }
  assert.deepEqual([r + rev, v + back], [0, 0]);
  const lines = okR(computeVatReturn(b.ctx, { periodStart: '2026-07-01', periodEnd: '2026-09-30' })).lines;
  assert.ok(lines.filter((l) => /^(200|299|303|313|302|312|399)$/.test(l.code)).every((l) => l.baseMinor === 0 && l.taxMinor === 0), JSON.stringify(lines));
});

test('a draft written before the repair: refused at the issue, and it issues once the line carries the right code', () => {
  const b = unitBook();
  const honey = item(b, 'Honig', 11400, 'UST26', ['box', 12]);
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Geschenkset', 3950, 'UST26');
  setSetting(b.ctx, 'items.units', 'off');
  compose(b, set, list([honey], [wine]));
  const inv = invoice(b, set);
  setSetting(b.ctx, 'items.units', 'on');
  const no = issue(b, inv);
  assert.deepEqual([no.error, no.expected, no.line], ['set_vat_not_predominant', 'output:810', 1]);
  const doc = okR(getDocument(b.ctx, { documentId: inv }));
  assert.deepEqual([doc.document.status, doc.document.number ?? null], ['draft', null], 'no number is used up');
  const u = updateDocument(b.ctx, { documentId: inv, patch: { lines: [{ itemId: set, description: 'Geschenkset', quantityMilli: 1000, unitPriceMinor: 3950, taxCode: 'UST81' }] } });
  console.log('RECODE', JSON.stringify(u).slice(0, 200));
  okR(u);
  okR(issue(b, inv));
  assert.equal(vat(b, inv), 320);
});

test('a price unit without a factor: how it arises, that nothing is issued, and that both ways the refusal names work', () => {
  for (const way of ['factor', 'price']) {
    const b = unitBook();
    const flour = okR(createItem(b.ctx, { name: 'Mehl', defaultUnitPriceMinor: 9000, defaultTaxCode: 'UST26', kind: 'product', unit: 'g', idempotencyKey: key('i') })).item.id;
    okR(updateItem(b.ctx, { itemId: flour, patch: { unitPrice: 'kg' } }));
    const wine = item(b, 'Wein', 3000, 'UST81');
    const set = item(b, 'Backset', 3950, 'UST81');
    const parts = list([flour, 1000], [wine]);
    okR(updateItem(b.ctx, { itemId: flour, patch: { unit: 'piece' } }));
    const no = checkSetLine(b.ctx, { setItemId: set, taxCode: 'UST81', supplyDate: DAY, components: parts });
    assert.deepEqual([no.error, no.name, no.unit, no.stockUnit], ['set_component_price_unit', 'Mehl', 'kg', 'piece']);
    if (way === 'factor') okR(itemUnitSet(b.ctx, { itemId: flour, unit: 'kg', num: 2, den: 1, idempotencyKey: key('u') }));
    else okR(updateItem(b.ctx, { itemId: flour, patch: { unitPrice: null, defaultUnitPriceMinor: 1000 } }));
    const x = checkSetLine(b.ctx, { setItemId: set, taxCode: 'UST81', supplyDate: DAY, components: parts });
    console.log('WAY', way, x.ok ? JSON.stringify(x.basis.shares) : x.error);
    assert.notEqual(x.error, 'set_component_price_unit');
  }
});

test('a negative or fractional price cannot tilt the shares', () => {
  const b = unitBook();
  for (const p of [-1, 1.5, Number.NaN]) assert.equal(createItem(b.ctx, { name: 'x', defaultUnitPriceMinor: p, defaultTaxCode: 'UST81', idempotencyKey: key('n') }).ok, false, String(p));
});

test('the check on an invoice the REPAIRED build judged and issued, priced per box since: not named', () => {
  const b = unitBook();
  const honey = item(b, 'Honig', 950, 'UST26');
  const wine = item(b, 'Wein', 3000, 'UST81');
  const set = item(b, 'Honigset', 10000, 'UST26');
  compose(b, set, list([honey, 8000], [wine]));
  const inv = invoice(b, set);
  okR(issue(b, inv));
  assert.equal(setVatDifferences(b.store.db).found.length, 0, '76.00 of 106.00 is 71.7 %: 2.6 % is right');
  okR(itemUnitSet(b.ctx, { itemId: honey, unit: 'box', num: 12, den: 1, idempotencyKey: key('u') }));
  okR(updateItem(b.ctx, { itemId: honey, patch: { unitPrice: 'box', defaultUnitPriceMinor: 11400 } }));
  assert.deepEqual(setVatDifferences(b.store.db), { checked: 1, found: [], unclear: [] }, 'its basis says version 2: the repaired test judged it');
  // The same box, the same price, only the way it is written differs: the test itself still says 2.6 %.
  assert.equal(checkSetLine(b.ctx, { setItemId: set, taxCode: 'UST26', supplyDate: DAY }).ok, true);
});
