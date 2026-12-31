// K1 round 2 (US-C00.8, code critic findings 1, 4, 7, 9): THE READER GUARD.
//
// A merge leaves the frozen and historic contact columns naming the tombstone (`CONTACT_REF_CLASSES` in
// src/core/sales/contactMerge.ts). Every READ of such a column must see the merged party as one, or the
// money splits: a posted bill of a merged-away vendor could not be booked from the bank inbox, a payment
// over two of its bills refused `multiple_suppliers`, a match refused `supplier_mismatch`. Round 1 fixed
// the readers a critic happened to name; this guard finds them all.
//
// THE RULE. Every site in `src/` that reads `payment.counterparty_id`, `payment_batch_item.vendor_id` (and
// the other `vendor_id` columns), `vendor_bill.contact_id` or `bank_line_decision.contact_id` either sits in
// a function that goes through the merge identity (`resolveContactRef`, `mergeIdentityRows`,
// `resolveMergeChain`) or is named in `ALLOWED` below with the reason it may read the raw id (a write, a
// row type, a row loader whose caller resolves, a display of a historic record). A new unresolved reader
// fails this test until it resolves or is named; an entry that no longer matches fails as stale.
//
// A SITE is `file#top-level-declaration#column`. The scan is textual by design (comments stripped):
//   - `counterparty_id` and `vendor_id` anywhere;
//   - `contact_id` in a declaration that names `vendor_bill`, or read off a receiver whose name says `bill`;
//   - `contact_id` in a declaration that names `bank_line_decision`.
//
// HOW IT BITES: the classifier test below scans a synthetic reader with and without its resolve; and
// removing the `resolveContactRef` from `bookOpenItem` (src/core/banking/bankBooking.ts) makes the
// population test name `core/banking/bankBooking.ts#bookOpenItem#vendor_bill.contact_id`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

