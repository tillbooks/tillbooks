// @ts-nocheck
/**
 * D04.3a (spec D04 §4.10 point 9): A DISCOUNT ON PAPER. The sheet of an invoice, a quote and a credit, the order confirmation,
 * the delivery note, the portal and the explanation of a price, in the three ways of `documents.show_discount`. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { lineOnPaper } from '../../dist/core/sales/discountOnPaper.js';
import { getAction } from '../../dist/api/registry.js';
import { book, confirmedOrder, deliver, lineRows, stockItem } from './so-w0-support.mjs';
import { shop } from './line-discount-support.mjs';

const pct = { percentBp: 1000 };
const MINUS = '\u2212';
const show = (s, value) => s.must('settings_set', { key: 'documents.show_discount', value });
const LINES = (s) => [s.line(3000, 1000, pct), s.line(3000, 1000, { amountMinor: 100 }), s.line(2000, 5000)];
const sheetOf = (s, documentId) => s.w.must('document_sheet', { documentId });
const ops = (sheet) => sheet.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text');
/** What one line says in one field, over all the places it is printed in. */
const field = (sheet, id, name) => ops(sheet).filter((t) => t.ref?.kind === 'line' && t.ref.id === id && t.ref.field === name).map((t) => t.text);
const rowsOf = (s, documentId) => {
  const sheet = sheetOf(s, documentId);
  return s.get(documentId).lines.map((l) => ['price', 'discount', 'discount_amount', 'amount'].map((f) => field(sheet, l.id, f).join('')));
};
const WANT = {
  column: [['10.00', `${MINUS}10 %`, '', '27.00'], ['10.00', `${MINUS}1.00`, '', '29.00'], ['50.00', '', '', '100.00']],
  row: [['10.00', 'Rabatt 10 %', `${MINUS}3.00`, '30.00'], ['10.00', 'Rabatt', `${MINUS}1.00`, '30.00'], ['50.00', '', '', '100.00']],
  price_only: [['9.00', '', '', '27.00'], ['ca. 9.67', '', '', '29.00'], ['50.00', '', '', '100.00']],
};

for (const mode of ['column', 'row', 'price_only']) {
  test(`${mode}: the sheet of a draft invoice and of a quote, and the total is the same`, () => {
    const s = shop();
    show(s, mode);
    const id = s.doc(LINES(s)).document.id;
    assert.deepEqual(rowsOf(s, id), WANT[mode]);
    const words = ops(sheetOf(s, id)).map((t) => t.text);
    assert.equal(words.includes('Rabatt'), mode !== 'price_only', words.join(' '));
    const quote = s.must('quotes_create', { contactId: s.customer, validUntil: '2027-01-31', lines: LINES(s) }).document.id;
    assert.deepEqual(rowsOf(s, quote), WANT[mode]);
  });
}

test('four languages, in the column, in the row and before a rounded price', () => {
  for (const [lang, word, about] of [['de-CH', 'Rabatt', 'ca.'], ['fr-CH', 'Rabais', 'env.'], ['it-CH', 'Sconto', 'ca.'], ['en', 'Discount', 'approx.']]) {
    const s = shop();
    s.w.store.db.prepare('UPDATE contact SET lang = ? WHERE id = ?').run(lang, s.customer);
    const id = s.doc(LINES(s)).document.id;
    const said = () => ops(sheetOf(s, id)).map((t) => t.text);
    assert.ok(said().includes(word), `${lang} column: ${said().join(' ')}`);
    show(s, 'row');
    assert.ok(said().includes(`${word} 10 %`), `${lang} row`);
    show(s, 'price_only');
    assert.ok(said().includes(`${about} 9.67`), `${lang} price_only`);
    assert.ok(!said().some((t) => t.includes(word)), `${lang}: a reduced price says nothing of a discount`);
  }
});

