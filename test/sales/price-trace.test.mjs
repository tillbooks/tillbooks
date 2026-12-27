// @ts-nocheck
/**
 * D04.2 (spec D04 §4.4): WHAT A LINE KEEPS OF ITS PRICE. The table of the paper row by row («R1» to «R12»), on quotes, orders,
 * invoices and credits, units off and on; what an issued line answers after everything it came from was changed; and that
 * nothing of it ever stops, moves or renames a write. Invented data.
 *
 * `TRACE_WATCH` is on in the whole file: a line with an article that reaches the writer and no path has said which trace
 * it points to fails the test that wrote it.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { book } from './so-w0-support.mjs';
import { world as serieWorld, serie, settled, tick, linesOf, setSetting, call } from '../recurring/w2-support.mjs';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { readDraftState, sameState } from '../../dist/core/sales/documentRevisions.js';
import { TRACE_WATCH, newTrace, pointerOf } from '../../dist/core/sales/priceTrace.js';

const untold = [];
TRACE_WATCH.untold = (where) => untold.push(where);
afterEach(() => assert.deepEqual(untold.splice(0), [], 'a path wrote a line with an article and did not say its trace'));

const LATER = '2026-08-03T00:00:00.000Z';

/** Kabel at 40.00, 37.50 for the customer Muster Bau AG; a second customer without a list. */
function shop({ units = false, ...more } = {}) {
  const w = book({ name: 'Muster Handel GmbH', ...more });
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  if (units) must('settings_set', { key: 'items.units', value: 'on' });
  const itemId = must('create_item', { name: 'Kabel', sku: `K-${w.workspaceId}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: 4000, defaultTaxCode: 'UST81' }).item.id;
  if (units) must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1 });
  const contact = (name) => must('create_contact', { name, partyRole: 'customer' }).contact.id;
  const customer = contact('Muster Bau AG');
  const other = contact('Beispiel Elektro GmbH');
  const priceListId = must('price_lists_upsert', { name: 'Sonderpreise Muster Bau', contactId: customer }).priceList.id;
  must('price_lists_set_price', { priceListId, itemId, priceMinor: 3750, validFrom: '2026-01-01' });
  /** The same call on a later day. */
  const later = (verb, input, day = LATER) => {
    const r = getAction(verb).run({ ...w.ctx, clock: fixedClock(day), origin: undefined }, { workspaceId: w.workspaceId, ...input, idempotencyKey: w.key('l') });
    assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const rows = (sql, ...args) => w.store.db.prepare(sql).all(...args).map((r) => ({ ...r }));
  const s = {
    w, must, later, itemId, customer, other, priceListId, contact, rows,
    lines: (documentId) => rows('SELECT id, item_id, position, unit_price_minor AS price, price_trace_id AS trace FROM document_line WHERE document_id = ? ORDER BY position', documentId),
    soLines: (orderId) => rows('SELECT id, item_id, sort AS position, unit_price_rappen AS price, price_trace_id AS trace FROM so_line WHERE sales_order_id = ? ORDER BY sort', orderId),
    trace: (id) => rows('SELECT * FROM price_trace WHERE id = ?', id)[0],
    traces: () => rows('SELECT * FROM price_trace').length,
    explain: (lineId) => w.must('price_explain', { lineId }),
    doc: (type, lines, extra = {}) => must('create_document', { type, contactId: customer, lines, ...extra }).document.id,
    order: (lines, extra = {}) => {
      const r = must('sales_order_create', { contactId: customer, lines, ...extra });
      return r.salesOrder?.id ?? r.salesOrderId;
    },
    edit: (documentId, ops) => w.must('document_edit', { documentId, ops }),
    fill: (extra = {}) => ({ itemId, fillFromItem: true, quantityMilli: 3000, ...extra }),
  };
  return s;
}
/** What the line answers, without what a restore gives new names. */
const told = (r) => [r.from, r.line.state, r.line.words.de, r.steps.map((x) => x.words.de), r.notUsed.map((x) => x.words.de)];

/** The three papers that hold prices, each with its own way to write, read and change a line. */
const PAPERS = {
  quote: (s) => paperOf(s, 'quote'),
  invoice: (s) => paperOf(s, 'invoice'),
  order: (s) => ({
    make: (lines, extra) => s.order(lines, extra),
    lines: s.soLines,
    update: (salesOrderId, { lines, ...patch }, on = s.must) => on('sales_order_update', { salesOrderId, ...patch, ...(lines ? { lines: lines.map(({ id, ...l }) => (id ? { ...l, soLineId: id } : l)) } : {}) }),
  }),
};
function paperOf(s, type) {
  return {
    make: (lines, extra) => s.doc(type, lines, extra),
    lines: s.lines,
    update: (documentId, patch, on = s.must) => on('update_document', { documentId, patch }),
  };
}

for (const kind of Object.keys(PAPERS)) {
  for (const units of [false, true]) {
    test(`R1, R2, R4, R12: a line that TILL priced keeps how, one that a person priced keeps nothing (${kind}, units ${units ? 'on' : 'off'})`, () => {
      const s = shop({ units });
      const p = PAPERS[kind](s);
      const id = p.make([s.fill(), { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }, { itemId: s.itemId, description: 'Kabel, blau', quantityMilli: 1000, unitPriceMinor: 3300, taxCode: 'UST81' }]);
      const [filled, free, typed] = p.lines(id);
      assert.ok(filled.trace, 'filled');
      assert.deepEqual([free.trace, typed.trace], [null, null], 'a free line, and a price typed from the start');
      const t = s.trace(filled.trace);
      assert.deepEqual([t.price_minor, t.currency, t.day, t.quantity_milli, t.unit_num, t.unit_den, t.stock_unit, t.source, t.format], [3750, 'CHF', '2026-07-16', 3000, 1, 1, 'piece', 'contact', 1]);
      assert.equal(filled.price, 3750);
      const steps = JSON.parse(t.steps_json);
      assert.equal(steps.at(-1).afterMinor, t.price_minor, 'the last step is the price');
      assert.deepEqual(told(s.explain(filled.id)), ['stored', 'priced', 'Berechnet für den 16.07.2026 und 3 piece', ['Kundenpreis: 37.50 pro piece'], ['Artikelpreis: 40.00, ein näherer Preis geht vor']]);
      assert.equal('dayFrom' in s.explain(filled.id), false, 'the day is the one asked, not a guess');

      // R2: the text alone, then the price typed over it.
      const stored = { id: filled.id, itemId: s.itemId, description: 'Kabel', quantityMilli: 3000, taxCode: 'UST81' };
      p.update(id, { lines: [{ ...stored, description: 'Kabel, geprüft', unitPriceMinor: 3750 }] });
      assert.equal(p.lines(id)[0].trace, filled.trace, 'another text');
      p.update(id, { lines: [{ ...stored, id: p.lines(id)[0].id, unitPriceMinor: 3500 }] });
      const over = p.lines(id)[0];
      assert.deepEqual([over.price, over.trace], [3500, filled.trace], 'typed over');
      assert.deepEqual(told(s.explain(over.id)).slice(0, 3), ['stored', 'changed_after_pricing', 'Berechnet wurden 37.50 für den 16.07.2026 und 3 piece, auf der Zeile stehen 35.00']);

      // R4: another article, then none.
      const next = s.must('create_item', { name: 'Stecker', sku: `S-${kind}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: 900, defaultTaxCode: 'UST81' }).item.id;
      p.update(id, { lines: [{ ...stored, id: over.id, itemId: next, unitPriceMinor: 3500 }] });
      assert.equal(p.lines(id)[0].trace, null, 'another article');
      p.update(id, { lines: [{ itemId: s.itemId, fillFromItem: true, quantityMilli: 1000 }] });
      assert.ok(p.lines(id)[0].trace);
      p.update(id, { lines: [{ id: p.lines(id)[0].id, itemId: null, description: 'Etwas anderes', quantityMilli: 1000, unitPriceMinor: 3750, taxCode: 'UST81' }] });
      assert.equal(p.lines(id)[0].trace, null, 'no article');
    });

    test(`R7: another customer or currency takes the trace, the same one does not (${kind}, units ${units ? 'on' : 'off'})`, () => {
      const s = shop({ units });
      const p = PAPERS[kind](s);
      const id = p.make([s.fill()]);
      const [{ trace }] = p.lines(id);
      p.update(id, { contactId: s.customer });
      assert.equal(p.lines(id)[0].trace, trace, 'the same customer, named again');
      if (kind !== 'order') {
        p.update(id, { contactId: s.other });
        const [asked] = p.lines(id);
        assert.deepEqual([asked.price, s.trace(asked.trace).price_minor], [4000, 4000], 'priced again for the other one');
        p.update(id, { contactId: s.customer });
        assert.equal(p.lines(id)[0].trace, trace);
        s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
      }
      p.update(id, { contactId: s.other });
      assert.deepEqual([p.lines(id)[0].price, p.lines(id)[0].trace], [3750, null], 'no lines named: the price stays, its reason goes');
      p.update(id, { contactId: s.customer });
      assert.equal(p.lines(id)[0].trace, null, 'and back is another customer too');
    });
  }
}

