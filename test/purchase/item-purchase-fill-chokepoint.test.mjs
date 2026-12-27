// @ts-nocheck
/**
 * D00 US-D00.14a (A13): THE CHOKEPOINT of an item's expense account and input VAT code. A census over the source text:
 *
 *  1. `item.purchase_tax_code` and `item.expense_account_id` are read for a purchase line in ONE module,
 *     `src/core/purchase/itemPurchaseFill.ts`. Every other file that names the columns is listed with its reason.
 *  2. every place that INSERTs a `po_line` or a `vendor_bill_line` is listed, with the function that asks the item for it;
 *  3. the functions that ask are called where they must be, by name.
 *
 * A new maker of a purchase line, or a second reader, is listed here on purpose or this is red.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const tsFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? tsFiles(full) : name.endsWith('.ts') ? [full] : [];
  });
/** Comments out, string contents kept (the walks read SQL). */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const SRC = tsFiles(join(ROOT, 'src')).map((f) => ({ rel: relative(ROOT, f), text: code(readFileSync(f, 'utf8')) }));
const naming = (re) => SRC.filter((f) => re.test(f.text)).map((f) => f.rel).sort();
const calls = (name) => SRC.flatMap((f) => [...f.text.matchAll(new RegExp(`(?<!function )\\b${name}(?:<[^>]*>)?\\(`, 'g'))].map(() => f.rel)).sort();

const FILL = 'src/core/purchase/itemPurchaseFill.ts';

test('the item\'s input VAT code is read for a line in one module; every other file that names the column is a writer, a list or the schema', () => {
  assert.deepEqual(naming(/\bpurchase_tax_code\b/), [
    'src/core/agent/vorschlagPin.ts', // the approval pin digests it
    FILL,
    'src/core/purchase/itemPurchaseSchema.ts', // the additive columns
    'src/core/sales/item.ts', // create, update, read
    'src/core/sales/itemBulk.ts', // the bulk set and its way back
    'src/core/sales/itemHistoryGroups.ts', // the group the history shows it under
    'src/core/sales/itemImport.ts', // the import column
    'src/core/sales/itemMoneyColumns.ts', // the money list
    'src/core/store/schema.ts', // a fresh book
  ]);
});

test('no other module selects the expense account of an item or of an order line', () => {
  // `expense_account_id` is also a column of bills, series, provisions and claims, so the walk reads the SQL per table.
  const selects = SRC.flatMap((f) => [...f.text.matchAll(/SELECT[^;`'"]*?\bexpense_account_id\b[^;`'"]*?\bFROM (item|po_line)\b/g)].map((m) => `${f.rel} ${m[1]}`)).sort();
  assert.deepEqual(selects, [`${FILL} item`, `${FILL} po_line`, `${FILL} po_line`, `${FILL} po_line`]);
  const stamps = SRC.flatMap((f) => [...f.text.matchAll(/UPDATE po_line SET[^`'"]*\bexpense_account_id = \?/g)].map(() => f.rel));
  assert.deepEqual(stamps, [FILL, FILL], 'the account of an order line is written in one module');
});

test('every maker of a purchase line is listed, and each asks', () => {
  assert.deepEqual(naming(/INSERT INTO po_line\b/), ['src/core/purchase/poAmendment.ts', 'src/core/purchase/purchaseOrders.ts']);
  assert.deepEqual(naming(/INSERT INTO vendor_bill_line\b/), ['src/core/purchase/vendorBillLines.ts']);
  assert.deepEqual(calls('stampOrderLineAccounts'), ['src/core/purchase/poAmendment.ts'], 'the account of a line an amendment adds');
  assert.deepEqual(calls('keepOrderLineAccounts'), ['src/core/purchase/purchaseOrders.ts'], 'the accounts of the lines of `po_upsert`');
  assert.deepEqual(calls('matchStoredValues'), [FILL, 'src/core/purchase/poTaxCode.ts'], 'one rule for what a named line keeps');
  assert.deepEqual(calls('itemPurchaseCode'), ['src/core/purchase/poTaxCode.ts'], 'the code goes through the one chokepoint of a purchase code');
  assert.deepEqual(calls('orderLineAccount'), ['src/core/purchase/billFromPo.ts'], 'a bill from an order');
  assert.deepEqual(
    calls('resolvePoLineTaxCode'),
    [
      'src/core/procurement/requisition.ts', // checks a stated code only
      'src/core/purchase/billLineFill.ts', // a typed bill line
      'src/core/purchase/poAmendment.ts', // an added line
      'src/core/purchase/poAmendment.ts', // a changed line, a stated code only
      'src/core/purchase/poTaxCode.ts', // an edit that keeps a stored code
      'src/core/purchase/poTaxCode.ts', // an edit whose line cannot be told from another: what it answers now
      'src/core/purchase/poTaxCode.ts', // the suggestion
      'src/core/purchase/purchaseOrders.ts', // every line of `po_upsert`
    ],
  );
});

test('every writer of a typed bill fills it before it judges it', () => {
  const bill = SRC.find((f) => f.rel === 'src/core/purchase/vendorBill.ts').text;
  const fills = [...bill.matchAll(/fillBillLinesFromItems\(ctx, (?:input|merged)\)/g)].length;
  const judged = [...bill.matchAll(/(?<!function )\bprepare\(ctx, /g)].length;
  assert.equal(judged, 4, 'create, record, the dry check, the draft edit');
  assert.equal(fills, judged);
  // `billLineFill.ts` itself reads what a proposed bill would be booked with, for the approval card.
  assert.deepEqual([...new Set(calls('fillBillLinesFromItems'))], ['src/core/purchase/billLineFill.ts', 'src/core/purchase/vendorBill.ts']);
  assert.deepEqual(calls('filledBillLines'), ['src/core/agent/draftedActions.ts']);
});

test('the setting is asked in the module itself, so no caller can forget it', () => {
  const fill = SRC.find((f) => f.rel === FILL).text;
  assert.match(fill, /'items\.purchase_line\.fill'/);
  assert.equal([...fill.matchAll(/itemIsAsked\(ctx\)/g)].length, 3, 'the account, the code, and whether a code is carried');
});
