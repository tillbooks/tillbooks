// @ts-nocheck
/**
 * Money critic, round 2, on the repair of the three engine points of a line (A10 US-A10.31, US-A10.32). Not the author's tests.
 * Findings 1 and 2 and three held tests are about the stand-ins, parked on `claude/build-invoice-line-standins-parked`
 * (docs/critics/invoice-line-points-r2.md). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, confirmedOrder } from './so-w0-support.mjs';

const BOX = { unit: 'box', unitNum: 3, unitDen: 1 };
const PIECE = { unit: 'piece', unitNum: 1, unitDen: 1 };
const free = (description, unitPriceMinor, quantityMilli = 1000) => ({ description, quantityMilli, unitPriceMinor, taxCode: 'UST81' });
const bare = (l, more = {}) => ({ ...(l.itemId ? { itemId: l.itemId } : {}), description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, ...more });
const anew = (l) => ({ id: null, ...l });

function world({ units = false, settings = {} } = {}) {
  const w = book();
  const run = (verb, input = {}) => w.run(verb, { ...(/^get_/.test(verb) ? {} : { idempotencyKey: w.key('k') }), ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  if (units) must('settings_set', { key: 'items.units', value: 'on' });
  for (const [key, value] of Object.entries(settings)) must('settings_set', { key, value });
  const item = (name, price) => must('create_item', { name, unit: 'piece', defaultUnitPriceMinor: price, defaultTaxCode: 'UST81' }).item.id;
  const fromQuote = (lines, more = {}) => {
    const quoteId = must('quotes_create', { contactId: w.contactId, lines }).document.id;
    must('quotes_send', { quoteId });
    must('quotes_accept', { quoteId });
    return must('quotes_convert', { quoteId, to: 'invoice', ...more }).document.id;
  };
  const lines = (documentId) => must('get_document', { documentId }).lines;
  const save = (documentId, sent) => run('update_document', { documentId, patch: { lines: sent } });
  const differs = (documentId) => must('get_document', { documentId }).agreedPriceDiffers.map((l) => [l.position, l.order, l.invoice]);
  const rows = (documentId) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId);
  return { ...w, run, must, item, fromQuote, lines, save, differs, rows };
}

/** One article for every hour, two rates, each with its own words: Konzept 200.00, Umsetzung 150.00. */
function rates(settings) {
  const w = world({ settings });
  const itemId = w.item('Beratung', 15000);
  const of = (description, unitPriceMinor, quantityMilli) => ({ itemId, ...free(description, unitPriceMinor, quantityMilli) });
  const id = w.fromQuote([of('Konzept', 20000, 2000), of('Umsetzung', 15000, 10000)]);
  return { ...w, of, id };
}

test('finding 3 (LOW): a factor on a line without an article that is no whole number is no crash', () => {
  const w = world();
  const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [free('Montage', 10000)] }).document.id;
  const { store, clock, ids } = w.ctx;
  for (const unitNum of [1.5, 'x']) {
    const input = { workspaceId: w.workspaceId, documentId: id, patch: { lines: [{ ...free('Montage', 10000), unitNum, unitDen: 1 }] }, idempotencyKey: `f${unitNum}` };
    const r = handleRest('update_document', input, { store, clock, ids, actor: 'agent' }).body;
    assert.notEqual(r.error, 'unexpected_error', String(unitNum));
  }
});

test('finding 4 (LOW): the refusal and the field say that the unit counts too', async () => {
  const { getAction } = await import('../../dist/api/registry.js');
  const text = JSON.stringify(getAction('update_document').inputSchema);
  assert.match(text, /only when it says exactly the same \([^)]*unit[^)]*\)/);
});

test('held: units turned off, a box of an order sent back without its unit and id is asked for, with its id it stays a box', () => {
  const w = world({ units: true });
  const itemId = w.item('Kabel', 400);
  w.must('item_unit_set', { itemId, unit: 'box', num: 3, den: 1 });
  const orderId = confirmedOrder(w, [{ itemId, ...free('Kabel', 1000), ...BOX }]);
  const r = w.must('sales_order_invoice', { salesOrderId: orderId });
  const id = r.invoiceId ?? r.document?.id ?? r.invoice?.id;
  w.must('settings_set', { key: 'items.units', value: 'off' });
  const before = w.rows(id);
  const link = () => w.store.db.prepare('SELECT qty FROM so_line_invoice WHERE invoice_id = ?').all(id);
  const linked = link();
  const [l] = w.lines(id);
  // Develop stored one piece at the price of a box here, and a third of the order line as billed.
  assert.equal(w.save(id, [bare(l)]).error, 'line_ids_needed');
  assert.deepEqual([w.rows(id), link()], [before, linked]);
  assert.equal(w.save(id, [bare(l, { id: l.id })]).ok, true);
  assert.deepEqual([w.rows(id), link()], [before, linked]);
});
