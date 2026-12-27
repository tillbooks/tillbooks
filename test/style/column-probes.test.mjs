// @ts-nocheck
/**
 * THE COLUMN PROBE GUARD (item benchmark S1 and S4, 22.12.2026).
 *
 * Some engine code asks "does this column exist?" and switches a rule off when it does not. That is sound while a
 * capability is on its way, and it hides a defect for good when the column was built under another name: segment
 * price lists waited for `contact.segment` while contacts carried `segments`, so they priced nobody for months, with
 * every test green. This test lists every probe in `src/` and holds each column it waits for against the schema of a
 * fresh book. A column no schema creates is a failure, unless it stands in WAITING with the reason and what it costs.
 *
 * It fails closed on a FILE: one that reads `table_info` and is not classified below fails, so its first probe is
 * looked at. WHAT IT DOES NOT SEE: a second probe added to a file that is already classified, when its column is no
 * literal `columnExists(ctx, 'table', 'column')` call (name it in NAMED by hand), and a probe that reads the columns
 * another way (`columns()` of a statement, a `try` around a SELECT). A green run says the known
 * probes wait for columns that exist, not that no rule waits for one that never comes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Columns a probe waits for that no schema creates: why it may wait, and what stays off meanwhile. */
const WAITING = {
  'contact.vat_treatment':
    'OPEN, item benchmark S4: the VAT rule for customers abroad of a Serie and a Mandat reads this column of C00, which is not built, so every customer reads as domestic. It needs a decision on the field first, not a rename.',
  'item.weight_grams': 'D00 US-D00.11 (item measures) is not built. Fail closed: a landed cost by weight is refused missing_measure unless the call states the weight.',
  'item.length_mm': 'as item.weight_grams, for a landed cost by volume.',
  'item.width_mm': 'as item.weight_grams, for a landed cost by volume.',
  'item.height_mm': 'as item.weight_grams, for a landed cost by volume.',
  'workspace.qr_iban': 'a migration reads the column an OLD book still has, to move it away; a fresh book never has it.',
};

/** Probes whose column the scan cannot read off the call: named here by hand, per file. */
const NAMED = {
  'src/core/vat/generatedLineTax.ts': ['contact.vat_treatment'],
  'src/core/procurement/landed_cost.ts': ['item.weight_grams', 'item.length_mm', 'item.width_mm', 'item.height_mm'],
  'src/core/procurement/threeWayMatch.ts': ['goods_receipt_doc_line.tax_code'],
  'src/core/files/retainedRunRepair.ts': ['stored_file.retention_statutory_until', 'stored_file.linked_by', 'stored_file.linked_by_seat'],
  'src/core/projects/team.ts': ['time_project_rate_basis.project_id'],
  // The books of a backup: a table or a column an older one lacks gives the agent no right to switch off.
  'src/core/data/restoredPowers.ts': [
    'workspace_setting.key', 'workspace_setting.value_json', 'automation_rule.enabled', 'automation_rule.archived', 'automation_rule.created_by',
    'rule_autobook_grant.suspended_at', 'rule_autobook_grant.revoked_at', 'bank_standard.superseded_at', 'agent_dial.capability', 'agent_dial.level',
    'contact.ledger_grounding_enabled', 'contact.merged_into_id', 'restored_agent_power.settled_at', 'bank_standard.replaces_id',
    'recurring_schedule.auto_issue', 'recurring_schedule.status', 'recurring_schedule.created_by', 'vorlage_schedule.mode', 'vorlage_schedule.status', 'vorlage_schedule.series_id', 'vorlage_schedule.set_by',
  ],
  'src/core/accounts/costCenters.ts': [
    'bill_series.cost_center_id', 'employee.default_cost_center_id', 'asset.cost_center_id', 'asset_category.default_cost_center_id',
    'cash_register.cost_center_id', 'project.cost_center_id',
  ],
};

/** Files whose probes are literal calls `columnExists(ctx, 'table', 'column')`: the scan reads them itself. */
const LITERAL = ['src/core/ledger/projectLine.ts', 'src/core/billing/timeBilling.ts', 'src/core/sales/itemStats.ts', 'src/core/accounts/costCenters.ts', 'src/core/store/migrations.ts'];

