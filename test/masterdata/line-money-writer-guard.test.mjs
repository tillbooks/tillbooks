// @ts-nocheck
/**
 * D00 G1 re-cut (19.12.2026, `docs/planning/critics/g1-recut-design-1912.md`, v2 points 1 and 2): ONE WRITER FOR
 * EVERY MONEY AND STAMP COLUMN OF A SALES LINE.
 *
 * Three code critics failed G1 on one class: a price written into a line by a path the guard did not see. Each fix
 * listed writers by grep, and each round found one more. This guard does not list writers: it lists COLUMNS, read
 * from the live schema per table, and walks every `.ts` under `src/` for any INSERT, `INSERT ... SELECT`, REPLACE or
 * UPDATE of `document_line` or `so_line` that touches one of them. Any such write outside
 * `src/core/sales/lineWriter.ts` fails here, so a fourth path cannot exist unnoticed.
 *
 *  - The columns per table: the line's quantity, its unit price(s), its total and its unit stamp. They are taken from
 *    the schema by name, and the test pins the set it found, so a renamed or added money column is seen.
 *  - A write whose table name is built at run time (`INSERT INTO "${table}"`) is named below with its reason, or the
 *    walk fails. The one dynamic writer that reaches the line tables is the backup restore and import
 *    (`portability.ts`): it copies whole rows, stamps included, and the last test proves every restored line passes
 *    `assertLineStamp`.
 *
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { assertLineStamp } from '../../dist/core/sales/lineWriter.js';
import { createBackup, restoreBackup as restoreBackupUntyped, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { FAMILY_DEFS, STATUS_FAMILIES } from '../../dist/core/customization/process/statusFamilies.js';
import { book } from '../sales/so-w0-support.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WRITER = 'src/core/sales/lineWriter.ts';
const LINE_TABLES = ['document_line', 'so_line'];

/** The money and stamp columns of a line table: quantity, unit price(s), total, the unit stamp, and what was agreed (US-A10.32). */
const MONEY_OR_STAMP = /^(qty|quantity_milli|unit_price_[a-z_]+|line_total_[a-z_]+|agreed_price_minor|agreed_unit(_num|_den)?|unit|unit_num|unit_den|stamp_unit)$/;

function guardedColumns() {
  const store = new SqliteStore({ clock: fixedClock('2026-07-16T00:00:00.000Z') });
  const out = {};
  for (const table of LINE_TABLES) {
    const cols = store.db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
    out[table] = new Set(cols.filter((c) => MONEY_OR_STAMP.test(c)));
  }
  return out;
}

/**
 * Every write whose table name is built at run time, by file, with why it may stand. A new one fails the walk until it
 * is named here, so a dynamic writer cannot reach a line table unseen.
 */
const DYNAMIC_WRITERS = {
  'src/core/setup/companyTrace.ts': 'the traced writer of the company facts: UPDATE of the workspace row alone, its columns from a fixed list (CompanyColumn): never a line table.',
  'src/core/store/migrations.ts': 'the rebuild of Lohn L4: copies two payout tables of payroll into their rebuilt selves, row for row: never a line table.',
  'src/core/payroll/inhouse/versions.ts': 'Lohn L3, L4: INSERT of a row into person_pay, insurers, years, ytd, the run drafts or the runs of the payroll realm (payroll_ tables): never a line table.',
  'src/core/payroll/inhouse/schema.ts': 'Lohn L6: `renewPersonPay` copies the pay data of a person into its rebuilt table (payroll_ realm), row for row: never a line table.',
  'src/core/payroll/inhouse/shadowStore.ts': 'Lohn L2: writes only the workspace\'s own payroll file (its audit chain, its idempotency memo and the restored copy of its tables), which holds no sales line table: never the book.',
  'src/core/payroll/inhouse/statutory.ts': 'Lohn L2: INSERT into the statutory_values table of the payroll realm (a payroll_ table): never a line table.',
  'src/core/payroll/inhouse/wagetypes.ts': 'Lohn L2: INSERT into the wagetypes table of the payroll realm (a payroll_ table): never a line table.',
  'src/core/data/portability.ts':
    'THE LINE EXCEPTION: the backup restore and import copy every schema column of a row as it was stored, the unit stamp with its price, so a restored line is the line that was backed up; proved below (every restored line passes assertLineStamp).',
  'src/core/setup/companyTrace.ts': 'the traced columns of the company\'s own profile (`UPDATE workspace SET`, the column names from the closed list in that file): never a line table.',
  'src/core/sales/priceRowStore.ts': 'price_list_item / price_list_group_price approval columns only (close request, status): never a line table.',
  'src/core/instance/carry.ts': 'M01 critic L1: an env_copy rebuild carries the target\'s own INSTANCE_TABLES rows (instance_setting, instance_setting_change, instance_idempotency, instance_role, instance_role_assignment, instance_role_change) into the fresh file: never a line table.',
  'src/core/access/contentAuthor.ts': 'G04 item 18: stamps who wrote what an automation rule or a Serie does (the one column content_by of automation_rule or recurring_schedule): never a line table.',
  'src/core/sales/contactMerge.ts': 'repoints contact reference columns (CONTACT_REF_CLASSES) to the surviving contact: a contact id, never a money or stamp column.',
  'src/core/sales/customerStandingErase.ts': 'an erasure takes typed words out of one text cell: columns from textColumnsOf (text columns that can hold a sentence), never a money or stamp column.',
  'src/core/sales/erasedName.ts': 'an erasure takes the name out of the customer\'s own records: tables and text columns from the closed list OWN_WORDS in that file (titles, names, references, remarks), never a line table, a money or a stamp column.',
  'src/core/agent/trace.ts': 'redacts personal tokens in registered text columns of the trace tables: never a money or stamp column.',
  'src/core/landscape/maskShape.ts': 'masks text values of a RESTORED COPY (landscape), never the live book; a unit column is an enum and is kept (maskShape ENUM pattern).',
  'src/core/landscape/secrets.ts': 'neutralises secret columns of a restored copy (landscape): never a money or stamp column.',
  'src/core/customization/process/statusDoor.ts':
    'K6, the one status door: its one UPDATE is `${def.table}` of a document FAMILY (FAMILY_DEFS, a header table, never document_line or so_line), and its SET list is `status` plus the columns in that family\'s closed list; pinned below (no family names a line table, no family column is a line money or stamp column).',
  'src/core/landscape/sanitize.ts':
    'a restored copy (landscape) only: masks PII text, and the opt-in amount scale multiplies EVERY money column by one factor, so a line price and its total scale together and the unit stamp is untouched.',
};

function tsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** The assignment targets of an UPDATE's SET clause: split at top-level commas, the name left of each `=`. */
function assignedColumns(setClause) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of setClause) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts
    .map((p) => /^\s*(?:\w+\.)?"?(\w+)"?\s*=/.exec(p)?.[1])
    .filter((c) => typeof c === 'string');
}

const INSERT = /(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+"?(document_line|so_line)"?(?![\w])/g;
const UPDATE = /UPDATE\s+(?:OR\s+\w+\s+)?"?(document_line|so_line)"?(?:\s+(?:AS\s+)?\w+)?\s+SET\s+([\s\S]*?)(?=\bWHERE\b|\bRETURNING\b|\bFROM\b|;|`|'\s*[,)]|$)/g;
const DYNAMIC = /(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE)\s+"?\$\{/g;

/** The walk itself, over a map of `relative path -> source text`; exported shape for the mutants. */
export function walk(files, columns) {
  const outside = [];
  const dynamic = [];
  let inWriter = 0;
  for (const [rel, text] of files) {
    for (const m of text.matchAll(INSERT)) {
      if (rel === WRITER) inWriter += 1;
      else outside.push(`${rel}: INSERT INTO ${m[1]} (every insert writes the line's money columns)`);
    }
    for (const m of text.matchAll(UPDATE)) {
      const hit = assignedColumns(m[2]).filter((c) => columns[m[1]].has(c));
      if (hit.length === 0) continue;
      if (rel === WRITER) inWriter += 1;
      else outside.push(`${rel}: UPDATE ${m[1]} SET ${hit.join(', ')}`);
    }
    if (rel !== WRITER && text.match(DYNAMIC) !== null && DYNAMIC_WRITERS[rel] === undefined) dynamic.push(rel);
  }
  return { outside, dynamic, inWriter };
}

function sourceFiles() {
  return tsFiles(join(ROOT, 'src')).map((f) => [relative(ROOT, f), readFileSync(f, 'utf8')]);
}

test('the guarded columns are read from the schema, per table', () => {
  const cols = guardedColumns();
  assert.deepEqual([...cols.document_line].sort(), ['agreed_price_minor', 'agreed_unit', 'agreed_unit_den', 'agreed_unit_num', 'line_total_minor', 'quantity_milli', 'unit', 'unit_den', 'unit_num', 'unit_price_minor']);
  assert.deepEqual([...cols.so_line].sort(), ['qty', 'stamp_unit', 'unit_den', 'unit_num', 'unit_price_base_rappen', 'unit_price_rappen']);
});

test('source walk: every INSERT, and every UPDATE of a money or stamp column, of a sales line is in the one line writer', () => {
  const { outside, dynamic, inWriter } = walk(sourceFiles(), guardedColumns());
  assert.deepEqual(outside, [], 'write sales line money and stamp columns only through src/core/sales/lineWriter.ts');
  assert.deepEqual(dynamic, [], 'a write with a run-time table name must be named in DYNAMIC_WRITERS with its reason');
  assert.ok(inWriter >= 6, `the writer holds the inserts and the price, quantity and stamp updates (found ${inWriter})`);
});