test('R1: a quantity asks the price again and points to the new answer; with «keep» it stays (R2)', () => {
  for (const kind of ['invoice', 'quote']) {
    const s = shop();
    s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 3400, validFrom: '2026-01-01', minQtyMilli: 10_000 });
    const id = s.doc(kind, [s.fill()]);
    const [first] = s.lines(id);
    s.edit(id, [{ op: 'line_set', lineId: first.id, fields: { quantityMilli: 10_000 } }]);
    const [again] = s.lines(id);
    assert.equal(again.price, 3400);
    assert.notEqual(again.trace, first.trace);
    assert.equal(s.trace(again.trace).quantity_milli, 10_000);
    s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
    s.edit(id, [{ op: 'line_set', lineId: first.id, fields: { quantityMilli: 1000 } }]);
    assert.deepEqual([s.lines(id)[0].price, s.lines(id)[0].trace], [3400, again.trace]);
    assert.equal(s.explain(first.id).line.words.de, 'Berechnet für den 16.07.2026 und 10 piece', 'the quantity that was asked');
  }
});

test('R1, R3: «calculated» chosen on a typed line prices it; an archived article gives none and the line keeps what it has', () => {
  const s = shop();
  const id = s.doc('invoice', [{ itemId: s.itemId, description: 'Kabel', quantityMilli: 1000, unitPriceMinor: 3300, taxCode: 'UST81' }]);
  const [{ id: lineId }] = s.lines(id);
  s.edit(id, [{ op: 'line_set', lineId, fields: { fillFromItem: true } }]);
  const [priced] = s.lines(id);
  assert.deepEqual([priced.price, s.trace(priced.trace).price_minor], [3750, 3750]);
  s.must('archive_item', { itemId: s.itemId });
  s.edit(id, [{ op: 'line_set', lineId, fields: { quantityMilli: 5000 } }]);
  assert.deepEqual([s.lines(id)[0].price, s.lines(id)[0].trace], [3750, priced.trace], 'asked, refused, kept');
  s.must('update_document', { documentId: id, patch: { contactId: s.other } });
  assert.equal(s.lines(id)[0].trace, null, 'with another customer in the same act: none');
});

