// @ts-nocheck
/**
 * Money critic, round 1, on the three engine points of a line (A10 US-A10.31, US-A10.32, A13). Not the author's tests.
 * Finding 1 is repaired and findings 2 and 3 went with the parked stand-ins (`claude/build-invoice-line-standins-parked`); an open finding is a `todo` test with its number (docs/critics/invoice-line-points-r1.md). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { book } from './so-w0-support.mjs';

const BOX = { unit: 'box', unitNum: 10, unitDen: 1 };
const PIECE = { unit: 'piece', unitNum: 1, unitDen: 1 };
const free = (description, unitPriceMinor, quantityMilli = 1000) => ({ description, quantityMilli, unitPriceMinor, taxCode: 'UST81' });
const bare = (l, more = {}) => ({ ...(l.itemId ? { itemId: l.itemId } : {}), description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, ...more });

function world({ units = false, settings = {}, shared = {} } = {}) {
  const w = book(shared);
  const run = (verb, input = {}) => w.run(verb, { ...(/^get_/.test(verb) ? {} : { idempotencyKey: w.key('k') }), ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  if (units) must('settings_set', { key: 'items.units', value: 'on' });
  for (const [key, value] of Object.entries(settings)) must('settings_set', { key, value });
  const item = (name, price) => must('create_item', { name, unit: 'piece', defaultUnitPriceMinor: price, defaultTaxCode: 'UST81' }).item.id;
  const boxed = (name, price) => {
    const itemId = item(name, price);
    must('item_unit_set', { itemId, unit: 'box', num: 10, den: 1 });
    return itemId;
  };
  const plain = (lines) => must('create_document', { type: 'invoice', contactId: w.contactId, lines }).document.id;
  const fromQuote = (lines) => {
    const quoteId = must('quotes_create', { contactId: w.contactId, lines }).document.id;
    must('quotes_send', { quoteId });
    must('quotes_accept', { quoteId });
    return must('quotes_convert', { quoteId, to: 'invoice' }).document.id;
  };
  const lines = (documentId) => must('get_document', { documentId }).lines;
  const save = (documentId, sent) => run('update_document', { documentId, patch: { lines: sent } });
  const differs = (documentId) => must('get_document', { documentId }).agreedPriceDiffers.map((l) => [l.position, l.order, l.invoice]);
  const rows = (documentId) => w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(documentId);
  return { ...w, run, must, item, boxed, plain, fromQuote, lines, save, differs, rows };
}

test('finding 1 (MEDIUM): 12.00 a piece sent back without an id as 12.00 a box is a price somebody stated, not the list\'s', () => {
  const w = world({ units: true });
  const id = w.plain([{ itemId: w.boxed('Schraube', 1200), quantityMilli: 1000, taxCode: 'UST81' }]);
  assert.equal(w.save(id, [bare(w.lines(id)[0], BOX)]).ok, true);
  assert.deepEqual(w.rows(id).map((r) => [r.unit, r.unit_price_minor, r.price_origin]), [['box', 1200, 'typed']], 'the list says 120.00 a box');
  const [l] = w.lines(id);
  assert.equal(w.save(id, [bare(l, { id: l.id, ...BOX, quantityMilli: 2000 })]).ok, true);
  assert.equal(w.rows(id)[0].unit_price_minor, 1200, 'a new quantity moves no price somebody stated');
});

test('finding 1 (MEDIUM): a price of a quote never comes back a tenth of what was agreed', () => {
  const w = world({ units: true });
  const id = w.fromQuote([{ itemId: w.boxed('Schraube', 1200), quantityMilli: 1000, unitPriceMinor: 1100, taxCode: 'UST81' }]);
  // Either it asks which line this is, or it is stored as a price somebody stated.
  if (w.save(id, [bare(w.lines(id)[0], BOX)]).error === 'line_ids_needed') return;
  const [l] = w.lines(id);
  w.save(id, [bare(l, { id: l.id, ...PIECE })]);
  assert.equal(w.rows(id)[0].unit_price_minor, 1100, '11.00 a piece was agreed');
});

test('finding 2 (MEDIUM): the lines of the quote written again in another order depart from nothing', () => {
  const w = world({ settings: { 'documents.agreed_price_differs': 'reason' } });
  const id = w.fromQuote([free('Montage', 10000), free('Montage', 7000)]);
  assert.equal(w.save(id, [{ id: null, ...free('Montage', 7000) }, { id: null, ...free('Montage', 10000) }]).ok, true);
  assert.deepEqual(w.differs(id), []);
  assert.equal(w.run('issue_invoice', { invoiceId: id }).ok, true);
});

test('finding 2 (MEDIUM): more work above the line written again at the agreed price is more work', () => {
  const w = world();
  const id = w.fromQuote([free('Montage', 10000), free('Fahrt', 5000)]);
  const fee = w.lines(id)[1];
  const keep = bare(fee, { id: fee.id });
  assert.equal(w.save(id, [keep]).ok, true);
  assert.equal(w.save(id, [{ id: null, ...free('Montage', 9000) }, { id: null, ...free('Montage', 10000) }, keep]).ok, true);
  assert.deepEqual(w.differs(id), []);
});

test('finding 2 (MEDIUM): more work is not held against an option the customer did not pick', () => {
  const w = world({ settings: { 'documents.agreed_price_differs': 'reason' } });
  const id = w.fromQuote([free('Montage', 10000), { ...free('Montage', 9000), optional: true }]);
  const [a] = w.lines(id);
  assert.equal(w.save(id, [bare(a, { id: a.id }), { id: null, ...free('Montage', 10000) }]).ok, true);
  assert.deepEqual(w.differs(id), []);
  assert.equal(w.run('issue_invoice', { invoiceId: id }).ok, true);
});

test('finding 4 (LOW): a line kept without its id and without its price keeps the origin a line with its id keeps', { todo: 'finding 4' }, () => {
  const w = world();
  const id = w.fromQuote([{ itemId: w.item('Regal', 2000), description: 'Regal', quantityMilli: 1000, unitPriceMinor: 2000, taxCode: 'UST81' }]);
  const before = w.rows(id);
  const { unitPriceMinor: _p, ...sent } = bare(w.lines(id)[0]);
  assert.equal(w.save(id, [sent]).ok, true);
  assert.deepEqual(w.rows(id), before);
});

test('finding 5 (LOW): units off, the list in another currency: a price left out stays also where the quantity does not move', { todo: 'finding 5' }, () => {
  const w = world();
  const itemId = w.item('Messestand', 10000);
  const quoteId = w.must('quotes_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 1000 }] }).document.id;
  w.store.db.prepare("UPDATE item SET currency = 'EUR' WHERE id = ?").run(itemId);
  const line = { id: w.lines(quoteId)[0].id, itemId, quantityMilli: 1000, taxCode: 'UST81' };
  assert.equal(w.run('quotes_update', { quoteId, patch: { lines: [{ ...line, quantityMilli: 3000 }] } }).ok, true, 'held: the repair');
  const same = w.run('quotes_update', { quoteId, patch: { lines: [{ ...line, quantityMilli: 3000, description: 'Messestand Nord' }] } });
  assert.equal(same.ok, true, JSON.stringify(same));
});

test('held: a wrong field credits nothing, by the registry, REST and MCP; the right call replays under its key', () => {
  const w = world();
  const invoiceId = w.plain([free('Stuhl', 10000, 5000), free('Tisch', 20000, 2000)]);
  w.must('issue_invoice', { invoiceId });
  const { store, clock, ids } = w.ctx;
  const deps = { store, clock, ids, actor: 'agent' };
  const base = { workspaceId: w.workspaceId, fromInvoiceId: invoiceId };
  const mcp = (input) => {
    const r = callTool(deps, 'create_credit_note', input);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  const doors = [(i) => w.run('create_credit_note', i), (i) => handleRest('create_credit_note', i, { store, clock, ids, actor: 'agent' }).body, mcp];
  const line = (more) => ({ mode: 'partial', lines: [{ position: 1, ...more }] });
  const wrong = [{ positions: [1] }, { line: [{ position: 1 }] }, { amount: 500 }, { amountMinr: 500 }, { invoiceId }, { expectVersion: 1 }, line({ quantity: 2000 }), line({ quantity_milli: 2000 }), line({ unitPriceMinor: 1 }), line({ id: 'x' }), { mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }, { position: 2, qty: 1 }] }];
  const count = () => store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE type = 'credit_note'").get().n;
  for (const [i, door] of doors.entries()) {
    for (const [j, w2] of wrong.entries()) assert.equal(door({ ...base, ...w2, idempotencyKey: `x${i}-${j}` }).error, 'unknown_field', `${i} ${JSON.stringify(w2)}`);
  }
  assert.equal(count(), 0);
  // What the Studio's dialog sends, its three arms.
  const good = { ...base, ...line({ quantityMilli: 2000 }), reason: 'Rückgabe', idempotencyKey: 'g' };
  const first = doors[1](good);
  assert.equal(first.lines[0].quantityMilli, 2000);
  assert.deepEqual(doors[1](good), first);
  assert.equal(count(), 1);
  assert.equal(doors[1]({ ...base, mode: 'partial', amountMinor: 500, idempotencyKey: 'a' }).ok, true);
  assert.equal(doors[1]({ ...base, mode: 'full', idempotencyKey: 'f' }).ok, true);
});

test('held: a replay answers what the first call answered, whatever the draft became, under both settings', () => {
  for (const mode of ['refuse', 'allow']) {
    const w = world({ settings: { 'documents.quote_line_without_id': mode } });
    const id = w.fromQuote([free('Montage', 10000), free('Fahrt', 5000)]);
    const [a, b] = w.lines(id);
    const call = { documentId: id, patch: { lines: mode === 'allow' ? [free('Montage', 8000), bare(b)] : [bare(a), bare(b)] }, idempotencyKey: 'once' };
    const first = w.must('update_document', call);
    assert.equal((first.warnings ?? []).some((x) => x.code === 'quote_line_left'), mode === 'allow');
    const now = w.lines(id);
    w.must('update_document', { documentId: id, patch: { lines: [bare(now[0], { id: now[0].id, unitPriceMinor: 6000 }), bare(now[1], { id: now[1].id })] } });
    const rows = w.rows(id);
    assert.deepEqual(w.run('update_document', call), first);
    assert.deepEqual(w.rows(id), rows);
    w.must('issue_invoice', { invoiceId: id });
    assert.deepEqual(w.run('update_document', call), first);
  }
});

test('held: twins of a quote: one of two equal lines sent is asked for; both sent are both kept', () => {
  const w = world();
  const id = w.fromQuote([free('Montage', 10000), free('Montage', 10000)]);
  const [a, b] = w.lines(id);
  const before = w.rows(id);
  const asked = w.save(id, [bare(a)]);
  assert.deepEqual([asked.error, asked.stored.map((l) => l.id)], ['line_ids_needed', [a.id, b.id]]);
  assert.equal(w.save(id, [bare(b), bare(a)]).ok, true);
  assert.deepEqual(w.rows(id), before);
});

test('repaired: an unchanged line in a box, sent back without its id, is still that line', () => {
  const w = world({ units: true });
  const id = w.fromQuote([{ itemId: w.boxed('Schraube', 1200), quantityMilli: 1000, unitPriceMinor: 11000, taxCode: 'UST81', ...BOX }]);
  const before = w.rows(id);
  assert.equal(w.save(id, [bare(w.lines(id)[0], BOX)]).ok, true);
  assert.deepEqual(w.rows(id), before);
});