test('the walk catches what three critics found: a price UPDATE, an so_line qty UPDATE, a template-string INSERT ... SELECT', () => {
  const columns = guardedColumns();
  const probe = (text) => walk([['src/core/sales/probe.ts', text]], columns).outside;
  assert.equal(probe("db.prepare('UPDATE document_line SET unit_price_minor = ?, filled_price_minor = ? WHERE id = ?')").length, 1);
  assert.equal(probe("db.prepare('UPDATE so_line SET qty = ? WHERE workspace_id = ? AND id = ?')").length, 1);
  assert.equal(probe("db.prepare('UPDATE so_line SET closed_qty = closed_qty + (qty - ?), qty = ?, backorder_qty = 0 WHERE id = ?')").length, 1);
  assert.equal(probe('db.prepare(`INSERT INTO document_line (id, unit_price_minor) SELECT id, unit_price_minor FROM x`)').length, 1);
  assert.equal(probe("db.prepare('UPDATE document_line SET unit_num = ?, unit_den = ? WHERE id = ?')").length, 1);
  // Reading a guarded column on the right-hand side is not a write of it.
  assert.equal(probe("db.prepare('UPDATE so_line SET delivered_qty = qty, backorder_qty = MAX(0, MIN(backorder_qty, qty - ?)) WHERE id = ?')").length, 0);
  assert.equal(probe("db.prepare('UPDATE document_line SET tax_code = ?, filled_tax_code = ? WHERE id = ?')").length, 0);
  // A new dynamic writer is not named: it fails.
  assert.deepEqual(walk([['src/core/x/new.ts', 'db.prepare(`UPDATE ${t} SET a = ?`)']], columns).dynamic, ['src/core/x/new.ts']);
});

test('the status door exception: the door can only write a family header table, never a line money or stamp column', () => {
  const tables = STATUS_FAMILIES.map((f) => FAMILY_DEFS[f].table);
  for (const t of LINE_TABLES) assert.equal(tables.includes(t), false, `${t} is no status family table`);
  for (const f of STATUS_FAMILIES) {
    const cols = FAMILY_DEFS[f].columns.filter((c) => MONEY_OR_STAMP.test(c));
    assert.deepEqual(cols, [], `the ${f} family may set no line money or stamp column with a move`);
  }
  // Its only run-time-table write is the one family UPDATE (the census in test/customization pins its shape).
  const src = readFileSync(join(ROOT, 'src/core/customization/process/statusDoor.ts'), 'utf8');
  assert.equal([...src.matchAll(DYNAMIC)].length, 1, 'one dynamic write in the door');
  assert.match(src, /UPDATE \$\{def\.table\} SET \$\{sets\.join/);
});

test('the restore exception: every restored line carries its stamp and passes assertLineStamp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-g1-restore-'));
  try {
    const w = book({ name: 'Rückspiel Handel GmbH' });
    const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
    set('items.units', 'on');
    const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
    w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
    w.must('create_document', {
      type: 'invoice',
      contactId: w.contactId,
      currency: 'CHF',
      lines: [
        { itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true },
        { itemId, quantityMilli: 3000, fillFromItem: true },
        { description: 'Beratung', quantityMilli: 1000, unit: 'Std', unitPriceMinor: 15000, taxCode: 'UST81' },
      ],
      idempotencyKey: 'd',
    });
    // The box factor changes after the line was written: the restored line must keep the factor it was written with.
    w.must('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: 'f' });
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ctx.ids, actor: 'studio', backupDir: join(dir, 'b') };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'g1-backup' });
    assert.equal(backup.ok, true, JSON.stringify(backup).slice(0, 300));
    const restored = restoreBackupUntyped({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(restored.ok, true, JSON.stringify(restored).slice(0, 300));
    const ctx = makeContext(w.store, { workspaceId: restored.workspaceId, actor: 'studio', clock: w.ctx.clock, ids: w.ctx.ids });
    const read = (ws) =>
      w.store.db
        .prepare('SELECT item_id AS itemId, unit, unit_num AS unitNum, unit_den AS unitDen, unit_price_minor AS price FROM document_line WHERE workspace_id = ? ORDER BY position')
        .all(ws)
        .map((r) => ({ ...r }));
    const lines = read(restored.workspaceId);
    assert.ok(lines.length >= 3, `restored lines: ${JSON.stringify(lines)}`);
    assert.deepEqual(lines.map(({ itemId: _i, ...rest }) => rest), read(w.workspaceId).map(({ itemId: _i, ...rest }) => rest));
    assert.equal(lines[0].unitNum, 12, 'the restored box line keeps the factor it was written with');
    for (const line of lines) assert.doesNotThrow(() => assertLineStamp(ctx, line, 'restore'), JSON.stringify(line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
