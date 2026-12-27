// @ts-nocheck
// Security audit 12.2026 (S20): EVERY QUERY THAT READS WHO PAID IS DECIDED FOR. Three texts can name a settlement payer:
// the text of a journal entry (every import wrote it there before D319, and `settlement.entry_text_payer` = `name` still
// does), the name of a stored file (the producer named the invoice), and the event's own columns. A posted row is never
// rewritten, so each read passes a reader: `src/core/settlement/entryText.ts` for the texts, `payerBelege.ts` for the
// file names.
//
// This lint finds every SQL text under `src/` that reads one of the three and holds a list of the files, each with the
// number of its queries: THROUGH the reader, or ALLOWED with the reason why nobody receives the text from it. A query in
// a new file, or one more in a listed file, fails here until someone decides which it is.
//
// WHAT IT CANNOT SEE: a column list or table name imported from another file, and a reader that walks the schema
// (`sqlite_master`: the backup, the export, the masked copy). Those are pinned by
// `test/payroll/payroll-door-lint.test.mjs`; for an agent they are refused (`settlement.agent_whole_book_copy`), a
// person's act, or masked by the copy's own rules (D258).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function sourceFiles(dir = join(ROOT, 'src')) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return name.endsWith('.ts') ? [relative(ROOT, p).split('\\').join('/')] : [];
  });
}
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

/** Whether one SQL text reads `column` of `table`: it names the table, selects, and names the column or whole rows. */
const reads = (table, column) => (sql) =>
  table.test(sql) && /\bSELECT\b/i.test(sql) && !/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(sql) && (column.test(sql) || /\bSELECT\s+(?:DISTINCT\s+)?\*/i.test(sql) || /\b\w+\.\*/.test(sql));

