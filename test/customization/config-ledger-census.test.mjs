// @ts-check
/**
 * G24 K1 (US-G24.3, §7 "one ledger writer"): THE WRITER CENSUS of the configuration ledger.
 *
 * Every statement in `src/` that writes a configuration table (a setting, a form layout, a custom field definition,
 * a saved view, an automation rule, a document template, a Textbaustein) is counted per file, and every file that
 * holds one is pinned here: either it calls the ledger's chokepoint `recordConfigChange` (LEDGERED), or it is an
 * exemption with its reason (a system write that keeps today's behaviour, a seed, a run stamp), or it is OWED with
 * the slice that closes it. A new file that writes one of these tables fails here until someone decides which; a new
 * write statement in a pinned file fails here because its count moved, so the person adding it has to look.
 *
 * The census is the enumeration; the behavioural proof that each writer really appends one row per change, and none
 * on a replay, is `config-ledger.test.mjs` (enumeration alone has failed before; the chokepoint is what holds).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const TABLES = ['workspace_setting', 'form_layout', 'custom_field_def', 'saved_view', 'automation_rule', 'document_template', 'dispatch_texts'];
const WRITE = new RegExp(`\\b(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|UPDATE|DELETE\\s+FROM|REPLACE\\s+INTO)\\s+(${TABLES.join('|')})\\b`, 'g');

/** @type {Record<string, { writes: number, how: 'ledgered' | 'via' | 'exempt' | 'owed', reason: string }>} */
const CENSUS = {
  'src/core/settings/settings.ts': { writes: 2, how: 'ledgered', reason: 'applyChange: every settings_set, settings_reset, package and revert write' },
  'src/core/access/accessWrite.ts': {
    writes: 2,
    how: 'via',
    reason: 'the access.* keys: applyAccessChange kind setting, called only from applyChange (asserted below), which records the row',
  },
  'src/core/customization/forms/layouts.ts': { writes: 2, how: 'ledgered', reason: 'writeFormLayout: forms_set, forms_reset, the package, the revert' },
  'src/core/customization/fields.ts': { writes: 5, how: 'ledgered', reason: 'defineField, confirmField, archiveField, restoreFieldFlags' },
  'src/core/customization/views.ts': { writes: 4, how: 'ledgered', reason: 'the saved-view CRUD (shared views; a personal view is a preference)' },
  'src/core/automation/rules.ts': { writes: 5, how: 'ledgered', reason: 'the automation rule CRUD' },
  'src/core/customization/documentTemplates.ts': { writes: 5, how: 'ledgered', reason: 'the document template CRUD' },
  'src/core/customization/dispatch.ts': {
    writes: 3,
    how: 'owed',
    reason: 'the Textbausteine (G05 dispatch texts): template texts outside K1 file ownership; they join the ledger with the K2 templates layer',
  },
  'src/core/store/migrations.ts': { writes: 5, how: 'exempt', reason: 'U3 pins, the scheduler role pin of rules that wait after the update, and the denylist disable at a migration: a system write, no configuration act' },
  'src/core/settings/pin.ts': { writes: 3, how: 'exempt', reason: 'the U3 pin and the retired-key successor move at an upgrade: a system write' },
  'src/core/procurement/threeWayMatch.ts': { writes: 1, how: 'exempt', reason: 'a U3 pin of today\'s match behaviour: a system write' },
  'src/core/procurement/receipt.ts': { writes: 2, how: 'exempt', reason: 'U3 pins of today\'s receipt behaviour: a system write' },
  'src/core/purchase/poD236Migrate.ts': { writes: 1, how: 'exempt', reason: 'the D236 U3 pin: a system write' },
  'src/core/checklists/autostart.ts': { writes: 1, how: 'exempt', reason: 'the two seeded checklist rules: a seed, US-G24.39 (none for a seed)' },
  'src/core/data/restoredPowers.ts': { writes: 3, how: 'exempt', reason: 'a restore lands the rights of the agent off in the new company: part of the restore, which records each setting (recordReplacedSettings in portability.ts); a person switches one on through its own ledgered verb' },
  'src/core/access/contentAuthor.ts': { writes: 1, how: 'exempt', reason: 'marks a rule a package brought as imported, inside the import that writes and records the rule (looks.ts)' },
  'src/core/automation/fire.ts': { writes: 1, how: 'exempt', reason: 'the day a cadence served (last_served), kept with the run it claims: runtime bookkeeping, not configuration' },
  'src/core/automation/tick.ts': { writes: 1, how: 'exempt', reason: 'a rule\'s run stamp last_fired_at: runtime bookkeeping, not configuration' },
};

/**
 * @param {string} dir
 * @returns {string[]}
 */
function tsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * Comments stripped, so a note that names a table is not a write.
 * @param {string} text
 */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const FOUND = (() => {
  /** @type {Record<string, number>} */
  const found = {};
  for (const file of tsFiles(join(ROOT, 'src'))) {
    const n = [...code(readFileSync(file, 'utf8')).matchAll(WRITE)].length;
    if (n > 0) found[relative(ROOT, file)] = n;
  }
  return found;
})();

test('every file that writes a configuration table is in the census, with its exact number of write statements', () => {
  const unknown = Object.keys(FOUND).filter((f) => CENSUS[f] === undefined);
  assert.deepEqual(unknown, [], 'a new configuration writer: call recordConfigChange (package/ledger.ts) or declare why not here');
  /** @type {string[]} */
  const moved = [];
  for (const [file, entry] of Object.entries(CENSUS)) {
    if ((FOUND[file] ?? 0) !== entry.writes) moved.push(`${file}: ${FOUND[file] ?? 0} write statements, census says ${entry.writes}`);
  }
  assert.deepEqual(moved, [], 'a write statement was added or removed: check it reaches the ledger, then move the count');
});

/**
 * S2 (ERP-ERRORS-2312): the statements that name `workspace` literally as the table they write, where the company's own
 * IBAN, name, UID, VAT method and currency live. One writer, `writeCompanyFacts`, traces them; the others change no such fact
 * of an existing book. A computed table name (`UPDATE "${table}"`) is not seen here.
 * @type {Record<string, { writes: number, reason: string }>}
 */
const WORKSPACE_ROW = {
  'src/core/setup/companyTrace.ts': { writes: 1, reason: 'writeCompanyFacts: the one writer of the company facts, traced' },
  'src/core/setup/workspace.ts': { writes: 2, reason: 'the INSERT that mints the book (no change of anything) and the archived flag (its own audit line)' },
  'src/core/store/migrations.ts': { writes: 1, reason: 'generation 2 renames the IBAN column: a system write, same value' },
  'src/core/data/portability.ts': { writes: 1, reason: 'the restore fills the row of a newly minted book from the backup; the ledger rows travel with it' },
  'src/core/landscape/copy.ts': { writes: 1, reason: 'the DELETE of a refreshed copy in the file being built, never in the book itself' },
  'src/core/onboarding/demo.ts': { writes: 1, reason: 'kind and is_demo of a demo book' },
  'src/core/migration/testmandant.ts': { writes: 3, reason: 'kind and promoted_at of a trial book, and the DELETE of a discarded one' },
};

test('S2: the company facts on the workspace row have one writer, and it traces them', () => {
  /** @type {Record<string, number>} */
  const found = {};
  for (const file of tsFiles(join(ROOT, 'src'))) {
    const n = [...code(readFileSync(file, 'utf8')).matchAll(/\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["`[]?workspace\b/g)].length;
    if (n > 0) found[relative(ROOT, file)] = n;
  }
  assert.deepEqual(
    found,
    Object.fromEntries(Object.entries(WORKSPACE_ROW).map(([file, e]) => [file, e.writes])),
    'a write of the workspace row was added or moved: a company fact goes through writeCompanyFacts (setup/companyTrace.ts)',
  );
  assert.match(code(readFileSync(join(ROOT, 'src/core/setup/companyTrace.ts'), 'utf8')), /recordConfigChange\(/);
});

test('every ledgered writer calls the chokepoint, and the access writer is reached only through applyChange', () => {
  for (const [file, entry] of Object.entries(CENSUS)) {
    if (entry.how !== 'ledgered') continue;
    assert.match(code(readFileSync(join(ROOT, file), 'utf8')), /recordConfigChange\(/, `${file} must call recordConfigChange`);
  }
  // The access writer's setting case is called from settings.ts alone.
  /** @type {string[]} */
  const callers = [];
  for (const file of tsFiles(join(ROOT, 'src'))) {
    if (/applyAccessChange\([^)]*kind:\s*'setting'/.test(code(readFileSync(file, 'utf8')))) callers.push(relative(ROOT, file));
  }
  assert.deepEqual(callers, ['src/core/settings/settings.ts']);
});

test('the ledger table itself is written by the chokepoint alone', () => {
  /** @type {string[]} */
  const writers = [];
  for (const file of tsFiles(join(ROOT, 'src'))) {
    if (/\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+config_change\b/.test(code(readFileSync(file, 'utf8')))) writers.push(relative(ROOT, file));
  }
  // The sanitizer masks the company's name, address, IBAN and numbers in a COPY of a book, never in the book itself (S2).
  assert.deepEqual(writers, ['src/core/customization/package/ledger.ts', 'src/core/landscape/sanitize.ts']);
});