test('R5: a line sent back without its id is the stored one when it says the same; on an order it is a new one', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  const [was] = s.lines(id);
  const same = { itemId: s.itemId, description: 'Kabel', quantityMilli: 3000, unitPriceMinor: 3750, taxCode: 'UST81' };
  const read = s.w.must('get_document', { documentId: id }).lines[0];
  s.must('update_document', { documentId: id, patch: { lines: [{ ...same, description: read.description }] } });
  assert.deepEqual(s.lines(id).map((l) => [l.id, l.trace]), [[was.id, was.trace]]);
  s.must('update_document', { documentId: id, patch: { lines: [{ ...same, description: 'Etwas anderes', quantityMilli: 9000 }] } });
  assert.equal(s.lines(id)[0].trace, null, 'another line');
  const order = s.order([s.fill()]);
  s.must('sales_order_update', { salesOrderId: order, lines: [{ ...same, description: read.description }] });
  assert.equal(s.soLines(order)[0].trace, null);
});

test('R6: a price taken away takes its trace', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  const [{ id: lineId }] = s.lines(id);
  s.must('update_document', { documentId: id, patch: { lines: [{ id: lineId, itemId: s.itemId, description: 'Kabel', quantityMilli: 3000, priceOpen: true, taxCode: 'UST81' }] } });
  assert.deepEqual([s.lines(id)[0].id, s.lines(id)[0].trace], [lineId, null]);
});

test('R7: somebody to nobody, nobody to somebody; and two contacts merged are one customer', () => {
  const s = shop();
  const id = s.doc('quote', [s.fill()]);
  const [{ trace }] = s.lines(id);
  s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
  s.must('contacts_merge', { sourceId: s.customer, targetId: s.other });
  assert.equal(s.lines(id)[0].trace, trace, 'merged: the pointer stays');
  s.must('update_document', { documentId: id, patch: { contactId: null } });
  assert.equal(s.lines(id)[0].trace, null);
  const free = s.must('create_document', { type: 'quote', lines: [s.fill()] }).document.id;
  assert.ok(s.lines(free)[0].trace, 'priced for nobody');
  s.must('update_document', { documentId: free, patch: { contactId: s.other } });
  assert.equal(s.lines(free)[0].trace, null);
});

test('R7: another currency takes the trace of every line that is not priced again', () => {
  const s = shop();
  const id = s.doc('invoice', [{ ...s.fill() }]);
  const r = s.w.run('update_document', { documentId: id, patch: { currency: 'EUR' }, idempotencyKey: 'eur' });
  const [line] = s.lines(id);
  if (r.ok) assert.equal(line.trace, null);
  else assert.ok(line.trace, `${r.error}: nothing was written`);
});

test('R8: a copy for the same customer keeps the trace of its source: quote, order, part delivery, invoice, duplicate, version', () => {
  for (const units of [false, true]) {
    const s = shop({ units });
    const quoteId = s.doc('quote', [s.fill(units ? { unit: 'Karton' } : {})]);
    const [{ trace, price }] = s.lines(quoteId);
    assert.ok(trace);
    assert.equal(price, units ? 45_000 : 3750);
    const copy = s.must('duplicate_document', { documentId: quoteId }).document.id;
    assert.equal(s.lines(copy)[0].trace, trace, 'duplicate');
    s.must('quotes_send', { quoteId });
    s.must('quotes_accept', { quoteId });
    const made = s.must('sales_order_from_quote', { quoteId });
    const orderId = made.salesOrder?.id ?? made.salesOrderId;
    assert.equal(s.soLines(orderId)[0].trace, trace, 'order from quote');
    s.must('sales_order_confirm', { salesOrderId: orderId });
    const bill = s.must('sales_order_invoice', { salesOrderId: orderId, lines: [{ soLineId: s.soLines(orderId)[0].id, quantityMilli: 1000 }] });
    const invoiceId = bill.invoiceId ?? bill.document?.id ?? bill.invoice?.id ?? bill.documentId;
    const [part] = s.lines(invoiceId);
    assert.deepEqual([part.trace, part.price], [trace, price], 'an invoice over a part');
    assert.equal(s.explain(part.id).line.words.de, units ? 'Berechnet für den 16.07.2026 und 3 Karton' : 'Berechnet für den 16.07.2026 und 3 piece');
  }
});

