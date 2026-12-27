// @ts-nocheck
/**
 * Critic probes of the LANDING part of the set basis repair (`version: 2`, the check script), 22.12.2026. Non-author.
 * Synthetic data only. Skipped on a build whose check does not have it. A line named FINDING asserts what the head does
 * today.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createDocument, issueInvoice, createItem, updateItem, setItemComponents, updateDocument } from '../../dist/core/sales/index.js';
import { itemUnitSet } from '../../dist/core/sales/itemUnits.js';
import * as check from '../../scripts/check-set-vat-basis.mjs';
import { book, setSetting } from './line-fill-support.mjs';

const skip = check.readBook === undefined && 'this build does not hold the landing part';
const okR = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
let seq = 0;
const key = (k) => `csvl-${k}-${(seq += 1)}`;
const rng = (seed) => { let s = seed; return (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };

/** One old invoice whose true verdict is known, then one kind of later edit; how the check answers. */
function history(b, r, edit) {
  const mk = (name, price, code) => okR(createItem(b.ctx, { name, defaultUnitPriceMinor: price, defaultTaxCode: code, kind: 'product', unit: 'piece', idempotencyKey: key('i') })).item.id;
  setSetting(b.ctx, 'items.units', 'on');
  const boxed = r(3) > 0;
  const num = 2 + r(23);
  const price = boxed ? num * (50 + r(900)) : 50 + r(9000);
  const other = 100 + r(9000);
  const part = mk('Honig', price, 'UST26');
  const wine = mk('Wein', other, 'UST81');
  const factor = (n, reason) => itemUnitSet(b.ctx, { itemId: part, unit: 'box', num: n, den: 1, ...(reason ? { reason } : {}), idempotencyKey: key('u') });
  if (boxed) { okR(factor(num)); okR(updateItem(b.ctx, { itemId: part, patch: { unitPrice: 'box' } })); }
  // What the old build judged (the number as it stands), and the truth (the price per piece, compared without division).
  const lead = (a, w) => (10 * a >= 7 * (a + w) ? 'output:260' : 10 * w >= 7 * (a + w) ? 'output:810' : null);
  const old = lead(price, other);
  if (old === null) return undefined; // the old build refused it
  const truth = boxed ? lead(price, other * num) : old;
  const code = old === 'output:260' ? 'UST26' : 'UST81';
  const set = mk('Set', 3950, code);
  setSetting(b.ctx, 'items.units', 'off');
  okR(setItemComponents(b.ctx, { itemId: set, components: [{ itemId: part, quantityMilli: 1000 }, { itemId: wine, quantityMilli: 1000 }], idempotencyKey: key('s') }));
  const id = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: set, fillFromItem: true }] })).document.id;
  okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('v') }));
  b.store.db.prepare("UPDATE document_line SET set_basis = json_set(set_basis, '$.version', 1) WHERE document_id = ?").run(id);
  setSetting(b.ctx, 'items.units', 'on');
  const per = (patch) => okR(updateItem(b.ctx, { itemId: part, patch }));
  const edits = {
    none: () => {},
    'units off': () => setSetting(b.ctx, 'items.units', 'off'),
    'corrected to the piece': () => per({ unitPrice: null, defaultUnitPriceMinor: boxed ? price / num : price }),
    'another price': () => per({ defaultUnitPriceMinor: price + num }),
    'the other part costs more': () => okR(updateItem(b.ctx, { itemId: wine, patch: { defaultUnitPriceMinor: other + 1 } })),
    'factor changed': () => (boxed ? okR(factor(num + 1, 'neue Packung')) : undefined),
    'unit dropped, number kept': () => (boxed ? per({ unitPrice: null }) : undefined),
    'unit added, number kept': () => { if (!boxed) { okR(factor(num)); per({ unitPrice: 'box' }); } },
    'unit removed and made anew': () => { if (boxed) { per({ unitPrice: null }); okR(itemUnitSet(b.ctx, { itemId: part, unit: 'box', remove: true, idempotencyKey: key('r') })); okR(factor(num === 2 ? 24 : 1)); per({ unitPrice: 'box' }); } },
  };
  edits[edit]();
  const res = check.setVatDifferences(b.store.db);
  const said = res.found.some((f) => f.documentId === id) ? 'named' : res.unclear.some((u) => u.documentId === id) ? 'not clear' : 'silent';
  return `${truth === old ? 'right' : 'wrong'} invoice: ${said}`;
}
const KINDS = ['none', 'units off', 'corrected to the piece', 'another price', 'the other part costs more', 'factor changed', 'unit dropped, number kept', 'unit added, number kept', 'unit removed and made anew'];

