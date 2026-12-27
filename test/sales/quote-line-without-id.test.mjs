// A10 US-A10.31 / US-A10.32: a draft made from a quote is sent its lines anew without saying which one is which. The price
// agreed is not forgotten in silence: refused by default, allowed by a setting and then told. All figures invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';

/** A quote accepted at 20.00, then a list price of 15.00; `mode`: the setting. */
function world(mode, units = true) {
  const b = book();
  const run = (verb, input = {}) => b.run(verb, { idempotencyKey: b.key('k'), ...input });
  const must = (verb, input) => {
    const r = run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  if (units) must('settings_set', { key: 'items.units', value: 'on' });
  if (mode !== undefined) must('settings_set', { key: 'documents.quote_line_without_id', value: mode });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact.id;
  const made = must('create_item', { name: 'Mehl', unit: 'kg', defaultUnitPriceMinor: 2000, defaultTaxCode: 'UST81' });
  const itemId = made.item?.id ?? made.itemId;
  const quoteId = must('quotes_create', {
    contactId,
    lines: [
      { itemId, quantityMilli: 1000, unitPriceMinor: 2000, taxCode: 'UST81' },
      { description: 'Lieferung', quantityMilli: 1000, unitPriceMinor: 900, taxCode: 'UST81' },
    ],
  }).document.id;
  must('quotes_send', { quoteId });
  must('quotes_accept', { quoteId });
  must('update_item', { itemId, patch: { defaultUnitPriceMinor: 1500 } });
  const lines = (documentId) => must('get_document', { documentId }).lines;
  const rows = () => JSON.stringify(b.store.db.prepare('SELECT * FROM document_line ORDER BY id').all()) + JSON.stringify(b.store.db.prepare('SELECT * FROM so_line ORDER BY id').all());
  const invoice = () => must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }).document.id;
  return { ...b, run, must, itemId, quoteId, lines, rows, invoice };
}
const plain = (l) => ({ itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode });

test('an invoice from a quote: a line that says neither its id nor its old figures is refused, and nothing is written', () => {
  const w = world();
  const id = w.invoice();
  const [mehl, fee] = w.lines(id);
  const before = w.rows();
  const patch = { lines: [{ itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }, { id: fee.id, ...plain(fee) }] };
  const no = w.run('update_document', { documentId: id, patch, idempotencyKey: 'k1' });
  assert.equal(no.error, 'line_ids_needed', JSON.stringify(no));
  assert.deepEqual([no.positions, no.stored.map((l) => [l.id, l.unitPriceMinor, l.bills]), no.setting, no.value], [[1], [[mehl.id, 2000, ['quote']]], 'documents.quote_line_without_id', 'refuse']);
  assert.match(no.reason, /send the id of every line that stays, and id null for a new line/);
  assert.equal(w.rows(), before);
  // The same key with the id: the refusal was not remembered.
  patch.lines[0].id = mehl.id;
  const yes = w.must('update_document', { documentId: id, patch, idempotencyKey: 'k1' });
  assert.deepEqual(yes.lines.map((l) => [l.id, l.unitPriceMinor, l.quantityMilli]), [[mehl.id, 2000, 2000], [fee.id, 900, 1000]]);
  assert.equal('warnings' in yes && yes.warnings.some((x) => x.code === 'quote_line_left'), false);
});

test('what the caller did say passes: id null is a new line, the same figures are the same line, a line left out is gone', () => {
  const w = world();
  const id = w.invoice();
  const [mehl, fee] = w.lines(id);
  assert.deepEqual(w.must('update_document', { documentId: id, patch: { lines: [plain(mehl), plain(fee)] } }).lines.map((l) => l.id), [mehl.id, fee.id]);
  assert.deepEqual(w.must('update_document', { documentId: id, patch: { lines: [plain(mehl)] } }).lines.map((l) => l.id), [mehl.id]);
  const fresh = w.must('update_document', { documentId: id, patch: { lines: [{ id: null, itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }] } });
  assert.deepEqual(fresh.lines.map((l) => [l.id === mehl.id, l.unitPriceMinor]), [[false, 1500]]);
  // Nothing agreed is left on this draft: it is rewritten as freely as any other.
  assert.equal(w.run('update_document', { documentId: id, patch: { lines: [{ itemId: w.itemId, quantityMilli: 3000, taxCode: 'UST81' }] } }).ok, true);
});

test('a new line beside the ones that say who they are is no reason to ask', () => {
  const w = world();
  const id = w.invoice();
  const [mehl, fee] = w.lines(id);
  const r = w.must('update_document', { documentId: id, patch: { lines: [{ id: mehl.id }, { id: fee.id, ...plain(fee) }, { description: 'Neu', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }].map((l, i) => (i === 0 ? { ...plain(mehl), ...l } : l)) } });
  assert.deepEqual(r.lines.map((l) => l.unitPriceMinor), [2000, 900, 100]);
});

test('allow: stored as a new line, and the answer names the price that is forgotten', () => {
  const w = world('allow');
  const id = w.invoice();
  const [, fee] = w.lines(id);
  const r = w.must('update_document', { documentId: id, patch: { lines: [{ itemId: w.itemId, quantityMilli: 2000, taxCode: 'UST81' }, plain(fee)] } });
  assert.deepEqual(r.lines.map((l) => l.unitPriceMinor), [1500, 900]);
  assert.deepEqual(r.warnings.filter((x) => x.code === 'quote_line_left').map((x) => [x.count, x.lines.map((l) => [l.position, l.unitPriceMinor])]), [[1, [[1, 2000]]]]);
  // Nothing left behind, nothing said.
  const again = w.must('update_document', { documentId: id, patch: { lines: [plain(r.lines[0]), plain(fee)] } });
  assert.equal((again.warnings ?? []).some((x) => x.code === 'quote_line_left'), false);
});

test('a quote itself, a duplicate and a plain invoice carry no agreed price to lose', () => {
  const w = world();
  const id = w.invoice();
  const copy = w.must('duplicate_document', { documentId: id }).document.id;
  const own = w.must('create_document', { type: 'invoice', contactId: w.must('get_document', { documentId: id }).document.contactId, lines: [{ itemId: w.itemId, quantityMilli: 1000, taxCode: 'UST81' }] }).document.id;
  for (const documentId of [copy, own]) assert.equal(w.run('update_document', { documentId, patch: { lines: [{ itemId: w.itemId, quantityMilli: 5000, taxCode: 'UST81' }] } }).ok, true, documentId);
});

test('another workspace neither reads nor writes the lines', () => {
  const w = world();
  const id = w.invoice();
  const other = book({ name: 'Zweite GmbH', store: w.store, ids: w.ids });
  const before = w.rows();
  assert.equal(other.run('update_document', { documentId: id, patch: { lines: [{ itemId: w.itemId, quantityMilli: 2000 }] } }).error, 'not_found');
  assert.equal(w.rows(), before);
});