test('R1, R8, R9: an order duplicated asks the price again; a line it cannot ask keeps its trace, but not for another customer', () => {
  const s = shop({ units: true });
  const orderId = s.order([s.fill({ unit: 'Karton' })]);
  const [{ trace }] = s.soLines(orderId);
  const dup = (extra = {}) => {
    const r = s.must('sales_order_duplicate', { salesOrderId: orderId, ...extra });
    const [l] = s.soLines(r.salesOrder?.id ?? r.salesOrderId);
    return [l.price, l.trace];
  };
  assert.deepEqual(dup(), [45_000, trace], 'the same question, the same answer');
  const [price, asked] = dup({ contactId: s.other });
  assert.deepEqual([price, s.trace(asked).price_minor], [48_000, 48_000]);
  s.must('settings_set', { key: 'items.units', value: 'off' });
  s.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 1 } });
  assert.deepEqual(dup(), [45_000, trace], 'counted in a unit while units are off: copied');
  assert.deepEqual(dup({ contactId: s.other }), [45_000, null]);
});

test('R7: another customer or currency together with its lines, each named: the price stays, its trace goes', () => {
  const s = shop();
  s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
  const line = (l) => ({ itemId: s.itemId, description: 'Kabel', quantityMilli: 3000, unitPriceMinor: l.price, taxCode: 'UST81' });
  const orderId = s.order([s.fill()]);
  const [o] = s.soLines(orderId);
  s.must('sales_order_update', { salesOrderId: orderId, contactId: s.other, lines: [{ ...line(o), soLineId: o.id }] });
  assert.deepEqual([s.soLines(orderId)[0].price, s.soLines(orderId)[0].trace], [3750, null]);
  const id = s.doc('invoice', [s.fill()]);
  const [l] = s.lines(id);
  s.must('update_document', { documentId: id, patch: { currency: 'EUR', lines: [{ ...line(l), id: l.id }] } });
  assert.deepEqual([s.lines(id)[0].price, s.lines(id)[0].trace], [3750, null]);
});

test('R5: a line sent back without its id and asked again points to the new answer, not to the one it had', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  const [was] = s.lines(id);
  s.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 4100 } });
  s.must('update_document', { documentId: id, patch: { lines: [s.fill()] } });
  const [now] = s.lines(id);
  assert.notEqual(now.trace, was.trace);
  assert.ok(s.trace(now.trace).not_used_json.includes('4100'));
});

test('an answer is linked only to exactly what is written: price, unit, factor and currency', () => {
  const s = shop();
  const said = { day: '2026-07-16', quantityMilli: 1000, unit: 'Karton', unitNum: 12, unitDen: 1, priceMinor: 45_000, currency: 'CHF', source: 'item', stockUnit: 'piece', steps: [], notUsed: [] };
  const written = { minor: 45_000, unit: 'Karton', num: 12, den: 1 };
  const link = (over = {}, currency = 'CHF') => pointerOf(s.w.ctx, newTrace(currency), said, { ...written, ...over }, 'test');
  assert.ok(link());
  assert.deepEqual([link({ minor: 44_999 }), link({ unit: null }), link({ num: 10 }), link({ den: 2 }), link({}, 'EUR')], [null, null, null, null, null]);
});

test('R10: undo and restore bring back the trace of the state, a removed line and another customer included', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
  const [{ id: lineId, trace }] = s.lines(id);
  const undo = (revisionId) => s.must('document_undo', { documentId: id, revisionId });
  const gone = s.edit(id, [{ op: 'line_remove', lineId }]);
  undo(gone.revisionId);
  assert.deepEqual(s.lines(id).map((l) => [l.id, l.trace]), [[lineId, trace]]);
  const r = s.must('update_document', { documentId: id, patch: { contactId: s.other } });
  assert.equal(s.lines(id)[0].trace, null);
  undo(r.revisionId ?? s.w.must('document_history', { documentId: id }).undoable);
  assert.equal(s.lines(id)[0].trace, trace, 'the state that comes back had its own customer');
});

test('R11, proof 8: a credit has no trace and tells the invoice line\'s, with that line\'s own sentence', () => {
  const s = shop();
  const id = s.doc('invoice', [{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }, s.fill()]);
  const [, line] = s.lines(id);
  s.edit(id, [{ op: 'line_set', lineId: line.id, fields: { unitPriceMinor: 3500 } }]);
  s.must('issue_invoice', { invoiceId: id });
  const credit = s.must('create_credit_note', { fromInvoiceId: id });
  const creditId = credit.creditNote?.id ?? credit.document?.id;
  const back = s.lines(creditId).find((l) => l.item_id === s.itemId);
  assert.equal(back.trace, null);
  const says = s.explain(back.id);
  assert.equal(says.line.state, 'credit_of_invoice');
  assert.equal(says.line.words.de, 'Gutschrift zur Rechnungszeile 2: es gilt ihr Preis. Berechnet wurden 37.50 für den 16.07.2026 und 3 piece, auf der Zeile stehen 35.00');
  assert.deepEqual(says.steps.map((x) => x.afterMinor), [3750]);
});

test('R1: the draft hint taken points to what was asked then; read only, it writes nothing', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  const [first] = s.lines(id);
  s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 3600, validFrom: '2026-02-01' });
  s.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  const before = s.traces();
  const hint = s.w.must('document_item_changes', { documentId: id });
  assert.equal(s.traces(), before);
  s.must('document_item_changes_apply', { documentId: id, version: hint.version });
  const [taken] = s.lines(id);
  assert.equal(taken.price, 3600);
  assert.notEqual(taken.trace, first.trace);
  assert.equal(s.trace(taken.trace).price_minor, 3600);
});

