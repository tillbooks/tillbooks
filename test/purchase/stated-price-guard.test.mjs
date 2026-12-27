/**
 * Nothing but `po_send` learns a supplier price, and nothing but a word does (`docs/planning/design/stated-price-paper.md`, section 3):
 * who writes the two tables, who passes a word on, and that no read answers the key a caller states one with.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ACTIONS } from '../../dist/api/registry.js';
import { world } from './purchase-world.mjs';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const FILES = /** @type {string[]} */ (readdirSync(SRC, { recursive: true })).map(String).filter((f) => f.endsWith('.ts'));
const code = (/** @type {string} */ f) => readFileSync(SRC + f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
/** Every place of `src` that matches, as «file: n times». */
const places = (/** @type {RegExp} */ re) => FILES.flatMap((f) => {
  const n = [...code(f).matchAll(re)].length;
  return n === 0 ? [] : [`${f}: ${n}`];
}).sort();

test('the supplier\'s price list has one INSERT with three callers, and one UPDATE, which moves rows', () => {
  assert.deepEqual(places(/INSERT (OR \w+ )?INTO supplier_item_price\b/gi), ['core/purchase/supplierPrices.ts: 1']);
  assert.deepEqual(places(/(UPDATE|DELETE FROM|REPLACE INTO) supplier_item_price\b/gi), ['core/sales/contactMerge.ts: 1']);
  // The definition and the learned row in one file, the hand and the import in the other.
  assert.deepEqual(places(/\binsertSupplierPrice\(/g), ['core/purchase/supplierPriceIo.ts: 2', 'core/purchase/supplierPrices.ts: 2']);
  assert.deepEqual(places(/'learned'/g).filter((p) => p.startsWith('core/purchase/')), ['core/purchase/supplierPrices.ts: 2']);
  assert.match(code('core/purchase/supplierPrices.ts'), /function insertLearnedPrice\(ctx: WorkspaceContext, supplierContactId: string, word: PriceStatementRow,/, 'a learned row takes the word itself');
  assert.deepEqual(places(/\blearnSupplierPricesFromPo\(/g), ['core/purchase/purchaseOrders.ts: 1', 'core/purchase/supplierPrices.ts: 1'], 'called by the send alone');
});

test('the words have one writer, one eraser of a deleted draft and of the signatures of a deleted item, and the erasure of a person', () => {
  assert.deepEqual(places(/INSERT (OR \w+ )?INTO po_price_statement\b/gi), ['core/purchase/priceStatement.ts: 1']);
  assert.deepEqual(places(/DELETE FROM po_price_statement\b/gi), ['core/purchase/priceStatement.ts: 2']);
  assert.deepEqual(places(/UPDATE po_price_statement\b/gi), ['core/sales/contactMerge.ts: 1']);
  assert.deepEqual(places(/\bkeepPriceStatements\(/g), ['core/purchase/priceStatement.ts: 1', 'core/purchase/purchaseOrders.ts: 1']);
  assert.match(code('core/purchase/priceStatement.ts'), /item_id = \? AND said_by = 'till'"/, 'an item that is deleted takes TILL\'s signatures along, never a word');
  assert.deepEqual(places(/\bdeleteSignaturesOfItem\(/g), ['core/purchase/priceStatement.ts: 1', 'core/sales/item.ts: 1']);
  assert.deepEqual(places(/\bdeletePriceStatements\(/g), ['core/purchase/poExtra.ts: 1', 'core/purchase/priceStatement.ts: 1']);
});

test('only a caller and the order file state a price: no composite passes a word on', () => {
  const uses = places(/\bpriceStatement\b(?!\.js)/g).map((p) => p.split(':')[0]);
  assert.deepEqual(uses, [
    'api/order-advice-actions.ts', // accepted where the form sends its lines, and ignored
    'api/purchase-order-actions.ts', // the schema and the words of `po_upsert`
    'api/supplier-price-actions.ts', // the words of `po_import`
    'core/purchase/poIo.ts', // the order file: «Offerte», «Offerte vom»
    'core/purchase/priceStatement.ts', // the reader
    'core/purchase/purchaseOrders.ts', // the line of `po_upsert`
    'core/purchase/taughtPrices.ts', // the card reads a waiting call
  ]);
});

test('no read of purchasing answers the key a price is stated with', () => {
  const s = world('reads', { factor: 1, price: 500, settings: { 'purchasing.learn_supplier_price': 'on_send' } });
  const line = { unitPriceRappen: 490, priceStatement: { by: 'person' } };
  const sent = s.order({ qty: 4, ...line });
  s.receive(sent, 2);
  const poId = s.draft({ qty: 4, ...line });
  const blanketId = s.agreement({ qty: 100, unitPriceRappen: 400 });
  const requisitionId = s.ask(4).id;
  /** @type {Record<string, unknown>} */
  const known = { poId, po_id: poId, blanketId, requisitionId, supplierContactId: s.vendor, contactId: s.vendor, itemId: s.item, from_date: '2020-01-01', to_date: '2099-12-31', table: 'lines', lines: [{ itemId: s.item, qty: 4, ...line, taxCode: 'VST-M' }] };
  let answered = 0;
  for (const a of ACTIONS.filter((x) => x.kind === 'read' && /^(po_|supplier_|requisition|reorder|procurement_|rfq_|goods_receipt)/.test(x.name))) {
    const { properties = {}, required = [] } = /** @type {any} */ (a.inputSchema);
    const input = Object.fromEntries(Object.entries(known).filter(([k]) => k in properties && (k !== 'blanketId' || required.includes(k))));
    const r = s.run(a.name, input);
    if (r.ok === true) answered += 1;
    assert.doesNotMatch(JSON.stringify(r), /"priceStatement"/, a.name);
  }
  assert.ok(answered >= 15, `${answered} reads answered`);
  assert.equal(s.read('po_get', { poId }).lines[0].priceStatedBy.by, 'person');
});
