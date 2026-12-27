// @ts-nocheck
/**
 * D346, A11 US-A11.34: why a price was changed after it was filled in. What counts as the first price, what begins anew, what
 * is never asked about, the reason while editing and at the issue, and where it stands afterwards. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';

const WHY = 'documents.price_change_reason';
const said = (r) => (r.warnings ?? []).filter((x) => x.setting === WHY);
const L = (more = {}) => ({ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81', ...more });

function world(settings = {}) {
  const w = book();
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  for (const [key, value] of Object.entries(settings)) setting(key, value);
  const itemId = w.must('create_item', { name: 'Regal Eiche', defaultUnitPriceMinor: 30000, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'item' }).item.id;
  const draft = (lines = [L()], more = {}) => {
    const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines, ...more, idempotencyKey: w.key('d') });
    return { id: d.document.id, line: d.lines[0].id };
  };
  const edit = (documentId, ops, more = {}) => w.run('document_edit', { documentId, ops, ...more });
  const price = (d, unitPriceMinor, more = {}, fields = {}) => edit(d.id, [{ op: 'line_set', lineId: d.line, fields: { unitPriceMinor, ...fields } }], more);
  const issue = (d, more = {}) => w.run('issue_invoice', { invoiceId: d.id, ...more, idempotencyKey: w.key('is') });
  return { w, setting, itemId, draft, edit, price, issue };
}
const asked = (r) => (r.ok ? [] : (r.questions ?? []).flatMap((q) => (q.lines ?? []).map((l) => [l.position, l.firstPriceMinor, l.unitPriceMinor])));

test('off is today: a changed price leaves without a word and a reason is refused with the setting', () => {
  const o = world();
  const d = o.draft();
  const no = o.price(d, 20000, { priceReason: 'Stammkunde' });
  assert.deepEqual([no.error, no.setting, no.field], ['setting_off', WHY, 'priceReason']);
  assert.equal(o.w.must('get_document', { documentId: d.id }).lines[0].unitPriceMinor, 25000, 'nothing was written');
  assert.equal(o.price(d, 20000).ok, true);
  assert.deepEqual([o.issue(d).ok, said(o.issue(d))], [true, []]);
});

test('warn names position, first and present price; typed back to the first price there is nothing to name', () => {
  const o = world({ [WHY]: 'warn' });
  const d = o.draft();
  o.price(d, 20000);
  o.price(d, 18000);
  const r = o.issue(d);
  assert.deepEqual([r.ok, said(r)], [true, [{ code: 'price_change_unexplained', setting: WHY, lines: [{ lineId: d.line, position: 1, firstPriceMinor: 25000, unitPriceMinor: 18000 }], count: 1 }]]);
  const back = o.draft();
  o.price(back, 20000);
  o.price(back, 25000);
  assert.deepEqual(said(o.issue(back)), []);
  assert.deepEqual(said(o.issue(o.draft())), [], 'nobody touched it');
});

test('reason: given while editing it stands beside the change and the issue asks nothing more, for that price only', () => {
  const o = world({ [WHY]: 'reason' });
  const d = o.draft();
  assert.equal(o.price(d, 20000, { priceReason: ' Stammkunde ' }).ok, true);
  const change = () => o.w.must('document_history', { documentId: d.id }).revisions.flatMap((r) => r.changes).filter((c) => c.reason !== undefined);
  assert.deepEqual(change(), [{ what: 'line_changed', lineId: d.line, position: 1, field: 'unitPriceMinor', before: 25000, after: 20000, reason: 'Stammkunde' }]);
  assert.equal(o.edit(d.id, [{ op: 'line_set', lineId: d.line, fields: { description: 'Regal gross' } }]).ok, true);
  assert.equal(o.price(d, 15000).ok, true, 'the reason was for 200.00');
  const no = o.issue(d);
  assert.deepEqual([no.error, no.setting, no.overrideWith, asked(no)], ['price_change_unexplained', WHY, 'overrideReason', [[1, 25000, 15000]]]);
  o.price(d, 20000);
  assert.equal(o.issue(d).ok, true);
});

test('reason given at the issue is written into the history beside the prices', () => {
  const o = world({ [WHY]: 'reason' });
  const d = o.draft([L(), L({ unitPriceMinor: 9000 })]);
  o.price(d, 20000);
  const r = o.issue(d, { overrideReason: 'Ausstellungsstück' });
  assert.deepEqual([r.ok, said(r)[0].overrideReason], [true, 'Ausstellungsstück']);
  const [last] = o.w.must('document_history', { documentId: d.id }).revisions;
  assert.deepEqual([last.act, last.changes], ['issue', [{ what: 'line_changed', lineId: d.line, position: 1, field: 'unitPriceMinor', before: 25000, after: 20000, reason: 'Ausstellungsstück' }]]);
});

test('the first price is the one the article filled; another article, a first price and a new line begin anew', () => {
  const o = world({ [WHY]: 'reason' });
  const filled = o.draft([{ itemId: o.itemId, quantityMilli: 1000, fillFromItem: true }]);
  assert.equal(o.issue(o.draft([{ itemId: o.itemId, quantityMilli: 1000, fillFromItem: true, unitPriceMinor: 28000 }])).ok, true, 'a price stated with the article is the first one stored');
  o.price(filled, 26000);
  assert.deepEqual(asked(o.issue(filled)), [[1, 30000, 26000]]);
  assert.equal(o.edit(filled.id, [{ op: 'line_set', lineId: filled.line, fields: { price: 'calculated' } }]).ok, true);
  assert.equal(o.issue(filled).ok, true, 'a calculated price is the list');

  const other = o.w.must('create_item', { name: 'Regal Buche', defaultUnitPriceMinor: 22000, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'item2' }).item.id;
  const swap = o.draft([{ itemId: o.itemId, quantityMilli: 1000, fillFromItem: true }]);
  o.price(swap, 26000);
  o.edit(swap.id, [{ op: 'line_set', lineId: swap.line, fields: { itemId: other, fillFromItem: true } }]);
  o.price(swap, 21000);
  assert.deepEqual(asked(o.issue(swap)), [[1, 22000, 21000]], 'from the second article on');
  o.w.must('update_item', { itemId: other, patch: { defaultUnitPriceMinor: 23000 }, idempotencyKey: 'dearer' });
  o.edit(swap.id, [{ op: 'line_set', lineId: swap.line, fields: { price: 'calculated' } }]);
  assert.equal(o.w.must('get_document', { documentId: swap.id }).lines[0].unitPriceMinor, 23000);
  assert.equal(o.issue(swap).ok, true, 'the list became dearer, nobody typed that');

  const abroad = o.draft();
  o.price(abroad, 20000);
  const moved = o.edit(abroad.id, [{ op: 'set', fields: { currency: 'EUR' } }, { op: 'line_set', lineId: abroad.line, fields: { unitPriceMinor: 28000 } }]);
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.deepEqual([asked(o.issue(abroad)), o.issue(abroad).error], [[], 'needs_fx_rate'], 'another currency is another price');

  const open = o.draft([{ description: 'Montage', quantityMilli: 1000, priceOpen: true, taxCode: 'UST81' }]);
  o.price(open, 12000);
  assert.equal(o.issue(open).ok, true, 'a first price is no change');
  const added = o.draft();
  o.edit(added.id, [{ op: 'line_add', line: L({ unitPriceMinor: 5000 }) }]);
  assert.equal(o.issue(added).ok, true);
});

test('every writer leaves the trace: update_document, an undo, and a line taken out and brought back', () => {
  const o = world({ [WHY]: 'reason' });
  const d = o.draft();
  o.w.must('update_document', { documentId: d.id, patch: { lines: [{ id: d.line, ...L({ unitPriceMinor: 24000 }) }] }, idempotencyKey: 'u' });
  assert.deepEqual(asked(o.issue(d)), [[1, 25000, 24000]]);
  const gone = o.w.must('document_edit', { documentId: d.id, ops: [{ op: 'line_remove', lineId: d.line }] });
  o.w.must('document_undo', { documentId: d.id, revisionId: gone.revisionId, idempotencyKey: 'un' });
  assert.deepEqual(asked(o.issue(d)), [[1, 25000, 24000]], 'taking the line out and back forgets nothing');
});

test('one question for one difference: a line from an order or a quote is asked about by its own rule only', () => {
  const o = world({ [WHY]: 'reason' });
  const order = o.w.must('sales_order_create', { contactId: o.w.contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' }], idempotencyKey: 'so' }).salesOrder.id;
  o.w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'soi' });
  const own = { id: invoiceId, line: o.w.must('get_document', { documentId: invoiceId }).lines[0].id };
  o.price(own, 80000);
  const refused = o.issue(own);
  assert.deepEqual([refused.error, 'alsoAsked' in refused], ['order_line_differs', false]);
  assert.deepEqual([o.issue(own, { overrideReason: 'Delle' }).ok], [true]);

  const quote = o.draft([L()], { type: 'quote' }).id;
  for (const to of ['issued', 'sent', 'accepted']) o.w.must('transition_document', { documentId: quote, to, idempotencyKey: to });
  const made = o.w.must('convert_document', { documentId: quote, toType: 'invoice', idempotencyKey: 'conv' });
  const conv = { id: made.document.id, line: made.lines[0].id };
  o.price(conv, 20000);
  const r = o.issue(conv);
  assert.deepEqual([r.ok, r.warnings.map((x) => x.code).filter((c) => c.startsWith('agreed') || c.startsWith('price'))], [true, ['agreed_price_differs']]);
});

test('a reason that explains nothing is refused, on a preview too, which stores nothing', () => {
  const o = world({ [WHY]: 'warn' });
  const d = o.draft();
  for (const more of [{}, { preview: true }]) {
    assert.deepEqual([o.edit(d.id, [{ op: 'set', fields: { title: 'X' } }], { priceReason: 'Rabatt', ...more })].map((r) => [r.error, r.field]), [['invalid_input', 'priceReason']]);
  }
  for (const priceReason of ['', '  ', 7, 'x'.repeat(501)]) assert.equal(o.price(d, 100, { priceReason }).field, 'priceReason');
  const shown = o.price(d, 20000, { priceReason: 'Rabatt', preview: true });
  assert.deepEqual(shown.changes.filter((c) => c.field === 'unitPriceMinor').map((c) => c.reason), ['Rabatt']);
  const now = o.w.must('get_document', { documentId: d.id });
  assert.deepEqual([now.document.title ?? null, now.lines[0].unitPriceMinor], [null, 25000]);
});