test('R1, R12: a Serie at the price of the day keeps the steps of its run, one at its template\'s price none', () => {
  for (const mode of ['template', 'item_current']) {
    const w = serieWorld(`trace-${mode}`);
    const c = (verb, input) => {
      const r = call(w.deps, verb, { workspaceId: w.workspaceId, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    const itemId = c('create_item', { name: 'Wartung', unit: 'piece', defaultUnitPriceMinor: 9500, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
    setSetting(w, 'recurring.item_price', mode);
    const s = serie(w, { anchorDate: '2026-07-01', lines: [{ itemId, description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 9000, taxCode: 'UST81' }] });
    tick(w, '2026-07-16');
    const documentId = settled(w, s.id).at(-1).document_id;
    assert.equal(linesOf(w, documentId).length, 1);
    const line = w.deps.store.db.prepare('SELECT unit_price_minor, price_trace_id FROM document_line WHERE document_id = ?').get(documentId);
    assert.deepEqual([line.unit_price_minor, line.price_trace_id !== null], mode === 'template' ? [9000, false] : [9500, true], mode);
  }
});

test('proof 3: after the issue nothing it came from can move the answer, and it names no customer', () => {
  const s = shop({ units: true });
  s.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL' } });
  s.must('create_contact', { name: 'Unbeteiligt AG', partyRole: 'customer' });
  s.must('price_lists_set_group_price', { priceListId: s.priceListId, priceGroup: 'KABEL', adjustBp: -1000, validFrom: '2026-01-01' });
  s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 3400, validFrom: '2026-01-01', minQtyMilli: 50_000 });
  const id = s.doc('invoice', [s.fill(), s.fill({ unit: 'Karton', quantityMilli: 2000 })]);
  s.must('issue_invoice', { invoiceId: id });
  const all = () => JSON.stringify(s.lines(id).map((l) => {
    const { line, ...rest } = s.explain(l.id);
    return [rest, line.state, line.words];
  }));
  const before = all();
  assert.equal(before.includes('Muster'), false, before);
  assert.ok(before.includes('Kundenpreis'));
  s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 100, validFrom: '2026-01-02' });
  s.must('price_lists_upsert', { priceListId: s.priceListId, name: 'Umbenannt', contactId: s.customer });
  s.must('update_item', { itemId: s.itemId, patch: { name: 'Draht', defaultUnitPriceMinor: 1, priceGroup: null } });
  s.w.store.db.prepare("UPDATE item_unit SET num = 10 WHERE item_id = ?").run(s.itemId);
  s.w.store.db.prepare("UPDATE item SET unit = 'Rolle' WHERE id = ?").run(s.itemId);
  s.w.store.db.prepare('DELETE FROM price_list_item').run();
  s.w.store.db.prepare('DELETE FROM price_list_group_price').run();
  s.must('settings_set', { key: 'items.units', value: 'off' });
  assert.equal(all(), before);
  s.must('contacts_merge', { sourceId: s.customer, targetId: s.other });
  assert.equal(all(), before);
  s.w.store.db.prepare("UPDATE contact SET name = 'Gelöscht' WHERE id IN (?, ?)").run(s.customer, s.other);
  assert.equal(all(), before, 'erased');
});

test('proof 4: the last step is the price of the trace, for every kind of price', () => {
  const s = shop({ units: true });
  s.must('settings_set', { key: 'items.price.kit_mode', value: 'sum_discounted' });
  s.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL', unitPrice: 'Karton', defaultUnitPriceMinor: 48_000 } });
  const kit = s.must('create_item', { name: 'Set', sku: 'SET', unit: 'piece', defaultUnitPriceMinor: 9900, defaultTaxCode: 'UST81' }).item.id;
  s.must('item_components_set', { itemId: kit, components: [{ itemId: s.itemId, quantityMilli: 2000 }] });
  s.must('update_item', { itemId: kit, patch: { kitDiscountBp: 1000 } });
  for (const contactId of [s.customer, s.other]) {
    const id = s.doc('invoice', [s.fill(), s.fill({ unit: 'Karton' }), { itemId: kit, fillFromItem: true, quantityMilli: 1000 }], { contactId });
    for (const l of s.lines(id)) {
      const t = s.trace(l.trace);
      assert.deepEqual([t.price_minor, JSON.parse(t.steps_json).at(-1).afterMinor], [l.price, l.price]);
    }
  }
});

test('proof 5: another book reads no pointer of this one, and a repeated call writes one row', () => {
  const s = shop();
  const input = { type: 'invoice', contactId: s.customer, lines: [s.fill()], idempotencyKey: 'once' };
  const id = s.w.must('create_document', input).document.id;
  const n = s.traces();
  assert.equal(s.w.must('create_document', input).document.id, id);
  s.doc('quote', [s.fill()]);
  assert.equal(s.traces(), n, 'the same question with the same answer is the same row');
  const t = shop({ store: s.w.store, ids: s.w.ids });
  const theirs = t.doc('invoice', [{ itemId: t.itemId, description: 'Kabel', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }]);
  s.w.store.db.prepare('UPDATE document_line SET price_trace_id = ? WHERE document_id = ?').run(s.lines(id)[0].trace, theirs);
  assert.equal(t.w.must('price_explain', { lineId: t.lines(theirs)[0].id }).from, 'recorded', 'a pointer whose row is not in this book reads as none');
});

test('the table refuses a change and a deletion; a row of a later format is not read', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  assert.throws(() => s.w.store.db.prepare('UPDATE price_trace SET price_minor = 1').run());
  assert.throws(() => s.w.store.db.prepare('DELETE FROM price_trace').run());
  s.w.store.db.prepare("INSERT INTO price_trace SELECT workspace_id, 'next', 2, day, quantity_milli, unit, unit_num, unit_den, price_minor, currency, source, stock_unit, steps_json, not_used_json, created_at FROM price_trace LIMIT 1").run();
  s.w.store.db.prepare("UPDATE document_line SET price_trace_id = 'next' WHERE document_id = ?").run(id);
  assert.equal(s.explain(s.lines(id)[0].id).from, 'recorded');
});

