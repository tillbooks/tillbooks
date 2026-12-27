// @ts-nocheck
/**
 * D04 §4.10: ONE PLACE MULTIPLIES THE QUANTITY OF A SALES LINE BY ITS PRICE (`src/core/sales/lineAmount.ts`). This reads the
 * engine and the Studio and names every other file that divides or multiplies thousandths by a price: a new one either asks
 * `lineGross`, or stands below with the word why its arithmetic is another one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lineGross } from '../../dist/core/sales/lineAmount.js';
import { valueOf, whole } from '../../dist/core/sales/unitMath.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The arithmetic of others, by file: how many places the walk finds there, and why they are another one. One more fails. */
const OTHERS = {
  'src/core/sales/lineAmount.ts': [3, 'the one place'],
  'src/core/sales/unitMath.ts': [2, 'a price in another unit, and `valueOf`, the value of an exact quantity (a part of a pallet) in whole-number fractions: yearEndAccrual.ts, forecast.ts and orderInvoiceLink.ts ask it'],
  'src/core/sales/chargeDays.ts': [2, 'a charge cut into its days: the floor and the remainder of each part, so that together they are the line to the Rappen'],
  'src/core/sales/itemComponents.ts': [1, 'the price of a set from its parts: a unit price, no line'],
  'src/core/sales/lineStamp.ts': [1, 'what a line cost: its factor and the rate stand between, rounded once'],
  'src/core/hr/claims.ts': [2, 'an expense claim'],
  'src/core/costing/components.ts': [1, 'what a purchase cost'],
  'src/core/costing/goods.ts': [1, 'what goods taken for a project cost'],
  'src/core/costing/orderBills.ts': [2, 'purchase: a line of a purchase order'],
  'src/core/sales/containerDeposits.ts': [3, 'a deposit already charged: whole containers at whole Rappen, refused otherwise at the issue'],
  'src/core/sales/containers.ts': [6, 'a deposit already charged: whole containers at whole Rappen'],
  'app/src/surfaces/Containers/History.tsx': [2, 'the same deposits summed for the list, whole containers at whole Rappen'],
  'src/core/sales/creditNote.ts': [1, 'a deposit already charged: whole containers at whole Rappen'],
  'app/src/surfaces/Items/page/figures/useFigures.ts': [1, 'the value of stock at cost'],
  'src/core/procurement/rfq.ts': [1, 'purchase'],
  'src/core/procurement/supplier-performance.ts': [1, 'purchase'],
  'src/core/procurement/analytics.ts': [1, 'purchase'],
  'src/core/procurement/requisitionOrdered.ts': [1, 'purchase: the part of a request\'s estimate that an order took'],
  'src/core/procurement/requisitionPrice.ts': [1, 'purchase: how many main units a price is for, no amount'],
  'app/src/surfaces/GoodsReceipt/GoodsReceipt.tsx': [1, 'what a purchase cost: whether the value typed is the plain product'],
  'src/core/purchase/poLineMath.ts': [4, 'the one place of the purchase order lines'],
  'src/core/purchase/poD236Migrate.ts': [2, 'purchase: a migration of its order lines'],
  'src/core/purchase/vendorBillLines.ts': [1, 'a line of a supplier\'s bill'],
  'src/core/inventory/valuation.ts': [3, 'the value of stock at cost'],
  'src/core/inventory/adjust.ts': [1, 'the value of stock at cost'],
  'src/core/inventory/agent.ts': [1, 'the value of stock at cost'],
  'app/src/surfaces/InventoryValuation/InventoryValuation.tsx': [1, 'the value of stock at cost'],
  'app/src/surfaces/Items/page/figures/useFigures.ts': [1, 'the value of stock at cost'],
  'src/core/procurement/landed_cost.ts': [2, 'what a purchase cost'],
  'src/core/procurement/receipt.ts': [1, 'what a purchase cost'],
  'src/core/procurement/schema.ts': [1, 'a note on a purchase column'],
  'src/core/store/schema.ts': [1, 'the note on `document_line.line_total_minor`'],
  'src/core/cash/pos/pricing.ts': [1, 'the till: its prices may include VAT'],
  'app/src/surfaces/Purchasing/OrderPanel.tsx': [1, 'purchase'],
  'app/src/surfaces/Purchasing/Purchasing.tsx': [1, 'purchase'],
};

function* sources(dir) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const at = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') yield* sources(at);
    } else if (/\.tsx?$/.test(e.name) && !/\.(test|d)\.tsx?$/.test(e.name)) yield at;
  }
}
/** Code only: comments and the text of strings go, what stands in `${...}` stays, and so does a string holding SQL. */
const codeOnly = (text) => text
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
  .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, (s) => (/\b(SELECT|UPDATE)\b/.test(s) ? s : "''"));