test('the column stands between price and amount, 7.5 from each, and nothing of a wide one runs into its neighbour', () => {
  const s = shop();
  const id = s.doc([s.line(1000, 999999999, { amountMinor: 888888888 }), s.line(1000, 1000)]).document.id;
  const sheet = sheetOf(s, id);
  const [l] = s.get(id).lines;
  const at = (f) => ops(sheet).find((t) => t.ref?.kind === 'line' && t.ref.id === l.id && t.ref.field === f);
  assert.ok(at('price').x < at('discount').x && at('discount').x < at('amount').x);
  assert.equal(at('discount').text, `${MINUS}8'888'888.88`);
});

test('without a discount the sheet does not know the setting, and an amount that takes 0.00 here is none', () => {
  const s = shop();
  const id = s.doc([s.line(3000, 1000), s.line(3000, 1000, { amountMinor: 1, grows: true, quantityMilli: 3000000 })]).document.id;
  const before = JSON.stringify(sheetOf(s, id).pages);
  for (const mode of ['row', 'price_only']) {
    show(s, mode);
    assert.equal(JSON.stringify(sheetOf(s, id).pages), before, mode);
  }
});

test('the paper keeps how it stood at issue, the credit follows its invoice, and only a line with a discount has the key', () => {
  const s = shop();
  show(s, 'row');
  const id = s.doc(LINES(s)).document.id;
  s.issue(id);
  const frozen = JSON.parse(s.rows('SELECT payload_json FROM document_snapshot WHERE document_id = ?', id)[0].payload_json);
  assert.deepEqual(frozen.lines.map((l) => l.discount), [{ percentBp: 1000, discountMinor: 300 }, { percentBp: null, discountMinor: 100 }, undefined]);
  assert.deepEqual([frozen.snapshotVersion, frozen.sheet.showDiscount], [2, 'row']);
  const pages = JSON.stringify(sheetOf(s, id).pages);
  show(s, 'price_only');
  assert.equal(JSON.stringify(sheetOf(s, id).pages), pages);
  const credit = s.must('create_credit_note', { fromInvoiceId: id }).document.id;
  assert.deepEqual(rowsOf(s, credit).map((r) => r[1]), ['Rabatt 10 %', 'Rabatt', ''], 'the draft of the credit');
  s.must('issue_credit_note', { creditNoteId: credit });
  assert.deepEqual(rowsOf(s, credit).map((r) => r[1]), ['Rabatt 10 %', 'Rabatt', ''], 'the issued credit');
  const plain = s.doc([s.line(1000, 1000)]).document.id;
  s.issue(plain);
  const json = s.rows('SELECT payload_json FROM document_snapshot WHERE document_id = ?', plain)[0].payload_json;
  assert.ok(!/iscount/.test(json), 'an invoice without one says nothing of it');
});

test('a reduced price of a quantity of 0 is 0.00, and one that divides is not «ca.»', () => {
  const at = (quantityMilli, unitPriceMinor, netMinor, discountMinor) => {
    const p = lineOnPaper('price_only', { quantityMilli, unitPriceMinor, netMinor }, { percentBp: null, discountMinor });
    return [p.unitPriceMinor, p.about];
  };
  assert.deepEqual(at(0, 1000, 0, 0), [0, false]);
  assert.deepEqual(at(3000, 1000, 2700, 300), [900, false]);
  assert.deepEqual(at(3000, 1000, 2900, 100), [967, true]);
});

const pdfText = (w, r) => Buffer.from(getFileContent(w.ctx, { fileId: r.artifactDocumentId }).contentBase64, 'base64').toString('latin1');
const printed = (text) => [...text.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)].map((m) => m[1]);