test('540 old invoices of known truth, nine kinds of later edit: what the check names, misses and accuses', { skip }, () => {
  const r = rng(22122026);
  const seen = {};
  for (const kind of KINDS) for (let n = 0; n < 60; n += 1) {
    const b = book();
    const x = history(b, r, kind);
    b.store.close(); // 540 books held at once took 6 GB
    if (x !== undefined) { seen[kind] ??= {}; seen[kind][x] = (seen[kind][x] ?? 0) + 1; }
  }
  for (const [k, v] of Object.entries(seen)) console.log('LANDING', k.padEnd(28), JSON.stringify(v));
  for (const kind of KINDS.slice(0, 6)) {
    assert.equal(seen[kind]['wrong invoice: silent'], undefined, `${kind}: a wrong invoice is never passed over`);
    assert.equal(seen[kind]['right invoice: named'], undefined, `${kind}: a right invoice is never named as wrong`);
  }
  assert.ok(seen['unit dropped, number kept']['wrong invoice: silent'] > 0, 'FINDING (known gap of the author): silent');
  assert.ok(seen['unit removed and made anew']['wrong invoice: silent'] > 0, 'FINDING: a unit made anew has no reason on record');
});

test('the way the release note names: the code of the set and of its line on the draft changed, then it is issued', { skip }, () => {
  const b = book();
  setSetting(b.ctx, 'items.units', 'on');
  const mk = (name, price, code) => okR(createItem(b.ctx, { name, defaultUnitPriceMinor: price, defaultTaxCode: code, kind: 'product', unit: 'piece', idempotencyKey: key('i') })).item.id;
  const [honey, wine, set] = [mk('Honig', 11400, 'UST26'), mk('Wein', 3000, 'UST81'), mk('Geschenkset', 3950, 'UST26')];
  okR(itemUnitSet(b.ctx, { itemId: honey, unit: 'box', num: 12, den: 1, idempotencyKey: key('u') }));
  okR(updateItem(b.ctx, { itemId: honey, patch: { unitPrice: 'box' } }));
  setSetting(b.ctx, 'items.units', 'off');
  okR(setItemComponents(b.ctx, { itemId: set, components: [honey, wine].map((itemId) => ({ itemId, quantityMilli: 1000 })), idempotencyKey: key('s') }));
  const id = okR(createDocument(b.ctx, { type: 'invoice', contactId: b.plain, lines: [{ itemId: set, fillFromItem: true }] })).document.id;
  setSetting(b.ctx, 'items.units', 'on');
  assert.equal(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('v') }).error, 'set_vat_not_predominant');
  okR(updateItem(b.ctx, { itemId: set, patch: { defaultTaxCode: 'UST81' } }));
  okR(updateDocument(b.ctx, { documentId: id, patch: { lines: [{ itemId: set, description: 'Geschenkset', quantityMilli: 1000, unitPriceMinor: 3950, taxCode: 'UST81' }] } }));
  okR(issueInvoice(b.ctx, { invoiceId: id, idempotencyKey: key('v') }));
  assert.equal(b.store.db.prepare('SELECT tax_minor AS t FROM document WHERE id = ?').get(id).t, 320);
  const basis = JSON.parse(b.store.db.prepare('SELECT set_basis AS s FROM document_line WHERE document_id = ?').get(id).s);
  assert.deepEqual([basis.version, basis.components[0].priceUnit], [2, 'box']);
});
