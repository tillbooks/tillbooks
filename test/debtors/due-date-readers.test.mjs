/**
 * D344 part 2 (US-A16.22): THE SWEEP. An invoice has two days once a customer was given more time: the one it prints and
 * the one it counts from. Every source file that names the column `due_date` says here which of the two it reads, so a
 * new reader cannot take the printed day for "is it late" without somebody deciding it.
 *
 *  - `agreed`: reads the day the invoice counts from. The file must go through `debtors/dueDay.ts`.
 *  - `frozen`: reads a reminder item's own `due_date`, written by the run engine from the agreed day.
 *  - `printed`: restates the document as issued, writes it, or pins it: the printed day is the right one.
 *  - `other`: another record's due date (a supplier bill, a receipt, a migration task, a template), or only words.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** @type {Record<string, 'agreed' | 'given' | 'frozen' | 'printed' | 'other'>} */
const READERS = {
  'src/core/automation/events.ts': 'other',
  'src/core/sales/issuePreview.ts': 'printed',
  'src/core/debtors/dueDay.ts': 'agreed',
  'src/core/debtors/openItems.ts': 'agreed',
  'src/core/debtors/caseCalls.ts': 'printed',
  'src/core/debtors/dueExtension.ts': 'agreed',
  // Reads the open item it is handed, whose day `openItems.ts` moved.
  'src/core/debtors/expectedPay.ts': 'given',
  'src/core/dunning/interest.ts': 'agreed',
  'src/core/dunning/reads.ts': 'agreed',
  'src/core/dunning/run.ts': 'agreed',
  'src/core/dunning/moreTime.ts': 'agreed',
  // Asks `moreTime.ts` for the day.
  'src/core/dunning/issueCheck.ts': 'given',
  // The day a letter names is compared with the agreed one: that a later agreement exists is the whole question.
  'src/core/dunning/heldLetter.ts': 'given',
  'src/core/dunning/runEdit.ts': 'agreed',
  // Whether a letter left before or after the customer was given more time than it says.
  'src/core/dunning/posted.ts': 'agreed',
  'src/core/liquidity/delay.ts': 'agreed',
  // `dueDate` is what the document prints, `effectiveDueDate` beside it the day it counts from.
  'src/core/sales/document.ts': 'agreed',
  // The letter names the day of its item.
  'src/core/dunning/pdf.ts': 'frozen',
  // The pin digests the item's day and the invoice's printed one, and the agreements as a record of their own.
  'src/core/agent/vorschlagPin.ts': 'frozen',
  // The document as issued: its snapshot, sheet, versions, state columns, and the mail that carries its PDF.
  'src/core/sales/issuedArtifacts.ts': 'printed',
  'src/core/sales/sheet/read.ts': 'printed',
  'src/core/sales/documentRevisions.ts': 'printed',
  'src/core/sales/documentStatusWrite.ts': 'printed',
  'src/core/customization/process/statusFamilies.ts': 'printed',
  'src/core/customization/dispatch.ts': 'printed',
  'src/core/customization/dispatchDefaults.ts': 'printed',
  // The day stamped on a series' own draft.
  'src/core/recurring/recurring.ts': 'printed',
  // Loads the invoice row a QR payment names; the day is not judged.
  'src/core/banking/qrMatch.ts': 'printed',
  // Which invoice received money pays first, and the days late shown beside it.
  'src/core/payments/matching.ts': 'agreed',
  'src/core/payments/payment.ts': 'agreed',
  // What a search finds: the days that stand on the paper.
  'src/core/search/papers.ts': 'printed',
  // No customer invoice, or the word only.
  'src/core/sales/erasedRecords.ts': 'other',
  'src/api/beleg-actions.ts': 'other',
  'src/api/capture-actions.ts': 'other',
  'src/api/purchase-actions.ts': 'other',
  'src/api/receivable-case-actions.ts': 'other',
  'src/core/access/actionCapabilities.ts': 'other',
  'src/core/agent/consequences.ts': 'other',
  'src/core/agent/dialMap.ts': 'other',
  'src/core/agent/wayBack.ts': 'other',
  'src/core/automation/answerNames.ts': 'other',
  'src/core/automation/eventReads.ts': 'other',
  'src/core/banking/belegFigures.ts': 'other',
  'src/core/banking/belegMatch.ts': 'other',
  'src/core/banking/debitRanking.ts': 'other',
  'src/core/banking/referenceBesideEntry.ts': 'other',
  'src/core/customization/forms/defs.ts': 'other',
  'src/core/debtors/caseSchema.ts': 'other',
  'src/core/dunning/config.ts': 'other',
  'src/core/dunning/schema.ts': 'other',
  'src/core/ledger/vorlageSchedule.ts': 'other',
  'src/core/ledger/vorlageScheduleSchema.ts': 'other',
  'src/core/liquidity/flows.ts': 'other',
  'src/core/migration/project.ts': 'other',
  'src/core/migration/projectSchema.ts': 'other',
  'src/core/settings/kreditorenSettings.ts': 'other',
  'src/core/settings/presentation.ts': 'other',
  'src/core/settings/registry.ts': 'other',
  'src/core/store/schema.ts': 'other',
};

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

const found = sources(join(ROOT, 'src'))
  .map((f) => ({ file: relative(ROOT, f).split(sep).join('/'), text: readFileSync(f, 'utf8') }))
  .filter((f) => /due_date/.test(f.text))
  // Supplier bills have a due date of their own; nothing there reads a customer invoice.
  .filter((f) => !f.file.startsWith('src/core/purchase/'));

test('every file that names due_date says which day it reads, and the list names no file that is gone', () => {
  assert.deepEqual(found.map((f) => f.file).filter((f) => READERS[f] === undefined), [], 'an unclassified reader of due_date');
  const present = new Set(found.map((f) => f.file));
  assert.deepEqual(Object.keys(READERS).filter((f) => !present.has(f)), [], 'a classified file no longer names due_date');
});

test('a reader of the agreed day goes through the one function', () => {
  for (const { file, text } of found) {
    if (READERS[file] !== 'agreed' || file === 'src/core/debtors/dueDay.ts') continue;
    assert.match(text, /from '(\.\.?\/)+(debtors\/)?dueDay\.js'/, `${file} reads the agreed day without debtors/dueDay.ts`);
  }
});

test('nothing under src/core/purchase reads the document table with its due day', () => {
  for (const f of sources(join(ROOT, 'src/core/purchase'))) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /FROM document\b[^`]*\bd\.due_date/, f);
  }
});