const isText = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
const isChain = (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken;

/**
 * The SQL texts of one source that `matches`, from the syntax tree: a string, a template or a `+` chain, at its outermost
 * node, read together with every text constant of the same file it is built from (a shared FROM clause, a column list).
 */
function queries(source, matches) {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const constants = new Map();
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined && (isText(n.initializer) || isChain(n.initializer))) {
      constants.set(n.name.text, [...(constants.get(n.name.text) ?? []), n.initializer]);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const whole = (node, seen = new Set()) => {
    let text = node.getText(sf);
    const visit = (n) => {
      if (ts.isIdentifier(n) && constants.has(n.text) && !seen.has(n.text)) {
        seen.add(n.text);
        for (const c of constants.get(n.text)) text += ` ${whole(c, seen)}`;
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return text;
  };
  const found = [];
  const visit = (node) => {
    if ((isText(node) || isChain(node)) && matches(whole(node))) {
      found.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const TEXT_READER = /\b(?:entryTextFor|entryTextHidden(?:InEither)?|producerTextFor|seesPayers)\s*\(/;
const NAME_READER = /\bhiddenBelege\s*\(/;

const DOORS = [
  {
    what: 'the text of a journal entry',
    matches: reads(/\bjournal_entry\b/, /\bdescription\b/),
    reader: TEXT_READER,
    hint: 'pass it through entryTextFor(ctx) (src/core/settlement/entryText.ts)',
    through: {
      'src/core/accounts/axisRules.ts': 1, // postings without a cost centre
      'src/core/agent/agentBooked.ts': 1, // what an agent booked, on the Übersicht
      'src/core/assets/reconciliation.ts': 1, // the unexplained entries of an asset account
      'src/core/attention/providers.ts': 1, // the review-flag queue
      'src/core/banking/bankInbox.ts': 1, // paymentCashBetween, the postings dated ahead of the forecast
      'src/core/banking/bankProposals.ts': 4, // the journal history, the existing-entry proposal (entries, foreign payments); one reads `t.*` of bank_txn
      'src/core/cash/book/book.ts': 1, // the Kassenbuch
      'src/core/costing/components.ts': 1, // the project's journal lines
      'src/core/data/postedDiffer.ts': 1, // a posted entry that differs from a backup, asked of both books
      'src/core/files/dropLink.ts': 1, // the booking a drop link points at
      'src/core/insights/data.ts': 1, // the bookings behind a chart value
      'src/core/inventory/reconciliation.ts': 1, // the question about an entry made by hand on the stock account
      'src/core/ledger/reads.ts': 2, // get_entry, list_journal
      'src/core/liquidity/flows.ts': 1, // postings dated ahead
      'src/core/reports/statements.ts': 1, // the Kontoblatt and every export rendered from it
      'src/core/review/checks.ts': 1, // the entries of the page Prüfung, with their reasons
      'src/core/review/exports.ts': 1, // the journal CSV
      'src/core/review/status.ts': 1, // the review status list
      'src/core/search/records.ts': 1, // the global search
      'src/core/settlement/turnover.ts': 1, // the bookings behind a turnover figure
      'src/core/sync/stream.ts': 1, // the journal.posted payload
      'src/core/vat/bookingsTable.ts': 1, // the bookings of a VAT return as a table
      'src/core/vat/dueExtension.ts': 2, // the Ziffer drill, the income without a code
      'src/core/vat/reversalDay.ts': 1, // the reversals between two VAT methods
    },
    allowed: {
      'src/core/assets/depreciationRun.ts': [3, 'the text of the entry a depreciation run booked itself: never a settlement event, so it names no payer'],
      'src/core/ledger/draftVersion.ts': [1, 'folds the text of a draft into the hash that is its version, and answers only the hash'],
      'src/core/ledger/entryNumber.ts': [1, 'compares the texts of the pieces of one migrated voucher and answers groups of ids'],
      'src/core/ledger/liveOpenings.ts': [1, 'reads opening entries alone (their key says so), whose text is the wording of the opening itself, never a producer\'s'],
      'src/core/ledger/reverseEntry.ts': [1, 'the write of a storno: the stored text is copied as it stands, and the storno is withheld by its link'],
      'src/core/payroll/netClaims.ts': [1, 'the text of a wage entry, never the entry of a settlement event, under the payroll rights'],
      'src/core/payroll/reverse.ts': [1, 'recognises a summary posting by its text and answers yes or no'],
      'src/core/purchase/billCorrections.ts': [1, 'reads vendor_bill_correction rows (`c.*`) and the key of the entry, no entry text'],
      'src/core/purchase/kreditorenReports.ts': [1, 'reads vendor_bill rows (`vb.*`) and the date of the reversing entry, no entry text'],
      'src/core/purchase/reads.ts': [2, 'reads vendor_bill rows (`vb.*`) and the date of the reversing entry, no entry text'],
      'src/core/vat/comparison.ts': [1, 'passes every text through the entryTextFor its caller vatPeriodChecks (dueExtension.ts) hands it'],
      'src/core/vat/correctionSide.ts': [1, 'handed to vatPeriodChecks (dueExtension.ts) alone, which passes every row through entryTextFor before it answers'],
      'src/core/settlement/importSettlement.ts': [1, 'folds the text into the sha256 that pins a review to its booking'],
    },
  },
  {
    what: 'the name of a stored file',
    matches: reads(/\bstored_file\b/, /\b(?:filename|title)\b/),
    reader: NAME_READER,
    hint: 'withhold it by hiddenBelege(ctx) (src/core/settlement/payerBelege.ts)',
    through: {
      'src/api/vorschlag-facts.ts': 1, // the file a Vorschlag is about
      'src/core/banking/belegMatch.ts': 1, // the receipts a bank line may be paired with
      'src/core/files/belegeView.ts': 1, // the Belege a Vorschlag will link
      'src/core/files/files.ts': 6, // every file view, list and search; one of the six is the INSERT of a filing row
      'src/core/purchase/captureAttention.ts': 1, // the receipts waiting in Pendenzen, by file name where no supplier is known
    },
    allowed: {
      'src/core/files/folders.ts': [1, 'reads file_folder rows (`f.*`) and counts the files in each'],
      'src/core/files/postedFloor.ts': [1, 'raises the retention of the files on a record and answers a count'],
      'src/core/portal/grants.ts': [1, 'the one file a person granted to a portal link; a portal reader is no agent seat'],
      'src/core/purchase/poMail.ts': [1, 'finds the PDF of a purchase order by the name TILL gave it and answers an id'],
      'src/core/reportbuilder/oldAccountSheets.ts': [1, 'the one repair of old report files compares the shape of the name and answers two counts'],
      'src/core/sales/deliveryNotes.ts': [1, 'finds the paper of a reversed delivery note by the name TILL gave it and links its id'],
      'src/core/shop/store.ts': [1, 'the pictures of shop items, never linked to a journal entry'],
    },
  },
  {
    what: 'who paid, on the settlement event itself',
    matches: reads(/\bsettlement_(?:feed_)?event\b/, /\b(?:counterparty|refs_json|description)\b/),
    reader: TEXT_READER,
    hint: 'check the seat with seesPayers(ctx) or producerTextFor(ctx) (src/core/settlement/entryText.ts)',
    through: {
      'src/core/search/records.ts': 1, // the global search, refs from PAYER_FREE_REFS
      'src/core/settlement/payoutBreakdown.ts': 3, // the payout row itself (figures only), its members, the open events
      'src/core/settlement/payoutLink.ts': 3, // the payout behind a bank line
      'src/core/settlement/review.ts': 2, // the Umsatz review: the booked events, the payout rows (figures only)
      // turnover by customer; the names a payer in a filter goes by, which only a note reads (`also_called`) and only a
      // reader who sees payers is told. An agent's own filter on a payer is refused before it (`customer_hidden`).
      'src/core/settlement/turnover.ts': 2,
    },
    allowed: {
      'src/core/settlement/payoutPairs.ts': [1, 'the payout rows of one amount: reads which reading a payout came through out of the refs and answers ids, days and amounts alone'],
      'src/core/settlement/payoutParts.ts': [1, 'the parts of a booked payout, handed to `splitPayouts` of turnover.ts alone, which asks seesPayers before a name leaves'],
      'src/core/settlement/readings.ts': [5, 'reads which reading an event came through out of the refs (tableReading, tableIdRecipe) and answers ids, days and amounts'],
      'src/core/settlement/openNow.ts': [1, 'reads what stands open and hands it to the import, which books it; every answer picks ids, days, amounts and codes out of it, never a text'],
      'src/core/settlement/saleInvoice.ts': [1, 'reads the document number out of the refs of an event, and gives nothing else'],
      'src/core/settlement/salePair.ts': [1, 'reads the document number alone out of the refs (json_extract invoiceNumber) and counts and compares it'],
      'src/core/settlement/tableMapping.ts': [1, 'reads the id recipe alone out of the refs (json_extract tableIdRecipe)'],
    },
  },
];

test('the scanner finds a read in every form the source writes one, and only a read', () => {
  const n = (src) => queries(src, DOORS[0].matches).length;
  assert.equal(n("db.prepare('SELECT description FROM journal_entry WHERE id = ?');"), 1);
  assert.equal(n('db.prepare(`SELECT e.id, e.description FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.id = ${x}`);'), 1);
  assert.equal(n("const a = 'SELECT journal_entry.*, 1 AS n ' + 'FROM journal_entry WHERE id = ?';"), 1, 'a + chain is one query');
  assert.equal(n("// don't trip on a quote\nconst a = `SELECT x.* FROM journal_entry x`;"), 1, 'whole rows carry the text');
  assert.equal(n('const from = `FROM journal_entry e`; db.prepare(`SELECT e.description ${from}`);'), 1, 'the table named in a shared clause');
  assert.equal(n("const cols = 'id, description'; db.prepare(`SELECT ${cols} FROM journal_entry`);"), 1, 'the column named in a shared list');
  assert.equal(n("db.prepare('SELECT id, date FROM journal_entry WHERE id = ?');"), 0);
  assert.equal(n("db.prepare('UPDATE journal_entry SET description = ? WHERE id = ?');"), 0, 'a write is not a read');
  assert.equal(n('const a = `CREATE TABLE IF NOT EXISTS journal_entry (id TEXT, description TEXT); SELECT 1`;'), 0, 'the schema is not a read');
});

for (const door of DOORS) {
  test(`${door.what}: every query passes the reader, or is allowed with its reason`, () => {
    const found = Object.fromEntries(sourceFiles().map((f) => [f, queries(read(f), door.matches)]).filter(([, q]) => q.length > 0));
    const listed = { ...door.through, ...Object.fromEntries(Object.entries(door.allowed).map(([f, [n]]) => [f, n])) };
    const undecided = [...new Set([...Object.keys(found), ...Object.keys(listed)])]
      .filter((f) => (found[f]?.length ?? 0) !== (listed[f] ?? 0))
      .map((f) => `${f}: listed ${listed[f] ?? 0}, found ${found[f]?.length ?? 0} (lines ${(found[f] ?? []).join(', ')})`);
    assert.deepEqual(undecided, [], `a read of ${door.what} nobody decided for: ${door.hint} and list it, or allow it with the reason nobody receives it`);
    assert.deepEqual(Object.keys(door.through).filter((f) => !door.reader.test(read(f))), [], 'a file listed as passing the reader calls it');
    for (const [file, [, why]] of Object.entries(door.allowed)) assert.ok(why.length > 30, `${file}: a reason`);
  });
}
