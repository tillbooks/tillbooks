// @ts-nocheck
// Critic of unit 1b, the invoice sheet, round 3 (docs/critics/invoice-sheet-r3.md). Non-author probes on dist/ of the repair of
// round 2: credited lines sorted, the origin of a price, the word of a unit. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, lineRows, stockItem, deliver } from './so-w0-support.mjs';
import { unitWord } from '../../dist/core/sales/sheet/words.js';

const permutations = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
const all = (w, sql, ...p) => w.store.db.prepare(sql).all(...p).map((r) => ({ ...r }));
const unitsOn = (w, documentId) => w.must('document_sheet', { documentId }).pages.flatMap((p) => p.ops).filter((o) => o.op === 'text' && o.ref?.field === 'unit').map((o) => o.text);
const text = (base64) => Buffer.from(base64, 'base64').toString('latin1');

/** One order of four lines at four prices and two tax rates, billed whole and issued. */
function billed() {
  const w = book();
  const orderId = confirmedOrder(w, [1, 2, 3, 4].map((n) => ({ description: `Arbeit ${n}`, quantityMilli: 3000, unitPriceMinor: n * 1111, taxCode: n % 2 ? 'UST81' : 'UST26' })));
  const { invoiceId } = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: 'i' });
  w.must('issue_invoice', { invoiceId, idempotencyKey: 'ii' });
  return { w, orderId, invoiceId, so: lineRows(w, orderId).map((l) => l.id) };
}

test('soLineId: in each of the 24 orders every link names the line of its own position, its own quantity; entry, VAT return and order agree', () => {
  const outcome = (positions) => {
    const { w, orderId, invoiceId, so } = billed();
    const lines = positions.map((p) => ({ position: p, quantityMilli: p === 4 ? 3000 : p * 1000 - 500, ...(p === 2 ? {} : { soLineId: so[p - 1] }) }));
    const id = w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines, idempotencyKey: 'c' }).document.id;
    const links = all(w, `SELECT s.description AS ordered, d.description AS credited, d.credited_line_position AS pos, d.quantity_milli AS q, l.qty FROM so_line_invoice l
      JOIN so_line s ON s.id = l.so_line_id JOIN document_line d ON d.id = l.invoice_line_id WHERE l.invoice_id = ? ORDER BY d.position`, id);
    assert.deepEqual(links, [1, 3, 4].map((p) => ({ ordered: `Arbeit ${p}`, credited: `Arbeit ${p}`, pos: p, q: p === 4 ? 3000 : p * 1000 - 500, qty: -(p === 4 ? 3000 : p * 1000 - 500) })), positions.join());
    assert.equal(w.must('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines, idempotencyKey: 'c' }).document.id, id, 'a retry answers the same draft');
    w.must('issue_credit_note', { creditNoteId: id, idempotencyKey: 'ci' });
    return {
      order: all(w, 'SELECT description, invoiced_qty FROM so_line WHERE sales_order_id = ? ORDER BY sort', orderId),
      entry: all(w, 'SELECT a.number, l.debit_minor, l.credit_minor, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = (SELECT posted_entry_id FROM document WHERE id = ?) ORDER BY 1, 2, 3, 4', id),
      vat: w.must('vat_return', { periodStart: '2026-07-01', periodEnd: '2026-09-30' }),
    };
  };
  const rising = outcome([1, 2, 3, 4]);
  assert.ok(rising.entry.length > 2);
  for (const p of permutations([1, 2, 3, 4])) assert.deepEqual(outcome(p), rising, p.join());
});

test('a refusal still names the line by its place in the request', () => {
  const { w, invoiceId, so } = billed();
  const credit = (lines) => w.run('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', lines, idempotencyKey: 'x' });
  const of = (r) => [r.ok, r.field, r.position];
  assert.deepEqual(of(credit([{ position: 4, soLineId: so[3] }, { position: 1, soLineId: so[1] }])), [false, 'lines[1].soLineId', 1]);
  assert.deepEqual(of(credit([{ position: 4, soLineId: so[0] }, { position: 1, soLineId: so[0] }])), [false, 'lines[0].soLineId', 4]);
  assert.deepEqual(of(credit([{ position: 3 }, { position: 1, quantityMilli: 9000 }])), [false, 'lines[1].quantityMilli', 1]);
});

/** An article in pieces and boxes, units on; two boxes and a free line billed. */
function boxes() {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('un') });
  const id = w.must('create_document', {
    type: 'invoice', contactId: w.contactId, currency: 'CHF', idempotencyKey: w.key('d'),
    lines: [
      { itemId, quantityMilli: 5000, unitPriceMinor: 100, taxCode: 'UST81' },
      { itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1200, taxCode: 'UST81' },
      { itemId, quantityMilli: 1000, fillFromItem: true },
      { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 900, taxCode: 'UST81' },
    ],
  }).document.id;
  w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('i') });
  return { w, id, itemId };
}
const origins = (w, id) => all(w, 'SELECT price_origin AS o FROM document_line WHERE document_id = ? ORDER BY position', id).map((r) => r.o);