test('order confirmation and delivery note with prices follow the same setting', () => {
  const want = {
    column: [['3 | Ware | CHF 10.00 | CHF -1.00 | CHF 29.00'], ['3 |  | Ware | 10.00 | -1.00 | 29.00']],
    row: [['3 | Ware | CHF 10.00 | CHF 30.00', ' | Rabatt |  | CHF -1.00'], ['3 |  | Ware | 10.00 | 30.00', ' |  | Rabatt |  | -1.00']],
    price_only: [['3 | Ware | ca. CHF 9.67 | CHF 29.00'], ['3 |  | Ware | ca. 9.67 | 29.00']],
  };
  for (const [mode, [confirmation, slip]] of Object.entries(want)) {
    const w = book();
    w.must('settings_set', { key: 'documents.show_discount', value: mode, idempotencyKey: 'm' });
    w.must('settings_set', { key: 'delivery_notes.show_prices', value: 'net', idempotencyKey: 's' });
    const { itemId, locationId } = stockItem(w, 10);
    const id = confirmedOrder(w, [{ itemId, description: 'Ware', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { amountMinor: 100 } }]);
    const paper = printed(pdfText(w, w.must('sales_order_render', { salesOrderId: id, idempotencyKey: 'c' })));
    const note = deliver(w, id, locationId, [{ soLineId: lineRows(w, id)[0].id, qty: 3000 }]).deliveryNote.id;
    const goods = printed(pdfText(w, w.must('delivery_note_render', { deliveryNoteId: note, idempotencyKey: 'n' })));
    for (const [text, lines] of [[paper, confirmation], [goods, slip]]) {
      for (const l of lines) assert.ok(text.some((t) => t.replace(/ Stk\.?| Stück/, '').includes(l)), `${mode}: ${l}\n${text.join('\n')}`);
      assert.equal(text.some((t) => /Rabatt/.test(t)), mode !== 'price_only', `${mode}\n${text.join('\n')}`);
    }
  }
});

test('the portal: what comes off, or under price_only the reduced price alone and no word of a discount', () => {
  for (const mode of ['column', 'row', 'price_only']) {
    const s = shop();
    show(s, mode);
    const quoteId = s.must('quotes_create', { contactId: s.customer, validUntil: '2027-12-31', lines: LINES(s) }).document.id;
    s.must('quotes_send', { quoteId });
    const g = s.must('portal_grant_create', { contactId: s.customer, scopes: [{ kind: 'quote', id: quoteId }], expiresAt: '2027-12-31' });
    s.must('portal_grant_send', { grantId: g.grantId, confirmed: true });
    const seen = getAction('portal_resolve').run({ store: s.w.store, clock: s.w.ctx.clock, ids: s.w.ids }, { token: g.tokenOnce });
    assert.equal(seen.ok, true, JSON.stringify(seen));
    const lines = seen.quotes[0].lines;
    assert.deepEqual(lines.map((l) => l.lineTotalMinor), [2700, 2900, 10000]);
    if (mode === 'price_only') {
      assert.deepEqual(lines.map((l) => [l.unitPriceMinor, l.unitPriceAbout]), [[900, undefined], [967, true], [5000, undefined]]);
      assert.ok(!/iscount/.test(JSON.stringify(seen)));
    } else {
      assert.deepEqual(lines.map((l) => [l.unitPriceMinor, l.discount]), [[1000, { percentBp: 1000, discountMinor: 300 }], [1000, { percentBp: null, discountMinor: 100 }], [5000, undefined]]);
    }
  }
});

test('price_explain says what comes off a line of a document and of an order, and nothing on a line without', () => {
  const s = shop();
  const id = s.doc([s.line(1800, 90000, pct), s.line(1000, 82500, { amountMinor: 5000 }), s.line(1000, 1000)]).document.id;
  const line = (lineId) => s.w.must('price_explain', { lineId }).line;
  const [a, b, c] = s.get(id).lines.map((l) => line(l.id));
  assert.deepEqual(a.discount, { kind: 'percent', value: 1000, grossMinor: 162000, discountMinor: 16200, netMinor: 145800, words: { en: `Discount 10 % on 1'620.00: ${MINUS}162.00`, de: `Rabatt 10 % auf 1'620.00: ${MINUS}162.00` } });
  assert.equal(b.discount.words.de, `Rabatt auf 825.00: ${MINUS}50.00`);
  assert.ok(!('discount' in c));
  const order = s.must('sales_order_create', { contactId: s.customer, lines: [s.line(3000, 1000, { amountMinor: 100 })] }).salesOrder.id;
  const so = s.rows('SELECT id FROM so_line WHERE sales_order_id = ?', order)[0].id;
  assert.deepEqual([line(so).discount.netMinor, line(so).discount.words.de], [2900, `Rabatt auf 30.00: ${MINUS}1.00`]);
});