test('proof 6: an explainer that throws and a row that cannot be stored stop nothing: the same writes, only without a trace', () => {
  const run = (broken) => {
    const s = shop();
    const { db } = s.w.store;
    s.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
    let hit = 0;
    if (broken === 'row') db.exec("CREATE TRIGGER no_trace BEFORE INSERT ON price_trace BEGIN SELECT RAISE(ABORT, 'broken'); END");
    if (broken === 'words') {
      const prepare = db.prepare.bind(db);
      db.prepare = (sql) => {
        if (/explainResolved/.test(new Error().stack)) {
          hit += 1;
          throw new Error('broken');
        }
        return prepare(sql);
      };
    }
    const id = s.doc('invoice', [s.fill()]);
    const quoteId = s.doc('quote', [s.fill()]);
    const orderId = s.order([s.fill()]);
    s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 3600, validFrom: '2026-02-01' });
    s.must('document_item_changes_apply', { documentId: id, version: s.w.must('document_item_changes', { documentId: id }).version });
    s.must('issue_invoice', { invoiceId: id });
    if (broken === 'words') assert.ok(hit >= 4, 'the explainer was reached');
    assert.ok([...s.lines(id), ...s.lines(quoteId), ...s.soLines(orderId)].every((l) => (l.trace === null) === (broken !== null)), String(broken));
    const strip = (rows) => rows.map(({ price_trace_id: _t, ...r }) => r);
    return [strip(s.rows('SELECT * FROM document_line')), strip(s.rows('SELECT * FROM so_line')), s.rows('SELECT * FROM document'), s.rows('SELECT * FROM journal_line')].map((x) => JSON.stringify(x));
  };
  const whole = run(null);
  assert.deepEqual(run('row'), whole);
  assert.deepEqual(run('words'), whole);
});

