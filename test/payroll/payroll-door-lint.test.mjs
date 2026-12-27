// @ts-nocheck
// D296 (A24 US-A24.9, lint (a); critic 18.12.2026 F3): ONLY THE PAYROLL DOOR TOUCHES PAYROLL DETAIL.
//
// The door is `src/core/payroll/`, the payroll action files `src/api/payroll*-actions.ts`, and the one named camt
// handoff (`claimPayrollBatch`, called from `src/core/banking/camtReconcile.ts`). A file outside it that NAMES a
// payroll table (an exact table name from a `CREATE TABLE` in `src/core/payroll/*Schema.ts`, as a whole word, never
// a prefix) or IMPORTS from `src/core/payroll/` is pinned below with its reason; a new one fails. A file that walks
// the schema (`sqlite_master`) cannot be seen by a name, so every such reader is pinned with its reason too.
// The lint certifies a door, not the codebase: it fails the day someone adds a second writer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { ROOT } from './d296-support.mjs';

/** Every `.ts` file under `src/`, as a repo-relative path with forward slashes. */
function sourceFiles(dir = join(ROOT, 'src')) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts')) out.push(relative(ROOT, p).split('\\').join('/'));
  }
  return out.sort();
}

const read = (f) => readFileSync(join(ROOT, f), 'utf8');

/**
 * Every table a `CREATE TABLE` in `src/` creates, with the file that creates it: any form (`IF NOT EXISTS` or not,
 * `TEMP`, quoted names, any case), in any file (a schema file, a migration, a rebuild). Code critic 19.12.2026 F7.
 */
export function createdTables(files = sourceFiles(), readFile = read) {
  const out = [];
  const re = /CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[]?([A-Za-z_][A-Za-z0-9_]*)/gi;
  for (const file of files) for (const m of readFile(file).matchAll(re)) out.push({ table: m[1].toLowerCase(), file });
  return out;
}

/** A payroll table by its name: the `payroll_` and `wage_` families. */
const PAYROLL_NAME = /^(payroll|wage)_/;

/**
 * The payroll tables, derived from EVERY `CREATE TABLE` in `src/` (never a prefix match on a use): a table created
 * inside the payroll door, or one whose name is of the payroll family wherever it is created, so a payroll table a
 * migration creates is caught too.
 */
function payrollTables(files = sourceFiles(), readFile = read) {
  const names = new Set();
  for (const { table, file } of createdTables(files, readFile)) {
    if (file.startsWith('src/core/payroll/') || PAYROLL_NAME.test(table)) names.add(table);
  }
  return [...names].sort();
}

const inDoor = (f) => f.startsWith('src/core/payroll/') || /^src\/api\/payroll[a-z-]*-actions\.ts$/.test(f);