test('a masked copy scales an amount and the net of a part like the price, a percent not, and still adds up', () => {
  const s = shop();
  const id = s.doc(LINES(s)).document.id;
  s.edit(id, [{ op: 'line_set', lineId: s.get(id).lines[2].id, fields: { discount: { amountMinor: 1000 } } }]);
  s.issue(id);
  const order = s.must('sales_order_create', { contactId: s.customer, lines: [s.line(3000, 1000, { amountMinor: 100 }), s.line(1000, 1000, pct)] }).salesOrder.id;
  s.must('sales_order_confirm', { salesOrderId: order });
  s.must('sales_order_invoice', { salesOrderId: order });
  const draft = s.doc(LINES(s)).document.id;
  s.edit(draft, [{ op: 'line_set', lineId: s.get(draft).lines[1].id, fields: { discount: { amountMinor: 200 } } }]);
  s.edit(draft, [{ op: 'line_set', lineId: s.get(draft).lines[1].id, fields: { discount: pct } }]);
  const db = s.w.store.db;
  const read = () => ({
    lines: s.rows('SELECT quantity_milli AS q, unit_price_minor AS p, line_total_minor AS net, discount_kind AS kind, discount_value AS value FROM document_line ORDER BY document_id, position'),
    so: s.rows('SELECT unit_price_rappen AS p, discount_kind AS kind, discount_value AS value FROM so_line ORDER BY sort'),
    link: s.rows('SELECT net_minor AS net FROM so_line_invoice ORDER BY rowid'),
    states: s.rows('SELECT state_json FROM document_revision').map((r) => JSON.parse(r.state_json)),
  });
  const before = read();
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%ABORT%'").all()) db.exec(`DROP TRIGGER "${t.name}"`);
  applySanitization(db, { level: 'structure_synthetic', workspaceIds: [s.w.workspaceId] });
  const after = read();
  const factor = after.lines[0].p / before.lines[0].p;
  assert.ok(factor > 1, `factor ${factor}`);
  const scaled = (r) => ({ ...r, p: r.p * factor, ...(r.net === undefined ? {} : { net: r.net * factor }), value: r.kind === 'percent' || r.value === null ? r.value : r.value * factor });
  assert.deepEqual(after.lines, before.lines.map(scaled));
  assert.deepEqual(after.so, before.so.map(scaled));
  assert.deepEqual(after.link, before.link.map((r) => ({ net: r.net * factor })));
  // The stored states of a draft, by kind: Rappen scaled, basis points not.
  const kept = (state, out = []) => {
    if (state === null || typeof state !== 'object') return out;
    if (state.discount_kind) out.push([state.discount_kind, state.discount_value]);
    for (const v of Object.values(state)) kept(v, out);
    return out;
  };
  assert.ok(kept(before.states).some(([kind]) => kind === 'amount') && kept(before.states).some(([kind]) => kind === 'percent'), JSON.stringify(before.states));
  assert.deepEqual(kept(after.states), kept(before.states).map(([kind, v]) => [kind, kind === 'percent' ? v : v * factor]));
  const snapshot = JSON.parse(db.prepare('SELECT payload_json FROM document_snapshot WHERE document_id = ?').get(id).payload_json);
  assert.deepEqual(snapshot.lines.map((l) => l.discount), [{ percentBp: 1000, discountMinor: 300 * factor }, { percentBp: null, discountMinor: 100 * factor }, { percentBp: null, discountMinor: 1000 * factor }]);
});