test('an error that ends the whole transaction is passed on: a refused call leaves nothing, on an invoice, a quote and an order', () => {
  // A full disk, an I/O error or no memory: SQLite rolls everything back by itself. `ROLLBACK` in a trigger does the same.
  for (const broken of ['row', 'words', 'disk']) {
    for (const kind of Object.keys(PAPERS)) {
      for (const room of broken === 'disk' ? [0, 6, 12, 18, 24, 30, 36] : [0]) {
        const s = shop();
        const { db } = s.w.store;
        const p = PAPERS[kind](s);
        const id = p.make([s.fill(), s.fill({ quantityMilli: 5000 })]);
        const tables = ['document_line', 'so_line', 'document', 'sales_order', 'audit_log', 'price_trace', 'document_revision'];
        const book = () => tables.map((t) => JSON.stringify(s.rows(`SELECT * FROM ${t}`)));
        const before = book();
        const { prepare } = db;
        let hit = 0;
        if (broken === 'row') db.exec("CREATE TRIGGER full BEFORE INSERT ON price_trace BEGIN SELECT RAISE(ROLLBACK, 'full'); END");
        if (broken === 'disk') db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true }) + room}`);
        if (broken === 'words') {
          db.prepare = function (sql) {
            if (hit === 0 && db.inTransaction && /explainResolved/.test(new Error().stack)) {
              hit += 1;
              db.exec('ROLLBACK');
              throw new Error('full');
            }
            return prepare.call(db, sql);
          };
        }
        const lines = Array.from({ length: broken === 'disk' ? 60 : 4 }, (_, i) => s.fill({ quantityMilli: (i + 7) * 1000 }));
        let answer;
        try {
          p.update(id, { lines }, (verb, input) => (answer = s.w.run(verb, { ...input, idempotencyKey: 'full' })));
        } catch (e) {
          answer = { ok: false, error: String(e) };
        }
        delete db.prepare;
        const where = `${broken}, ${kind}, ${room} pages of room`;
        if (broken !== 'disk') assert.equal(answer.ok, false, where);
        if (broken === 'words') assert.equal(hit, 1, where);
        assert.equal(db.inTransaction, false, where);
        if (!answer.ok) assert.deepEqual(book(), before, where);
      }
    }
  }
});

test('R1: a quote from its own verb, a duplicate at the prices of the day, and a line stamped anew by the hint keep what was asked', () => {
  const s = shop({ units: true });
  const q = s.must('quotes_create', { contactId: s.customer, lines: [s.fill()] });
  const [quoted] = s.lines(q.document?.id ?? q.quote?.id);
  assert.equal(s.trace(quoted.trace).price_minor, 3750);

  s.must('settings_set', { key: 'documents.duplicate.prices', value: 'current' });
  const id = s.doc('invoice', [s.fill()]);
  s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 3600, validFrom: '2026-08-01' });
  const [copy] = s.lines(s.later('duplicate_document', { documentId: id }).document.id);
  assert.deepEqual([copy.price, s.trace(copy.trace).price_minor, s.trace(copy.trace).day], [3600, 3600, '2026-08-03']);

  s.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 43_000, unit: 'Karton', validFrom: '2026-01-01' });
  const boxed = s.doc('invoice', [s.fill({ unit: 'Karton', quantityMilli: 1000 })]);
  const [was] = s.lines(boxed);
  s.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 10, den: 1, reason: 'neue Packung' });
  s.must('document_item_changes_apply', { documentId: boxed, version: s.w.must('document_item_changes', { documentId: boxed }).version, restamp: [1] });
  const [now] = s.lines(boxed);
  assert.deepEqual([s.trace(was.trace).unit_num, s.trace(now.trace).unit_num], [12, 10], 'the factor of the new stamp');
  assert.equal(s.explain(now.id).line.state, 'priced');
});

test('R5, R7: a line without its id takes no old trace when the customer changes with it, or when it names another article', () => {
  const s = shop();
  s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
  const plain = (itemId) => ({ itemId, description: 'Kabel', quantityMilli: 3000, unitPriceMinor: 3750, taxCode: 'UST81' });
  const same = s.doc('invoice', [s.fill()]);
  const [{ trace }] = s.lines(same);
  s.must('update_document', { documentId: same, patch: { lines: [plain(s.itemId)] } });
  assert.equal(s.lines(same)[0].trace, trace, 'the same line sent back');
  s.must('update_document', { documentId: same, patch: { contactId: s.other, lines: [plain(s.itemId)] } });
  assert.deepEqual([s.lines(same)[0].price, s.lines(same)[0].trace], [3750, null], 'for another customer');
  const second = s.must('create_item', { name: 'Kabel', sku: 'K-ZWEI', unit: 'piece', kind: 'product', defaultUnitPriceMinor: 3750, defaultTaxCode: 'UST81' }).item.id;
  const id = s.doc('invoice', [s.fill()]);
  s.must('update_document', { documentId: id, patch: { lines: [plain(second)] } });
  assert.deepEqual([s.lines(id)[0].item_id, s.lines(id)[0].trace], [second, null], 'another article');
});

test('R7: another currency on an order, its lines not sent, takes their traces; R10: a restore whose only difference is the trace brings it back', () => {
  const s = shop();
  const orderId = s.order([s.fill()]);
  const r = s.w.run('sales_order_update', { salesOrderId: orderId, currency: 'EUR', idempotencyKey: 'eur-order' });
  const [o] = s.soLines(orderId);
  if (r.ok) assert.equal(o.trace, null);
  else assert.ok(o.trace, `${r.error}: nothing was written`);

  const id = s.doc('invoice', [s.fill()]);
  const lineId = s.lines(id)[0].id;
  const ask = () => s.edit(id, [{ op: 'line_set', lineId, fields: { fillFromItem: true, description: 'Kabel, blau' } }]);
  ask();
  const { revisionId } = s.w.must('document_history', { documentId: id }).revisions.find((x) => x.revisionId && x.act === 'edit');
  const [was] = s.lines(id);
  const state = readDraftState(s.w.ctx, id);
  s.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 4100 } });
  ask();
  const [asked] = s.lines(id);
  assert.notEqual(asked.trace, was.trace);
  assert.equal(sameState(state, readDraftState(s.w.ctx, id)), true, 'nothing but the trace moved');
  s.must('document_restore', { documentId: id, revisionId });
  assert.equal(s.lines(id)[0].trace, was.trace);
});

test('no row names the customer\'s own list, also where its price did not count: on a return, and where it was refused', () => {
  const s = shop({ units: true });
  s.must('settings_set', { key: 'items.price.credit', value: 'own' });
  s.must('update_item', { itemId: s.itemId, patch: { creditPriceMinor: 2500 } });
  s.doc('credit_note', [s.fill()]);
  s.w.store.db.prepare('UPDATE item SET unit_price = NULL WHERE id = ?').run(s.itemId);
  s.must('price_lists_set_price', { priceListId: s.priceListId, itemId: s.itemId, priceMinor: 1000, unit: 'Karton', validFrom: '2026-01-03' });
  s.must('price_lists_unset_price', { priceListId: s.priceListId, itemId: s.itemId, validFrom: '2026-01-01' });
  s.doc('credit_note', [s.fill({ quantityMilli: 4000 })]);
  const rows = s.rows('SELECT * FROM price_trace');
  assert.ok(rows.length >= 2);
  assert.ok(rows.every((t) => JSON.parse(t.not_used_json).length > 0), 'the own list is told as not counted');
  assert.equal(JSON.stringify(rows).includes('Muster Bau'), false);
});

test('the state of a line looks at its unit, its currency and an open price; a credit by amount tells no unit price', () => {
  const s = shop({ units: true });
  const id = s.doc('invoice', [s.fill({ unit: 'Karton', quantityMilli: 1000 })]);
  const [{ id: lineId }] = s.lines(id);
  const state = () => s.explain(lineId).line.state;
  const put = (sql, ...args) => s.w.store.db.prepare(sql).run(...args);
  assert.equal(state(), 'priced');
  put('UPDATE document_line SET unit_num = 10 WHERE id = ?', lineId);
  assert.equal(state(), 'changed_after_pricing', 'another factor under the same price');
  put('UPDATE document_line SET unit_num = 12 WHERE id = ?', lineId);
  put("UPDATE document SET currency = 'EUR' WHERE id = ?", id);
  assert.equal(state(), 'changed_after_pricing', 'the same number in another currency');
  put("UPDATE document SET currency = 'CHF' WHERE id = ?", id);
  put('UPDATE document_line SET price_open = 1 WHERE id = ?', lineId);
  assert.equal(state(), 'no_price_yet');
  put('UPDATE document_line SET price_open = 0 WHERE id = ?', lineId);
  s.must('issue_invoice', { invoiceId: id });
  const c = s.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', amountMinor: 500 });
  assert.equal(s.explain(s.lines(c.creditNote?.id ?? c.document?.id)[0].id).line.state, 'credit_share');
});

test('proof 7: another trace alone is no change of the draft; on another day the draft still issues with the version read before', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  const read = s.w.must('get_document', { documentId: id });
  const version = read.document.draftVersion ?? read.draftVersion;
  assert.ok(version);
  const history = () => s.w.must('document_history', { documentId: id }).revisions.length;
  const n = history();
  const [first] = s.lines(id);
  const lines = [{ id: first.id, itemId: s.itemId, fillFromItem: true, quantityMilli: 3000, description: read.lines[0].description }];
  // The item price behind the customer's: the same 37.50, but another reason why the item price did not count.
  s.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 4100 } });
  s.must('update_document', { documentId: id, patch: { lines } });
  const [now] = s.lines(id);
  assert.notEqual(now.trace, first.trace);
  const after = s.w.must('get_document', { documentId: id });
  assert.deepEqual([history(), after.document.draftVersion ?? after.draftVersion], [n, version]);
  s.later('update_document', { documentId: id, patch: { lines } });
  assert.equal(s.trace(s.lines(id)[0].trace).day, '2026-08-03');
  s.later('issue_invoice', { invoiceId: id, draftVersion: version });
});

test('a read never answers the pointer, and no input can state one', () => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  const [{ trace }] = s.lines(id);
  assert.equal(JSON.stringify([s.w.must('get_document', { documentId: id }), s.w.must('document_history', { documentId: id })]).includes(trace), false);
  for (const key of ['priceTraceId', 'price_trace_id', 'trace'])
    assert.equal(s.w.run('create_document', { type: 'invoice', contactId: s.customer, lines: [{ itemId: s.itemId, description: 'Kabel', quantityMilli: 1000, unitPriceMinor: 1, taxCode: 'UST81', [key]: trace }], idempotencyKey: key }).ok
      ? s.lines(s.rows('SELECT id FROM document ORDER BY rowid DESC LIMIT 1')[0].id)[0].trace : null, null, key);
});

test('proof 5: a backup restored beside the original answers the same', (t) => {
  const s = shop();
  const id = s.doc('invoice', [s.fill()]);
  s.must('issue_invoice', { invoiceId: id });
  const orderId = s.order([s.fill({ quantityMilli: 1000 })]);
  const backupDir = mkdtempSync(join(tmpdir(), 'till-trace-'));
  t.after(() => rmSync(backupDir, { recursive: true, force: true }));
  const deps = { store: s.w.store, clock: s.w.ctx.clock, ids: s.w.ids, actor: 'user_1', backupDir };
  const made = createBackup(deps, { workspaceId: s.w.workspaceId, idempotencyKey: 'bk' });
  assert.ok(made.ok, JSON.stringify(made));
  const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: made.artifactRef, newWorkspaceName: 'Kopie GmbH', confirmed: true });
  assert.ok(copy.ok, JSON.stringify(copy));
  const there = copy.workspaceId;
  assert.notEqual(there, s.w.workspaceId);
  const answers = (workspaceId) => ['document_line', 'so_line'].flatMap((table) => s.rows(`SELECT id FROM ${table} WHERE workspace_id = ? ORDER BY rowid`, workspaceId))
    .map(({ id: lineId }) => {
      const r = getAction('price_explain').run({ ...s.w.ctx, workspaceId }, { workspaceId, lineId });
      assert.ok(r.ok, JSON.stringify(r));
      return told(r);
    });
  assert.equal(answers(s.w.workspaceId).length, 2);
  assert.ok(answers(s.w.workspaceId).every((a) => a[0] === 'stored'), orderId);
  assert.deepEqual(answers(there), answers(s.w.workspaceId));
});

test('proof 8: a line in pieces copied from a line in boxes, after the article went to another unit, says what was asked', () => {
  const s = shop({ units: true });
  s.must('settings_set', { key: 'documents.reprice_lines', value: 'keep' });
  const id = s.doc('invoice', [s.fill({ unit: 'Karton', quantityMilli: 2000 })]);
  const [boxed] = s.lines(id);
  s.edit(id, [{ op: 'line_set', lineId: boxed.id, fields: { unit: 'piece', quantityMilli: 24_000 } }]);
  s.w.store.db.prepare("UPDATE item SET unit = 'm' WHERE id = ?").run(s.itemId);
  const [line] = s.lines(s.must('duplicate_document', { documentId: id }).document.id);
  const r = s.explain(line.id);
  assert.equal(r.steps.at(-1).afterMinor, s.trace(line.trace).price_minor);
  assert.match(r.line.words.de, /16\.07\.2026/);
  assert.equal(r.line.words.de.includes(' m'), false, r.line.words.de);
});
