// @ts-nocheck
/**
 * D00 S1 follow-up (23.11.2026): the draft check on U1's real `item.status` column and the S1 code critic's
 * advisories 1, 2 and 4 (advisory 3 is the signed comparison in `credit-note-mirror-corpus.test.mjs`).
 *
 * How each assertion bites:
 *  - `item_draft`: the item is set to draft through `update_item` (U1's verb and column, no simulated
 *    column), and the same item is filled again once it is active;
 *  - `archived_tax_code`: an inactive code is refused under the flag, explicit and filled, on every
 *    line-writing verb, and the refusal writes zero rows; without the flag nothing changes (legacy);
 *  - tenant scoping: the second book has a same-named code of ANOTHER kind and a later `valid_from`, so a
 *    lookup that dropped `workspace_id` would read book B's kind (the ORDER BY picks it);
 *  - `filledFromItemAt`: a string that is not an ISO timestamp is refused in every mode, a real one is kept.
 *
 * Synthetic data only (Atelier Feldmann GmbH).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createDocument, updateDocument, createQuote, createSalesOrder, updateItem } from '../../dist/core/sales/index.js';
import { deactivateTaxCode } from '../../dist/core/vat/index.js';
import { isIsoTimestamp } from '../../dist/core/sales/lineFill.js';
import { book, addTaxCode, documentRows, lineRows, AT } from './line-fill-support.mjs';

const invoice = (b, lines, extra = {}) => createDocument(b.ctx, { type: 'invoice', contactId: b.listed, lines, ...extra });
const okDoc = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};
const soRows = (b) => b.store.db.prepare('SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?').get(b.ctx.workspaceId).n;

test('item_draft bites on U1\'s real item.status column: draft is refused under the flag, active fills, legacy is untouched', () => {
  const b = book();
  const cols = b.store.db.prepare('PRAGMA table_info(item)').all().map((c) => c.name);
  assert.ok(cols.includes('status'), 'U1 built item.status');
  okDoc(updateItem(b.ctx, { itemId: b.coded, patch: { status: 'draft' } }));
  const before = [documentRows(b.ctx), lineRows(b.ctx), soRows(b)];
  const doc = invoice(b, [{ itemId: b.coded, fillFromItem: true }]);
  assert.deepEqual([doc.error, doc.position, doc.itemId], ['item_draft', 1, b.coded], JSON.stringify(doc));
  const quote = createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }] });
  assert.equal(quote.error, 'item_draft', JSON.stringify(quote));
  const so = createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }] });
  assert.equal(so.error, 'item_draft', JSON.stringify(so));
  assert.deepEqual([documentRows(b.ctx), lineRows(b.ctx), soRows(b)], before, 'a refusal writes no row');
  // Without the flag a draft item still behaves as before S1 (R8-B1).
  okDoc(invoice(b, [{ itemId: b.coded, unitPriceMinor: 100 }]));
  okDoc(updateItem(b.ctx, { itemId: b.coded, patch: { status: 'active' } }));
  assert.equal(okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true }])).lines[0].unitPriceMinor, 9000);
});

test('advisory 1: an archived tax code is refused at the fill (archived_tax_code), explicit and filled, on every verb', () => {
  const b = book();
  okDoc(deactivateTaxCode(b.ctx, { code: 'UST81' }));
  const before = [documentRows(b.ctx), lineRows(b.ctx), soRows(b)];
  const filled = invoice(b, [{ itemId: b.coded, fillFromItem: true }]);
  assert.deepEqual([filled.error, filled.taxCode, filled.position], ['archived_tax_code', 'UST81', 1], JSON.stringify(filled));
  const explicit = invoice(b, [{ itemId: b.uncoded, fillFromItem: true, taxCode: 'UST81' }]);
  assert.equal(explicit.error, 'archived_tax_code', JSON.stringify(explicit));
  const draft = okDoc(invoice(b, []));
  const updated = updateDocument(b.ctx, { documentId: draft.document.id, patch: { lines: [{ itemId: b.coded, fillFromItem: true }] } });
  assert.equal(updated.error, 'archived_tax_code', JSON.stringify(updated));
  const quote = createQuote(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }] });
  assert.equal(quote.error, 'archived_tax_code', JSON.stringify(quote));
  const so = createSalesOrder(b.ctx, { contactId: b.listed, lines: [{ itemId: b.coded, fillFromItem: true }] });
  assert.equal(so.error, 'archived_tax_code', JSON.stringify(so));
  assert.deepEqual([documentRows(b.ctx), lineRows(b.ctx), soRows(b)], [before[0] + 1, before[1], before[2]], 'only the empty draft was written');
  // A live code of the same item passes; legacy mode is unchanged (it never checked codes).
  assert.equal(okDoc(invoice(b, [{ itemId: b.coded, fillFromItem: true, taxCode: 'UST26' }])).lines[0].taxCode, 'UST26');
  assert.equal(okDoc(invoice(b, [{ itemId: b.coded, unitPriceMinor: 100, taxCode: 'UST81' }])).lines[0].taxCode, 'UST81');
});

test('advisory 2: the code lookup is tenant-scoped; book B\'s same-named code of another kind is never read', () => {
  const a = book({ tag: 'a' });
  const other = book({ store: a.store, ids: a.ids, tag: 'b', name: 'Fremde Buchhaltung AG' });
  // Book A: SPEZ is a sale code with no valid_from. Book B: SPEZ is an INPUT code with a later valid_from, so the
  // query's ORDER BY valid_from DESC would pick B's row first if it ever lost its workspace filter.
  addTaxCode(a.ctx, 'SPEZ', 'output', 810);
  addTaxCode(other.ctx, 'SPEZ', 'input', 810);
  a.store.db.prepare("UPDATE tax_code SET valid_from = '2026-01-01' WHERE workspace_id = ? AND code = 'SPEZ'").run(other.ctx.workspaceId);
  // B's code is also archived: a lookup reading B's row would refuse A's call either way.
  a.store.db.prepare("UPDATE tax_code SET active = 0 WHERE workspace_id = ? AND code = 'SPEZ'").run(other.ctx.workspaceId);
  const inA = okDoc(invoice(a, [{ itemId: a.coded, fillFromItem: true, taxCode: 'SPEZ' }]));
  assert.equal(inA.lines[0].taxCode, 'SPEZ', 'book A reads its own output code');
  const inB = invoice(other, [{ itemId: other.coded, fillFromItem: true, taxCode: 'SPEZ' }]);
  assert.deepEqual([inB.error, inB.kind], ['tax_code_wrong_direction', 'input'], 'book B reads its own input code');
  // A code that exists only in book B is unknown in book A.
  addTaxCode(other.ctx, 'NURB', 'output', 810);
  const unknown = invoice(a, [{ itemId: a.coded, fillFromItem: true, taxCode: 'NURB' }]);
  assert.deepEqual([unknown.error, unknown.field], ['invalid_reference', 'taxCode'], JSON.stringify(unknown));
});

test('advisory 4: filledFromItemAt must be an ISO timestamp, in every mode', () => {
  const b = book();
  for (const bad of ['gestern', '2026-07-16', '2026-13-01T00:00:00Z', '2026-02-30T09:00:00.000Z', '2026-07-16T25:00:00Z', '2026-07-16 09:00:00', '']) {
    const flagged = invoice(b, [{ itemId: b.coded, fillFromItem: true, filledFromItemAt: bad }]);
    assert.deepEqual([flagged.error, flagged.field], ['invalid_input', 'filledFromItemAt'], `${bad}: ${JSON.stringify(flagged)}`);
    const legacy = invoice(b, [{ description: 'frei', unitPriceMinor: 100, filledFromItemAt: bad }]);
    assert.deepEqual([legacy.error, legacy.field], ['invalid_input', 'filledFromItemAt'], `legacy ${bad}`);
  }
  const before = [documentRows(b.ctx), lineRows(b.ctx)];
  assert.ok(before[0] === 0, 'no refusal wrote a row');
  for (const good of [AT, '2026-07-16T09:00:00Z', '2026-07-16T11:00:00+02:00']) {
    assert.equal(isIsoTimestamp(good), true, good);
    const kept = okDoc(invoice(b, [{ description: 'frei', unitPriceMinor: 100, filledFromItemAt: good }]));
    assert.equal(kept.lines[0].filledFromItemAt, good, 'a carried stamp is kept as given');
  }
});
