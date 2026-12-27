// @ts-check
/**
 * D00 S1 (US-D00.7): ONE FILLER. `fillLineFromItem` (`src/core/sales/lineFill.ts`) is the only engine module
 * that prices a line from an item, so a fourth filler cannot appear beside the three it replaced (C02's
 * `resolveLines`, D03's order filler, A10's line writer). The guard reads the source: any module under `src/`
 * that calls `resolvePrice(` other than the resolver itself, the filler and the `price_resolve` verb fails, and
 * so does any Studio module that calls the `price_resolve` verb other than the price-list preview (a line is
 * filled by the engine through `fillFromItem: true`, never priced in the browser).
 *
 * HOW IT BITES: the mechanism test feeds the scanner a synthetic module with a second caller.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The engine modules allowed to call `resolvePrice(`: the resolver, the filler and the till. */
// The till (`pos.price_source` = resolver) prices no document line and knows no price rule. Everybody else asks the
// door `chargedPrice`; who may, `charged-price-walk.test.mjs` holds.
const ENGINE_ALLOWED = new Set(['src/core/sales/priceLists.ts', 'src/core/sales/lineFill.ts', 'src/core/cash/pos/pricing.ts']);
/** The Studio modules allowed to call the `price_resolve` verb: the price-list preview (not a line path). */
const STUDIO_ALLOWED = new Set(['app/src/surfaces/Items/PriceLists.tsx']);

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** Strip line and block comments, so a sentence ABOUT the resolver is not a call. @param {string} text */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** @param {{ path: string, text: string }[]} files */
export function secondFillers(files) {
  /** @type {string[]} */
  const hits = [];
  for (const { path, text } of files) {
    const body = code(text);
    if (path.startsWith('src/') && /\bresolvePrice\s*\(/.test(body) && !ENGINE_ALLOWED.has(path)) hits.push(path);
    if (path.startsWith('app/src/') && /['"`]price_resolve['"`]/.test(body) && !STUDIO_ALLOWED.has(path)) hits.push(path);
  }
  return hits;
}

const sources = () =>
  [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'app/src'))].map((full) => ({ path: relative(ROOT, full).split('\\').join('/'), text: readFileSync(full, 'utf8') }));

test('no module but the one filler prices a line from an item (resolvePrice / price_resolve)', () => {
  assert.deepEqual(secondFillers(sources()), []);
});

test('the three former fillers now go through fillLineFromItem', () => {
  for (const path of ['src/core/sales/document.ts', 'src/core/sales/quotes.ts', 'src/core/sales/salesOrders.ts']) {
    const text = readFileSync(join(ROOT, path), 'utf8');
    assert.match(text, /from '\.\/lineFill\.js'/, `${path} imports the filler`);
    assert.doesNotMatch(code(text), /\bresolvePrice\b/, `${path} no longer reaches the resolver itself`);
  }
});

test('mechanism: a second engine caller and a Studio line pricer are both caught, a comment is not', () => {
  const hits = secondFillers([
    { path: 'src/core/billing/timeBilling.ts', text: "const p = resolvePrice(ctx, { itemId, contactId, at });" },
    { path: 'app/src/surfaces/Documents/DocumentEditor.tsx', text: "await client.call('price_resolve', { itemId });" },
    { path: 'src/core/sales/creditNote.ts', text: '// resolvePrice( is not called here' },
    { path: 'src/core/sales/lineFill.ts', text: 'resolvePrice(ctx, {})' },
  ]);
  assert.deepEqual(hits, ['src/core/billing/timeBilling.ts', 'app/src/surfaces/Documents/DocumentEditor.tsx']);
});