const WORD = '[A-Za-z_$][\\w$]*';
/** A name or a member of it, `as number` or `/ 1000` behind it or not. */
const NAME = `(?:${WORD}(?:\\?\\.|\\.))*(${WORD})!?(?:\\s+as\\s+number\\b)?(?:\\s*\\/\\s*1000\\b)?`;
/** One side of a product: that, in brackets or not; a fallback (`?? 1000`) only inside brackets. */
const SIDE = `(?:BigInt\\()?(?:\\(+${NAME}(?:\\s*\\?\\?\\s*[\\w.$]+\\))?\\)*|${NAME}\\)*)`;
const PRODUCT = new RegExp(`${SIDE}\\s*\\*\\s*${SIDE}`, 'g');
const QUANTITY = /^(q|qty|quantity|milli)$|qty|quantity|milli/i;
/** `MILLI` and `DAY_MS` are numbers, not a line's quantity. */
const named = (word, what) => what.test(word) && !/^[A-Z_]+$/.test(word);
const PRICE = /price|minor|rappen|^rate$|^unit$/i;
// Not seen, it would need a parser: factors under other names (`a * b`, `n * price`, `t *= price`), and a product built in two steps under them.
/** `scaled / 1000` rounded: the old way to write it, under any names. */
const SCALED = /Math\.round\(\s*-?\s*(?:scaled|\([^()]*(?:\([^()]*\)[^()]*)*\*[^()]*(?:\([^()]*\)[^()]*)*\))\s*\/\s*1000\s*\)/g;

export function multiplies(text) {
  const code = codeOnly(text);
  const found = [];
  for (const m of code.matchAll(PRODUCT)) {
    const [a, b] = [m[1] ?? m[2], m[3] ?? m[4]];
    if ((named(a, QUANTITY) && named(b, PRICE)) || (named(a, PRICE) && named(b, QUANTITY))) found.push(m[0].trim());
  }
  for (const m of code.matchAll(SCALED)) found.push(m[0].trim());
  return found;
}

test('no other file of the engine or the Studio works out what a sales line comes to', () => {
  const found = {};
  for (const root of ['src', 'app/src']) {
    for (const file of sources(root)) {
      const hits = multiplies(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      if (hits.length > 0) found[file] = hits;
    }
  }
  const off = [...new Set([...Object.keys(found), ...Object.keys(OTHERS)])]
    .filter((f) => (found[f]?.length ?? 0) !== (OTHERS[f]?.[0] ?? 0))
    .map((f) => `${f}: ${OTHERS[f]?.[0] ?? 0} named, ${found[f]?.length ?? 0} found: ${found[f]?.join(' · ') ?? ''}`);
  assert.deepEqual(off, [], 'ask lineGross (src/core/sales/lineAmount.ts), or give the file above its count and reason');
});

test('one function of that name, and the Studio has the engine\'s', () => {
  const own = [];
  for (const root of ['src', 'app/src']) {
    for (const file of sources(root)) {
      const code = codeOnly(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      if (/\bfunction (lineGross|lineNet|lineTotal)\b/.test(code)) own.push(file);
    }
  }
  assert.deepEqual(own, ['src/core/sales/lineAmount.ts']);
});

test('the walk sees each way it was written before', () => {
  for (const was of [
    'Math.round((l.qty * l.unit_price_rappen) / 1000)', 'const scaled = line.quantity_milli * line.unit_price_minor;', 'Math.round((q * price) / 1000)',
    'Math.round(((l.quantityMilli ?? 1000) * l.unitPriceMinor) / 1000)', 'Math.round((qtyMilli * rate) / 1000)', 'Math.round((price * milli) / 1000)',
    'Math.round((c.qty * (c.unitPriceMinor ?? c.line.unit_price_rappen)) / 1000)', 'Math.round((l.qty * unit) / 1000)', 'BigInt(quantityMilli) * BigInt(priceMinor)',
    '`${money(Math.round((l.qty * l.unit_price_rappen) / 1000))}`',
    '(l.qty / 1000) * l.unitPriceMinor', 'l.qty / 1000 * price', '(l.qty as number) * (l.unitPriceMinor as number)', 'l.quantity_milli as number * l.unit_price_minor as number',
    "db.prepare('SELECT SUM(quantity_milli * unit_price_minor) FROM document_line')", 'db.prepare("UPDATE so_line SET x = qty * unit_price_rappen")',
  ]) assert.ok(multiplies(was).length > 0, was);
  for (const other of ['/** quantity_milli * unit_price_minor */', 'const x = days * DAY_MS;', "'qty * price'", "const note = 'we select qty * price';", '(ms / 1000) * rate', 'Math.round(ms / 1000)', 'a.amount * b.share']) assert.deepEqual(multiplies(other), [], other);
});

test('what a line comes to: rounded once, half away from zero, both ways', () => {
  assert.deepEqual(
    [[3000, 1990], [1500, 3335], [500, 1], [-500, 1], [333, 5], [0, 990], [1000, 0], [2500, -3], [1, 500], [1, 499]].map(([q, p]) => lineGross(q, p)),
    [5970, 5003, 1, -1, 2, 0, 0, -8, 1, 0],
  );
});

test('`valueOf` of a quantity in whole thousandths is `lineGross`', () => {
  const quantities = [-2500, -1500, -500, -1, 0, 1, 250, 333, 500, 999, 1000, 1500, 2500, 3000, 12_345_000];
  const prices = [-1999, -5, -3, -1, 0, 1, 2, 3, 5, 13, 99, 100, 333, 335, 1000, 1990, 3333, 12345, 148000, 99_999_999];
  for (const q of quantities) for (const p of prices) assert.equal(valueOf(whole(q), p), lineGross(q, p) + 0, `${q} x ${p}`);
});