test('price_origin: whole, by lines and by quantity write `source` and keep the unit, by amount never', () => {
  const { w, id } = boxes();
  assert.deepEqual(unitsOn(w, id), ['Stk', 'box', 'Stk']);
  const credit = (o) => w.must('create_credit_note', { fromInvoiceId: id, idempotencyKey: w.key('c'), ...o }).document.id;
  const whole = credit({});
  assert.deepEqual([origins(w, whole), unitsOn(w, whole)], [['source', 'source', 'source', 'source'], ['Stk', 'box', 'Stk']]);
  const part = credit({ mode: 'partial', lines: [{ position: 3 }, { position: 2, quantityMilli: 1000 }] });
  assert.deepEqual([origins(w, part), unitsOn(w, part)], [['source', 'source'], ['box', 'Stk']]);
  // The net of the invoice: every share is a price of the invoice where the quantity is one, and none is goods.
  const amount = credit({ mode: 'partial', amountMinor: 500 + 2400 + 100 + 900 });
  assert.deepEqual(unitsOn(w, amount), []);
  assert.equal(origins(w, amount).includes('source'), false);
  // From before the column: told by its price; a later edit of the head does not touch it.
  for (const c of [whole, part, amount]) w.store.db.prepare('UPDATE document_line SET price_origin = NULL WHERE document_id = ?').run(c);
  w.must('update_document', { documentId: part, patch: { notes: 'Rückgabe' }, idempotencyKey: w.key('u') });
  assert.deepEqual([unitsOn(w, whole), unitsOn(w, part)], [['Stk', 'box', 'Stk'], ['box', 'Stk']]);
});

test('an issued Gutschrift keeps sheet and PDF when the origin of its lines is changed or lost', () => {
  const { w, id } = boxes();
  const c = w.must('create_credit_note', { fromInvoiceId: id, idempotencyKey: 'c' }).document.id;
  w.must('issue_credit_note', { creditNoteId: c, idempotencyKey: 'ci' });
  const read = () => [w.must('document_sheet', { documentId: c }).pages, w.must('get_document', { documentId: c, include: ['pdf'] }).pdf.base64];
  const before = read();
  for (const o of [null, 'typed', 'calculated']) {
    w.store.db.prepare('UPDATE document_line SET price_origin = ? WHERE document_id = ?').run(o, c);
    assert.deepEqual(read(), before);
  }
});

test('the word of a unit: nothing, spaces, zero, negative, fractions, capitals', () => {
  const say = (unit, q, l = 'de-CH') => unitWord(unit, q, l);
  assert.deepEqual([say(null, 1000), say('', 1000), say('  ', 1000), say(' day ', 1000), say(' Palette ', 2000)], ['', '', '', 'Tag', 'Palette']);
  assert.deepEqual([say('day', 0), say('day', -1000), say('day', -2000), say('day', 1), say('Day', 2000), say('constructor', 1000), say('toString', 1)], ['Tage', 'Tag', 'Tage', 'Tage', 'Day', 'constructor', 'toString']);
  assert.deepEqual([0, 1999, 2000, -1999].map((q) => say('day', q, 'fr-CH')), ['jour', 'jour', 'jours', 'jour']);
});

test('order confirmation, proforma and delivery note print the word; what was filed before stays; the answers keep the code', () => {
  const w = book();
  const s = stockItem(w, 10);
  w.store.db.prepare("UPDATE item SET unit = 'm2' WHERE id = ?").run(s.itemId);
  w.must('settings_set', { key: 'sales_orders.proforma', value: 'on', idempotencyKey: 'p' });
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.match(text(w.must('sales_order_render', { salesOrderId: orderId, kind: 'proforma' }).preview.base64), /\(2 m\xb2 \| /);
  const file = (fileId) => all(w, 'SELECT b.content FROM stored_file f JOIN stored_file_blob b ON b.sha256 = f.sha256 AND b.workspace_id = f.workspace_id WHERE f.id = ?', fileId)[0].content;
  const first = w.must('sales_order_render', { salesOrderId: orderId, idempotencyKey: 'r1' });
  assert.match(Buffer.from(file(first.artifactDocumentId)).toString('latin1'), /\(2 m\xb2 \| /);
  // A confirmation filed before the words (another hash) stays as it is; the next one is a new version beside it.
  const kept = Buffer.from(file(first.artifactDocumentId)).toString('base64');
  w.store.db.prepare("UPDATE sales_order SET confirmation_hash = 'old' WHERE id = ?").run(orderId);
  const next = w.must('sales_order_render', { salesOrderId: orderId, idempotencyKey: 'r2' });
  assert.deepEqual([next.newVersion, next.versions, Buffer.from(file(first.artifactDocumentId)).toString('base64') === kept], [true, 2, true]);
  const note = deliver(w, orderId, s.locationId).deliveryNote.id;
  const slip = w.must('delivery_note_render', { deliveryNoteId: note, idempotencyKey: 'd1' });
  const bytes = Buffer.from(file(slip.artifactDocumentId)).toString('latin1');
  assert.match(bytes, /\(2 m\xb2 \| /);
  w.store.db.prepare("UPDATE so_line SET stamp_unit = 'day'").run();
  assert.equal(w.must('delivery_note_render', { deliveryNoteId: note, idempotencyKey: 'd2' }).artifactDocumentId, slip.artifactDocumentId, 'an issued slip is filed once');
  assert.equal(w.must('get_item', { itemId: s.itemId }).item.unit, 'm2');
});
