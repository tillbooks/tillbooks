// @ts-nocheck
/**
 * D04.4b piece A (spec D04 §4.11 rule 1): ONE DOOR. The sources are walked for every name that asks a price past
 * `chargedPrice.ts`; whoever is not on the list by name fails, and so does a list entry nobody uses any more.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NAMES = ['resolvePriceDetailed', 'resolvePrice', 'itemPriceOn', 'priceListPriceAt', 'ownPricePerStockUnit'];

/** Which file may name which of them, and why. */
const ALLOWED = {
  'src/core/sales/priceLists.ts': ['resolvePriceDetailed', 'resolvePrice', 'priceListPriceAt'], // the base itself
  'src/core/sales/itemUnits.ts': ['ownPricePerStockUnit'], // its home
  'src/core/sales/chargedPrice.ts': ['resolvePriceDetailed'], // the door
  'src/core/sales/index.ts': ['resolvePrice', 'priceListPriceAt', 'itemPriceOn'], // the export
  'src/core/sales/lineFill.ts': ['resolvePrice', 'itemPriceOn'], // `itemPriceOn`, for the shop
  'src/core/shop/model.ts': ['itemPriceOn', 'priceListPriceAt'], // prices with VAT included
  'src/core/cash/pos/pricing.ts': ['resolvePrice', 'ownPricePerStockUnit'], // prices with VAT included
};

const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
const namesIn = (text) => NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(code(text)));

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('nobody asks a price past the door but the ones named here', () => {
  const found = {};
  for (const file of sources(join(ROOT, 'src'))) {
    const names = namesIn(readFileSync(file, 'utf8'));
    if (names.length > 0) found[relative(ROOT, file)] = names;
  }
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, [...v].sort()]));
  assert.deepEqual(sorted(found), sorted(ALLOWED));
});

test('the filler reads the resolver for the shop alone', () => {
  const body = code(readFileSync(join(ROOT, 'src/core/sales/lineFill.ts'), 'utf8'));
  assert.equal(body.match(/\bresolvePrice\s*\(/g).length, 1);
  assert.match(body, /export function itemPriceOn\([^)]*\): Result \{\s*return resolvePrice\(/);
});

test('the walk bites on each of the five names, and not on a comment', () => {
  for (const n of NAMES) {
    assert.deepEqual(namesIn(`import { ${n} } from '../sales/priceLists.js';`), [n]);
    assert.deepEqual(namesIn(`const p = sales.${n}(ctx, {});`), [n]);
    assert.deepEqual(namesIn(`// ${n}(\n/* ${n} */ chargedPrice(ctx, {})`), []);
  }
});