/** Files that read `table_info` for every column there is, and wait for none. */
const EVERY_COLUMN = {
  'src/api/book-adopt.ts': 'refuses a file that lacks a required column',
  'src/core/access/accessGate.ts': 'guards every column of a table',
  'src/core/accounts/holders.ts': 'searches every column for an account',
  'src/core/assets/corrections.ts': 'copies every column of an asset',
  'src/core/customization/fields.ts': 'refuses a custom field named like a column',
  'src/core/customization/package/looks.ts': 'finds every table with an id, to keep a view or rule that names a record out of a package',
  'src/core/data/portability.ts': 'exports and restores every column',
  'src/core/data/rowCompare.ts': 'compares every column both books have',
  'src/core/files/files.ts': 'finds the tables that name a workspace',
  'src/core/fx/correctRate.ts': 'finds every column that states a currency',
  'src/core/instance/carry.ts': 'copies the columns both books have',
  'src/core/landscape/maskShape.ts': 'masks every column',
  'src/core/landscape/sanitize.ts': 'masks every column',
  'src/core/landscape/secrets.ts': 'finds secret columns by their name',
  'src/core/migration/testmandant.ts': 'copies every column',
  'src/core/onboarding/emptyBankAccount.ts': 'finds every table that names a Bankkonto',
  'src/core/payroll/inhouse/schema.ts': 'adds the columns a payroll table from before lacks',
  'src/core/projects/phases.ts': 'finds every column that names a phase',
  'src/core/projects/projects.ts': 'finds every column that names a project',
  'src/core/sales/itemHistoryLedger.ts': 'records a change of every column of an item',
  'src/core/store/schemaShape.ts': 'reads the whole shape',
  'src/core/store/sqlite-store.ts': 'adds the columns a book lacks',
  'src/core/sales/erasedName.ts': 'searches every text column for the name of an erased person',
  'src/core/sales/typedWordsColumns.ts': 'searches every text column for a sentence',
};

const isComment = (line) => /^\s*(\*|\/\/|\/\*)/.test(line);

function scan() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(join(ROOT, 'src'));
  const reads = new Set();
  const literal = [];
  for (const f of files) {
    const rel = relative(ROOT, f);
    const text = readFileSync(f, 'utf8');
    if (text.split('\n').some((l) => l.includes('table_info') && !isComment(l))) reads.add(rel);
    for (const m of text.matchAll(/\b\w*(?:[cC]olumnExists|[hH]asColumn|\bhas)\(\s*[\w.]+\s*,\s*'(\w+)'\s*,\s*'(\w+)'\s*\)/g)) literal.push({ file: rel, column: `${m[1]}.${m[2]}` });
  }
  return { reads, literal };
}

test('every file that reads table_info is classified, and every classification is still true', () => {
  const { reads } = scan();
  const known = new Set([...Object.keys(NAMED), ...LITERAL, ...Object.keys(EVERY_COLUMN)]);
  assert.deepEqual([...reads].filter((f) => !known.has(f)).sort(), [], 'a new column probe: name its columns in NAMED, or say in EVERY_COLUMN that it waits for none');
  assert.deepEqual([...known].filter((f) => !reads.has(f)).sort(), [], 'these no longer read table_info: remove the entry');
});

test('every column a probe waits for exists in a fresh book, or stands in WAITING with its reason', () => {
  const store = new SqliteStore({ clock: fixedClock('2026-07-16T00:00:00.000Z') });
  const exists = (column) => {
    const [table, name] = column.split('.');
    return store.db.pragma(`table_info("${table}")`).some((c) => c.name === name);
  };
  const { literal } = scan();
  assert.ok(literal.length >= 10, 'the scan finds the literal probes');
  const probes = [...literal, ...Object.entries(NAMED).flatMap(([file, columns]) => columns.map((column) => ({ file, column })))];
  const missing = probes.filter((p) => !exists(p.column) && WAITING[p.column] === undefined);
  assert.deepEqual(missing, [], 'this rule waits for a column nobody creates: is it stored under another name?');
  const asked = new Set(probes.map((p) => p.column));
  assert.deepEqual(Object.keys(WAITING).filter((c) => !asked.has(c) || exists(c)), [], 'a WAITING entry nobody probes any more, or whose column exists now: remove it');
});