/** Outside the door, naming a payroll table today, each with its reason (the exact-name matcher). */
const PINNED_TABLE_NAMERS = {
  'src/core/agent/vorschlagPin.ts': 'a comment naming the append-only wage_journal_posts row (the reversal\'s pin reason); no query',
  'src/core/banking/bankAccountUse.ts': 'which Bankkonto an entry belongs to: entry_id, bank_account_id and payment_id of payroll_net_pay_runs, payroll_net_pay_claims and payroll_advances, and whether the run had a pay file (msg_id); ids and the verb that booked it, never a person or an amount',
  'src/core/banking/bankAccountUses.ts': 'before a change of bank: how many wage payments wait on the account (a COUNT over payroll_net_pay_requests without a release); never a person, an amount or an id',
  'src/core/checklists/yearDrafts.ts': 'D334 answers for every table whether its records hold a year; the payroll ones stand in the list of those that never wait, by name only; no query',
  'src/core/customization/entities.ts': 'the G00 entity registry names each payroll entity kind and its table',
  'src/core/files/files.ts': 'the file read gate reads payroll_handoff_exports.ahv_included to gate a hand-off artifact; a flag, no person',
  'src/core/landscape/maskShape.ts': 'the copy mask names the payroll_profile fields it masks in a copied environment (SR-C copies)',
  'src/core/landscape/sanitize.ts': 'a comment on the net-pay run total a sanitised copy keeps consistent (SR-C copies)',
  'src/core/ledger/entryNumber.ts': 'reads wage_journal_posts.posted_entry_id to number wage entries; ids only',
  'src/core/ledger/entryNumberPlan.ts': 'reads wage_journal_posts.posted_entry_id for the numbering plan; ids only',
  'src/core/ledger/journalFacts.ts': 'the journal row says that an entry is a wage booking and links the payroll record by its id: entry ids and record ids of wage_journal_posts, payroll_settlements, payroll_net_pay_runs, payroll_net_claim_runs and payroll_advances, never a person or an amount. The link to a pay run, a claim run or an advance needs hr.payroll; the word "wage" does not, because the text the payroll module writes on those entries (Nettolöhne, Lohnvorschuss) says it to every reader of the books',
  'src/core/ledger/reverseEntry.ts': 'the reversal owner probe: does a wage_journal_posts row name this entry (a yes or no)',
  'src/core/ledger/undoRights.ts': 'does a net pay run, a claim run, an advance or a written-off claim name this entry (a yes or no), so its reversal asks for the rights that paid it; never a person or an amount',
  'src/core/migration/payrollMaster.ts': 'the payroll_master import class writes through the payroll module\'s own functions',
  'src/core/sales/contactMerge.ts': 'a contact merge remaps payroll_settlements.contact_id; an id',
  'src/core/sales/erasedRecords.ts': 'the list of records that may still name an erased contact says that a payroll_settlements and a wage_journal_line_project row stay, by name only; no query',
  'src/core/sales/item.ts': 'the item reference walk lists payroll_net_pay_claims.item_id as a column that is NOT an item, to skip it; no query',
  'src/core/store/migrations.ts': 'schema migrations of the payroll tables',
  'src/core/store/schema.ts': 'the schema assembly and its comments',
};

/** Outside the door, importing from `src/core/payroll/` today, each with its reason. */
const PINNED_IMPORTERS = {
  'src/api/registry.ts': 'maskPayrollOutcome: the payroll field map applied to every write outcome (D296 F6); writes nothing',
  'src/core/agent/draftedActions.ts': 'maskPayrollOutcome: the payroll field map on a stored answer read again (US-A24.9); storedPayFileRefusal: whether the wage file in a stored answer may go out again (US-Q02.3, H1); answers a refusal with ids only, never a person or an amount',
  'src/core/agent/personnelNeeds.ts': 'PROFILE_FIELDS and SENSITIVE_PROFILE_RIGHT (which profile fields are sensitive, and their right) and isCalendarPeriod (a pure period check): the one personnel field table (US-A24.15, security audit 12.2026); reads no payroll table',
  'src/core/agent/recordScope.ts': 'payrollGlDetail (the payroll.gl_detail setting): the state the agent record scope stores a record\'s needs under (US-A24.15); reads no payroll table',
  'src/core/banking/camtReconcile.ts': 'claimPayrollBatch: THE one named camt handoff (US-A24.11)',
  'src/core/checklists/runs.ts': 'payrollDeriveAnswer: a checklist answer derived from payroll state; a read',
  'src/core/landscape/maskShape.ts': 'parseWorkDays, unreadableHoliday: whether a value is only weekdays or calendar days, so a masked copy may keep it; pure, reads nothing',
  'src/core/ledger/postEntry.ts': 'resendHoldRefusal (US-Q02.21): whether a wage paid again rests on the entry a reversal takes back; a read, it answers entry ids and a reason, never a person or an amount',
  'src/core/ledger/projectLine.ts': 'wageLineProjects: the KR1 link run (US-A01.K28) reads the wage journal\'s project per line (position, account, net amounts, the posted entry; never a person); a read',
  'src/core/ledger/reverseEntry.ts': 'resendHoldRefusal (US-Q02.21): the same question when an agent drafts a reversal; a read',
  'src/core/migration/payrollMaster.ts': 'setPayrollProfile, payrollPayoutProfileSet: the payroll_master import writes through payroll\'s own functions',
  'src/core/migration/subledgerOpening.ts': 'isoDate: a pure date helper',
  'src/core/settings/registry.ts': 'Q04_SETTINGS: setting rows only',
  'src/core/settings/settings.ts': 'payrollModeWriteRefusal: the payroll.mode setting rule (D282 L1, inhouse not writable before L12); unreadableHoliday: the hr.public_holidays setting rule; pure, read nothing',
  'src/core/store/migrations.ts': 'NET_PAY_RUNS_TABLE_SQL, NET_CLAIM_MOVES_TABLE_SQL: the CREATE text two rebuilt payroll tables take in the rebuild of Lohn L4',
  'src/core/store/schema.ts': 'the payroll schema SQL, applied with every other schema',
};

