// D361, piece 2: the places in `src/` where a `LIKE` pattern is built from a value. SQLite answers `LIKE`, and reads
// `%` and `_` in a pattern as "any": a site whose pattern holds something a caller typed or stored can match more or
// less than was meant. This table holds them all, so a new one is looked at once. Kinds: `search` (what somebody
// searches for), `own path` (a path TILL wrote itself), `own constant` (a prefix or key TILL chose itself, read for a
// figure or a page) and `decision` (a guard, a merge or an erasure depends on the answer).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
/** `LIKE ?`, `LIKE @name`, `LIKE lower(?)`, `LIKE '%' || ?` and `LIKE ${...}`: a pattern that is not written out in the question. */
const SITE = /\bLIKE\s+(\?|@\w|lower\(\?\)|'%'\s*\|\|\s*\?|\$\{)/g;
const COMMENT = /^\s*(\/\/|\*|\/\*)/;
const KINDS = ['search', 'own path', 'own constant', 'decision'];

const site = (file, count, kind, why) => ({ file, count, kind, why });
const TABLE = [
  site('core/access/accessGate.ts', 1, 'decision', 'The pattern is TILL\'s own trigger name prefix for one of its tables. A miss leaves a stale access trigger in place, which refuses writes to a column that is no longer guarded.'),
  site('core/accounts/accounts.ts', 2, 'search', 'list_accounts search, number and name.'),
  site('core/assets/category.ts', 2, 'search', 'asset_category_list search.'),
  site('core/assets/maintenance.ts', 4, 'search', 'asset_maintenance_log_list search.'),
  site('core/assets/master.ts', 5, 'search', 'asset_search query.'),
  site('core/assets/reports.ts', 6, 'search', 'Asset register filter.q and the disposal filter.reason.'),
  site('core/assets/transfer.ts', 2, 'search', 'asset_location_list search.'),
  site('core/banking/autobook.ts', 1, 'decision', 'The key of one auto-booking offer round (rule id and grant count, escaped). A miss asks again for an offer a person already rejected, or drafts it twice.'),
  site('core/banking/bankBooking.ts', 1, 'decision', 'The key prefix of a payout breakdown\'s side entries for one bank line (escaped, keys only TILL mints). A miss leaves those entries out of what belongs to the line when its booking is taken back.'),
  site('core/banking/bankInbox.ts', 1, 'search', 'list_bank_inbox query over payer, counterparty, text, reference and IBAN.'),
  site('core/banking/ruleMiner.ts', 2, 'decision', 'The constant prefix of mined rule proposals. A miss lets the miner draft more proposals than the workspace cap, or leaves a proposal open for a line another rule now covers.'),
  site('core/checklists/periods.ts', 3, 'decision', 'The constant prefixes of the opening entries. A miss counts an opening entry as the first booking, so the checklist takes months before the books began.'),
  site('core/customization/fields.ts', 2, 'own constant', 'The stored key of an own field inside a saved view\'s columns. Only the count in the archive warning reads it.'),
  site('core/dashboards/kpis.ts', 2, 'own constant', 'The opening entry prefix, for the months a runway figure averages over.'),
  site('core/dashboards/series.ts', 4, 'own constant', 'The opening entry prefixes, left out of the monthly money in and out.'),
  site('core/debtors/caseSubjects.ts', 2, 'decision', 'A run id (or the field name `runId`) as it stands in a kept reminder-run answer; used by the contact erasure. A miss leaves an answer that names the erased person unexamined.'),
  site('core/files/folders.ts', 1, 'own path', 'The stored path of the renamed folder, escaped; its descendants get the new prefix.'),
  site('core/forecast/forecast.ts', 1, 'own constant', 'The fixed opening words of the won and lost deal note, for a close date of old rows.'),
  site('core/hr/claims.ts', 1, 'decision', 'The fixed front of the claim number mask (a workspace setting, escaped). The next number is counted from the matches: a miss hands out a number a second time.'),
  site('core/inventory/location.ts', 5, 'decision', 'The stored path of a location (TILL\'s own ids) and `%`: the stock guard, the open stocktake guard, the move of a subtree and the archive of a subtree. A miss archives a location that still holds stock, or leaves a child live or on the old path.'),
  site('core/inventory/location.ts', 1, 'own path', 'location_list below a parent: the stored path (or the given parent id where there is no such row) and `%`.'),
  site('core/inventory/location.ts', 2, 'search', 'location_list search, code and name.'),
  site('core/inventory/tracking.ts', 6, 'search', 'lot_list, lot_search, serial_list and serial_search.'),
  site('core/inventory/warehouse.ts', 2, 'search', 'warehouse_list search.'),
  site('core/landscape/sanitize.ts', 1, 'decision', 'The fixed shape `bankAccounts.<id>.iban` of a change-trace object, used when a copy of a book is sanitised. A miss leaves a real IBAN in the copy.'),
  site('core/ledger/liveOpenings.ts', 2, 'decision', 'The constant prefixes of the opening entries, read by the guards of opening balances, bank accounts and own transfers. A miss lets an account be opened a second time.'),
  site('core/ledger/openingBalances.ts', 1, 'decision', 'The opening key prefix and the year: the write guard. A miss posts a second opening balance for the year.'),
  site('core/ledger/openingBalances.ts', 1, 'own constant', 'The same prefix, for the list of years that have an opening.'),
  site('core/liquidity/vat.ts', 2, 'own constant', 'The opening entry prefix, for the liquidity estimate of the VAT payment.'),
  site('core/migration/archive.ts', 3, 'search', 'gl_archive_query text over the entry and its lines.'),
  site('core/migration/subledgerOpening.ts', 3, 'decision', 'The opening key prefix and the key prefix of one migration step (its own ids). A miss imports against the wrong opening, or a rollback leaves stock openings standing or takes a movement of its own for a later one.'),
  site('core/onboarding/setupProbes.ts', 1, 'own constant', 'The opening entry prefix, for the tick on the set-up page.'),
  site('core/procurement/receipt.ts', 3, 'search', 'goods_receipt_list q.'),
  site('core/procurement/requisition.ts', 2, 'search', 'requisition_list q.'),
  site('core/procurement/supplierReturn.ts', 3, 'search', 'supplier_return_list q.'),
  site('core/purchase/billMerge.ts', 1, 'decision', 'A VAT number built from nine digits read off a bill. A miss proposes no vendor for the captured bill; the person picks one.'),
  site('core/purchase/purchaseOrders.ts', 1, 'decision', 'The year prefix of order numbers. The next number is the highest match plus one: a miss hands out a number a second time.'),
  site('core/purchase/purchaseOrders.ts', 3, 'search', 'po_list q.'),
  site('core/purchase/reads.ts', 3, 'search', 'list_vendor_bills and payable_selection q.'),
  site('core/sales/invoice.ts', 3, 'decision', 'The constant ending of the verb a mail attempt is kept under (`SEND_ATTEMPT_VERB`), with the invoice compared as a whole value. A miss forgets a mail that may have left, so an invoice could be mailed a second time.'),
  site('core/sales/contact.ts', 2, 'search', 'list_contacts segment and role over the stored lists.'),
  site('core/sales/contactMerge.ts', 6, 'decision', 'The erased person\'s strings (escaped), in the counts the erasure shows before it runs. A miss tells the person fewer rows than name them.'),
  site('core/sales/contactMerge.ts', 4, 'decision', 'The erased person\'s strings (escaped): house notes, stored answers, proposals and automation runs that the erasure rewrites. A miss leaves the person\'s name there and the erasure answers ok.'),
  site('core/sales/customerStandingErase.ts', 1, 'decision', 'The longest word of each typed sentence about the erased customer. A miss leaves the sentence in the book.'),
  site('core/sales/erasedName.ts', 1, 'decision', 'The longest word of each erased string: the final list of places that still name the person. A miss reports a place as clean.'),
  site('core/sales/takenOverCredit.ts', 1, 'decision', 'The fixed front of the kept answer about a taken-over credit. A miss loses the given answer, so the question is asked again or the booked amount is not found.'),
  site('core/search/searchGlobal.ts', 1, 'search', 'search_global q, only to order the titles that start with it first.'),
  site('core/sales/sendAttempt.ts', 1, 'decision', 'The verb a mail attempt is kept under and its constant ending, with the paper compared as a whole value. A miss forgets a mail that may have left, so an order, a delivery note or a receipt could be mailed a second time.'),
  site('core/settlement/payoutRule.ts', 1, 'decision', 'The key prefix of one bank line\'s payout side entries (escaped). A miss reads no or another source for the booking a payout rule is made from.'),
  site('core/store/migrations.ts', 2, 'decision', 'The fixed front of two task titles, asked before a migration creates a task. A miss creates the task twice.'),
  site('core/vat/config.ts', 1, 'decision', 'The tax year and `-`: which months of it are filed. A miss lets an approval be rewritten in place under a filed return.'),
  site('core/vat/paidWords.ts', 3, 'own constant', 'The opening entry prefixes, for the start of the books and the amount without a tax code in the list of unpaid periods.'),
];

function found() {
  const counts = new Map();
  for (const file of readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'))) {
    let n = 0;
    for (const line of readFileSync(join(SRC, file), 'utf8').split('\n')) if (!COMMENT.test(line)) n += line.match(SITE)?.length ?? 0;
    if (n > 0) counts.set(file.replaceAll('\\', '/'), n);
  }
  return counts;
}

test('every LIKE pattern built from a value stands in the table, with its kind and its reason', () => {
  const listed = new Map();
  for (const row of TABLE) {
    assert.ok(KINDS.includes(row.kind), `${row.file}: ${row.kind} is no kind`);
    assert.ok(row.why.length > 5 && row.count > 0, `${row.file}: say how many and why`);
    listed.set(row.file, (listed.get(row.file) ?? 0) + row.count);
  }
  const actual = found();
  const wrong = [...new Set([...listed.keys(), ...actual.keys()])]
    .filter((file) => (listed.get(file) ?? 0) !== (actual.get(file) ?? 0))
    .map((file) => `src/${file}: the table says ${listed.get(file) ?? 0}, the code has ${actual.get(file) ?? 0}`);
  assert.deepEqual(
    wrong,
    [],
    'A LIKE site was added or removed. Read the site, then change TABLE in test/search/like-sites.test.mjs: count, kind, and why. ' +
      'For a new site say what the pattern holds and, if a guard, a merge or an erasure depends on it, what a miss would mean. ' +
      'A value a caller typed or stored must have its % and _ escaped, or be compared in code.',
  );
});