const TOP = /^(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let)\s+(\w+)\s*[:=]|(?:interface|type|class)\s+(\w+))/gm;
const RESOLVES = /\bresolveContactRef\(|\bmergeIdentityRows\(|\bresolveMergeChain\(/;

/** Comments blanked to spaces, so offsets and line numbers stay true and prose never counts as a read. */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}

/** Every site in one source file: `{ key, resolved, line }`, one per (declaration, column). */
export function scanSource(rel, raw) {
  const text = stripComments(raw);
  const tops = [...text.matchAll(TOP)].map((m) => ({ at: m.index, name: m[1] ?? m[2] ?? m[3] }));
  const declAt = (i) => {
    let cur = { at: 0, name: '(module)' };
    for (const t of tops) {
      if (t.at <= i) cur = t;
      else break;
    }
    const next = tops.find((t) => t.at > i);
    return { name: cur.name, body: text.slice(cur.at, next === undefined ? text.length : next.at) };
  };
  const hits = [];
  for (const m of text.matchAll(/\bcounterparty_id\b/g)) hits.push(['counterparty_id', m.index]);
  for (const m of text.matchAll(/\bvendor_id\b/g)) hits.push(['vendor_id', m.index]);
  for (const m of text.matchAll(/\b(\w+)\.contact_id\b|\bcontact_id\b/g)) {
    const decl = declAt(m.index);
    if ((m[1] !== undefined && /bill/i.test(m[1])) || /\bvendor_bill\b/.test(decl.body)) hits.push(['vendor_bill.contact_id', m.index]);
    if (/\bbank_line_decision\b/.test(decl.body)) hits.push(['bank_line_decision.contact_id', m.index]);
  }
  const out = new Map();
  for (const [column, at] of hits) {
    const decl = declAt(at);
    const key = `${rel}#${decl.name}#${column}`;
    if (!out.has(key)) out.set(key, { key, resolved: RESOLVES.test(decl.body), line: text.slice(0, at).split('\n').length });
  }
  return [...out.values()];
}

function* walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

const DDL = 'schema DDL: the column definition, not a read';
const ROW_TYPE = 'a row type declaration';
const WRITE = 'an INSERT: the row is written naming the contact the caller resolved';

/** The sites that may read the raw id, each with why. */
const ALLOWED = {
  'core/automation/ownFields.ts#CONTACT_ROUTES#counterparty_id': 'where a condition finds the contact of a record: `contactOf` follows the merge from there (`livingContact`)',
  'core/automation/ownFields.ts#CONTACT_ROUTES#vendor_bill.contact_id': 'where a condition finds the contact of a record: `contactOf` follows the merge from there (`livingContact`)',
  'core/payments/schema.ts#PAYMENT_SCHEMA_SQL#counterparty_id': DDL,
  'core/banking/pain001Schema.ts#PAIN001_SCHEMA_SQL#vendor_id': DDL,
  'core/banking/pain001Schema.ts#PAIN001_SCHEMA_SQL#vendor_bill.contact_id': DDL,
  'core/purchase/schema.ts#PURCHASE_SCHEMA_SQL#vendor_bill.contact_id': DDL,
  'core/purchase/kreditorenSchema.ts#KREDITOREN_SCHEMA_SQL#vendor_bill.contact_id': DDL,
  // D237 (area 07): the Kreditoren reads hand the raw id to `nameOf`, which resolves it to the survivor before
  // grouping or printing; the coding suggestion and the spend filter select over the merge identity.
  'core/purchase/kreditorenReports.ts#exportVendorBills#vendor_bill.contact_id': 'resolved by nameOf (resolveContactRef) before it is printed',
  'core/purchase/kreditorenReports.ts#exportVendorBills#vendor_id': 'a CSV column heading, not a read',
  'core/purchase/kreditorenReports.ts#suggestVendorBillCoding#vendor_bill.contact_id': 'the rows are selected over mergeIdentityRows; the id is never printed',
  'core/purchase/kreditorenReports.ts#vendorSpend#vendor_bill.contact_id': 'resolved by nameOf (resolveContactRef) before it groups',
  'core/purchase/kreditorenReports.ts#vendorVorsteuer#vendor_bill.contact_id': 'resolved by nameOf (resolveContactRef) before it groups',
  'core/liquidity/schema.ts#LIQUIDITY_SCHEMA_SQL#vendor_id': DDL,
  'core/procurement/landedCostSchema.ts#LANDED_COST_SCHEMA_SQL#vendor_id': DDL,
  'core/banking/bankInboxSchema.ts#BANK_INBOX_SCHEMA_SQL#bank_line_decision.contact_id': DDL,
  'core/store/schema.ts#ADDITIVE_COLUMNS#vendor_bill.contact_id': DDL,
  'core/store/schema.ts#ADDITIVE_COLUMNS#bank_line_decision.contact_id': DDL,
  'core/payments/payment.ts#PaymentRow#counterparty_id': ROW_TYPE,
  'core/portal/vendorPortal.ts#PaymentRow#counterparty_id': ROW_TYPE,
  'core/assets/proceedsLink.ts#PaymentRow#counterparty_id': ROW_TYPE,
  'core/debtors/openItems.ts#OnAccountRow#counterparty_id': ROW_TYPE,
  'core/banking/pain001.ts#BatchItemRow#vendor_id': ROW_TYPE,
  'core/liquidity/plan.ts#LineRow#vendor_id': ROW_TYPE,
  'core/procurement/landed_cost.ts#LineRow#vendor_id': ROW_TYPE,
  'core/cash/pos/receipts.ts#PaymentRow#counterparty_id': ROW_TYPE,
  'core/payments/payment.ts#writePaymentRow#counterparty_id': WRITE,
  'core/banking/pain001.ts#createPaymentBatch#vendor_id': `${WRITE} (the bill read model's vendorId, already the survivor)`,
  'core/liquidity/plan.ts#proposePaymentPlan#vendor_id': WRITE,
  'core/purchase/vendorBill.ts#insertDraft#vendor_bill.contact_id': `${WRITE} (a draft; a merge re-points drafts)`,
  'core/purchase/vendorBill.ts#createMigratedVendorBill#vendor_bill.contact_id': WRITE,
  'core/purchase/capture.ts#captureCommit#vendor_bill.contact_id': WRITE,
  'core/banking/bankLines.ts#insertDecision#bank_line_decision.contact_id': WRITE,
  'core/sales/contactMerge.ts#CONTACT_REF_CLASSES#counterparty_id': 'the class list itself',
  'core/sales/contactMerge.ts#CONTACT_REF_CLASSES#vendor_id': 'the class list itself',
  'core/sales/contactMerge.ts#CONTACT_REF_CLASSES#vendor_bill.contact_id': 'the class list itself',
  'core/sales/contactMerge.ts#CONTACT_REF_CLASSES#bank_line_decision.contact_id': 'the class list itself',
  'core/sales/contactMerge.ts#ERASURE_RETAINED_FIELDS#vendor_id': 'the retained-field list itself',
  'core/sales/contactMerge.ts#ERASURE_RETAINED_FIELDS#bank_line_decision.contact_id': 'the retained-field list itself',
  'core/sales/contactMerge.ts#batchesNaming#vendor_id': 'called with a merge identity (mergeIdentityRows) by both callers',
  'core/payments/payment.ts#openOnAccountPaymentsOf#counterparty_id': 'called with a merge identity (mergeIdentityRows) by its one caller, the erasure guard',
  'core/sales/contactMerge.ts#redactPolymorphicTexts#vendor_bill.contact_id': 'filters by the erased identity (mergeIdentityRows, passed in) to find the notifications linked to the person',
  'core/agent/vorschlagPin.ts#PIN_RECORDS#counterparty_id': 'a Vorschlag pin: change detection over the stored row, never a party read',
  'core/agent/vorschlagPin.ts#PIN_RECORDS#vendor_id': 'a Vorschlag pin: change detection over the stored row, never a party read',
  'core/agent/vorschlagPin.ts#PIN_RECORDS#vendor_bill.contact_id': 'a Vorschlag pin: change detection over the stored row, never a party read',
  'core/assets/proceedsLink.ts#readPayment#counterparty_id': 'a row loader for the proceeds link',
  'core/assets/proceedsLink.ts#resolveProceedsLink#counterparty_id': 'an advisory name warning over the payment as booked (historic record); it decides nothing',
  'core/debtors/openItems.ts#paymentsAsOf#counterparty_id': 'a row loader; collectOpenItems files each payment under its survivor',
  'core/debtors/openItems.ts#collectOpenItems#counterparty_id': 'resolves through the local `resolve` alias of resolveContactRef',
  'core/costing/components.ts#billCostRows#vendor_bill.contact_id': 'a row loader; costingDrilldown (costing.ts) reports the survivor',
  'core/assets/billSeam.ts#billAssetDebit#vendor_bill.contact_id': 'D241: a row loader of the bill line; fromBill resolves the supplier through resolveContactRef before the asset takes it',
  'core/assets/billSeam.ts#billCandidates#vendor_bill.contact_id': 'D241: a row loader of the candidate lines; fromBill resolves the supplier through resolveContactRef before a draft takes it',
  'core/purchase/poShared.ts#readBillRow#vendor_bill.contact_id': 'the shared bill row loader; its readers compare survivors',
  'core/payments/payment.ts#readTarget#vendor_bill.contact_id': 'the target loader; recordPayment resolves the contact it derives and compares',
  'core/files/dropLink.ts#describeTarget#vendor_bill.contact_id': 'display of a historic record: the bill as booked',
  'core/banking/bankLines.ts#ACTIVE_LINK_SQL#bank_line_decision.contact_id': 'display of a historic record: the line\'s decision as booked',
  'core/liquidity/plan.ts#planView#vendor_id': 'display of a historic record: a frozen payment plan line',
  'core/procurement/landed_cost.ts#readLines#vendor_id': 'display of the voucher line; a draft voucher\'s line is re-pointed by the merge',
  'core/procurement/landed_cost.ts#mapVoucher#vendor_id': 'display of the voucher line; a draft voucher\'s line is re-pointed by the merge',
  'core/payroll/payout.ts#frozenForRenderer#vendor_id': 'a renderer row literal: a salary payout names no vendor, so it writes an empty vendor_id, not a read',
  'core/store/migrations.ts#freezePain001References#vendor_id': 'a migration backfilling the D148 snapshot as the file was sent',
  // D236 Einkauf.
  'api/swiss-forms-actions.ts#swissFormsActions#vendor_bill.contact_id': 'verb help text: the bexio API field `contact_id` in the migration_purchase_orders_plan description, not a read',
  'core/procurement/threeWayMatch.ts#readMatchBill#vendor_bill.contact_id': 'the match bill row loader; evaluateInternal compares its supplier as the survivor',
  'core/procurement/threeWayMatch.ts#evaluateInternal#vendor_bill.contact_id': 'resolves through the local `survivor` alias of resolveContactRef',
};

test('the classifier: a raw read is flagged, the same read through the merge identity is not', () => {
  const raw = "export function payBill(ctx, id) {\n  const bill = ctx.store.db.prepare('SELECT contact_id FROM vendor_bill WHERE id = ?').get(id);\n  return bill.contact_id;\n}\n";
  const resolved = raw.replace('return bill.contact_id;', 'return resolveContactRef(ctx, bill.contact_id)?.id;');
  assert.deepEqual(scanSource('x.ts', raw).map((s) => [s.key, s.resolved]), [['x.ts#payBill#vendor_bill.contact_id', false]]);
  assert.deepEqual(scanSource('x.ts', resolved).map((s) => [s.key, s.resolved]), [['x.ts#payBill#vendor_bill.contact_id', true]]);
  assert.deepEqual(scanSource('x.ts', "// SELECT counterparty_id FROM payment\nconst a = 1;\n"), [], 'a comment is never a read');
  assert.deepEqual(scanSource('y.ts', 'export function f(item) { return item.vendor_id; }\n').map((s) => s.key), ['y.ts#f#vendor_id']);
});

test('every read of a frozen or historic contact column resolves through the merge identity, or is named with a reason', () => {
  const unresolved = new Map();
  for (const file of walk(SRC)) {
    for (const site of scanSource(relative(SRC, file), readFileSync(file, 'utf8'))) {
      if (!site.resolved) unresolved.set(site.key, site.line);
    }
  }
  const unnamed = [...unresolved.keys()].filter((k) => !(k in ALLOWED)).sort().map((k) => `${k} :${unresolved.get(k)}`);
  assert.deepEqual(unnamed, [], 'a reader that splits a merged party: resolve it, or name it in ALLOWED with the reason');
  const stale = Object.keys(ALLOWED).filter((k) => !unresolved.has(k)).sort();
  assert.deepEqual(stale, [], 'an ALLOWED entry that no longer matches an unresolved site');
  for (const [k, why] of Object.entries(ALLOWED)) assert.ok(why.length > 0, `${k}: a reason`);
});