/** Every reader of `sqlite_master` (critic 18.12.2026 F3), each with its reason. */
const PINNED_SQLITE_MASTER = {
  'src/core/landscape/copy.ts': 'the copy build (SR-C, US-A24.85)',
  'src/core/store/schemaShape.ts': 'the shape every backup, export and restore goes through (SR-C)',
  'src/core/landscape/engineVocabulary.ts': 'schema only: table SQL',
  'src/core/landscape/maskShape.ts': 'schema only: one table\'s SQL',
  'src/core/store/migrations.ts': 'schema only: migrations',
  'src/core/payroll/runLinks.ts': 'whether this book holds payroll_run_links at all (only one switched to payroll in TILL does); one table by its literal name',
  'src/core/store/schema.ts': 'schema only: comments',
  'src/core/access/accessGate.ts': 'schema only: table and trigger probes',
  'src/core/access/accessState.ts': 'probes each table of the fixed list ACCESS_STATE_TABLES (roles, seats, settings, none of them payroll) for existence in the source book',
  'src/core/sales/contactMerge.ts': 'schema only: trigger SQL',
  'src/core/migration/testmandant.ts': 'schema only: trigger SQL',
  // Lohn L2 (D282 point 11): inside the payroll door, on the in-house engine's own connections only.
  'src/core/payroll/inhouse/realm.ts': 'the live realm asks whether its own in-house tables exist (unreachable before L12)',
  'src/core/payroll/inhouse/schema.ts': 'schema only: the stored SQL of the one table person_pay, to tell whether its CHECK knows «not insured»',
  'src/core/payroll/inhouse/shadowStore.ts': 'the shadow file: whether a fresh file holds tables, which a generation step lacks',
  'src/core/data/rowCompare.ts': 'the comparison of a backup with today asks per table, by bound name, whether it exists; it reads no names and no rows out',
  'src/core/settlement/entryText.ts': 'two named non-payroll tables (settlement_event, journal_entry) probed for existence in a backup',
  'src/core/access/ownerBoundBackfill.ts': 'one named non-payroll table probed for existence',
  'src/core/assets/category.ts': 'one named non-payroll table probed for existence',
  'src/core/assets/master.ts': 'one named non-payroll table probed for existence',
  'src/core/instance/carry.ts': 'M01 critic L1: probes each of the named non-payroll INSTANCE_TABLES for existence in the previous target book (one-table probe, the table chokepoint)',
  'src/core/payroll/mode.ts': 'R-L37: probes for the one table payroll_promotions (L12) before reading the switch record; a missing table reads as no switch',
  'src/core/projects/projects.ts': 'one named non-payroll table probed for existence',
  'src/core/projects/team.ts': 'one named non-payroll table probed for existence',
  'src/core/sales/erasedName.ts': 'schema only: trigger SQL. Its search for an erased name does read every table, payroll too, and answers table, column and count; what it finds in payroll goes out in leftInPayroll, for hr.payroll only (PERSONNEL_FIELDS)',
  'src/core/sales/item.ts': 'one named non-payroll table probed for existence',
  'src/core/sales/itemBulk.ts': 'one named non-payroll table probed for existence',
  'src/core/sales/itemComponents.ts': 'one named non-payroll table probed for existence',
  'src/core/sales/mainUnitGuard.ts': 'one table of its own fixed list (sales, purchase, stock; none of payroll) probed for existence',
  'src/core/sales/priceLists.ts': 'one named non-payroll table probed for existence',
  'src/core/sync/publishReset.ts': 'one named non-payroll table probed for existence',
  'src/api/healthz.ts': 'a row count, no name',
  'src/core/store/sqlite-store.ts': 'a row count, no name',
};

const TABLES = payrollTables();
const FILES = sourceFiles();
const namesTable = (src) => TABLES.some((t) => new RegExp(`\\b${t}\\b`).test(src));

test('the payroll table list is derived from the payroll schema files (21 at the merge base)', () => {
  assert.ok(TABLES.length >= 21, `only ${TABLES.length} payroll tables found`);
  for (const t of ['payroll_handoff_exports', 'wage_journal_posts', 'payroll_advances', 'payroll_net_pay_items', 'payroll_absence_detail']) assert.ok(TABLES.includes(t), t);
  // Whole words, never a prefix: the verb and the entity kind do not name the table.
  assert.equal(namesTable("'payroll_advance_post'"), false);
  assert.equal(namesTable("entityKind: 'payroll_advance'"), false);
  assert.equal(namesTable('FROM payroll_advances WHERE'), true);
});

test('lint (a): the table list comes from every CREATE TABLE in src/, so a payroll table created elsewhere is caught (F7)', () => {
  const fake = {
    'src/core/store/migrations.ts': 'db.exec(`CREATE TABLE payroll_bonus_notes (id TEXT PRIMARY KEY)`); db.exec("create temp table "wage_scratch" (x)");',
    'src/core/payroll/extraSchema.ts': 'CREATE TABLE IF NOT EXISTS lohn_extra (id TEXT)',
    'src/core/sales/item.ts': 'CREATE TABLE IF NOT EXISTS item_note (id TEXT)',
  };
  const got = payrollTables(Object.keys(fake), (f) => fake[f]);
  assert.deepEqual(got, ['lohn_extra', 'payroll_bonus_notes', 'wage_scratch']);
  // The real list holds every table the payroll schema files create, and the two D296 detail tables.
  for (const t of ['wage_journal_reversal_detail', 'payroll_settlement_detail', 'wage_journal_post_detail']) assert.ok(TABLES.includes(t), t);
});

test('lint (a): outside the door, only the pinned files name a payroll table', () => {
  const found = FILES.filter((f) => !inDoor(f) && namesTable(read(f)));
  assert.deepEqual(found, Object.keys(PINNED_TABLE_NAMERS).sort(), 'a new file outside src/core/payroll/ names a payroll table: move the read into the payroll module, or pin it here with its reason (critic review)');
});

test('lint (a): outside the door, only the pinned files import from the payroll module', () => {
  const found = FILES.filter((f) => !inDoor(f) && /from '[./a-z]*\/payroll\/[A-Za-z]+\.js'/.test(read(f)));
  assert.deepEqual(found, Object.keys(PINNED_IMPORTERS).sort(), 'a new file outside src/core/payroll/ imports from it: pin it here with its reason (critic review)');
});

test('lint (a): the camt handoff is named once, in the bank import, and nowhere else outside the door', () => {
  const callers = FILES.filter((f) => !inDoor(f) && /\bclaimPayrollBatch\b/.test(read(f)));
  assert.deepEqual(callers, ['src/core/banking/camtReconcile.ts']);
  const calls = [...read('src/core/banking/camtReconcile.ts').matchAll(/claimPayrollBatch\(/g)].length;
  assert.equal(calls, 1, 'the bank import calls claimPayrollBatch exactly once');
});

test('lint (a): every reader of sqlite_master is pinned with its reason', () => {
  const found = FILES.filter((f) => /sqlite_master/.test(read(f)));
  assert.deepEqual(found, Object.keys(PINNED_SQLITE_MASTER).sort(), 'a new sqlite_master reader walks the schema past the name lint: pin it here with its reason (critic review)');
});
