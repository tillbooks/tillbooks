// A journal line belongs to its ENTRY's workspace (docs/planning/2026-12-26-backup-journal-line-scope.md).
// Invented data only. The planted rows are written by hand: no verb writes a line whose entry and
// account are of two workspaces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from '../api/conformance-contract.mjs';
import { BETWEEN_COMPANIES_TABLES, OWNER_PARENT, workspaceRowsWhere } from '../../dist/core/data/portability.js';

function scopedTables(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const direct = new Set(names.filter((t) => db.pragma(`table_info("${t}")`).some((c) => c.name === 'workspace_id')));
  return { names, direct };
}

test('a table without workspace_id that has two NOT NULL parents in a workspace names the parent that owns it', () => {
  const { deps } = fixture();
  const db = deps.store.db;
  const { names, direct } = scopedTables(db);
  const inScope = (t) => t === 'workspace' || direct.has(t) || workspaceRowsWhere(db, t, 'x').clause !== '1 = 0';
  const found = [];
  for (const t of names) {
    // What stands between two companies belongs to neither and is in no backup (`test/konzern/ic-outbox.test.mjs`).
    if (direct.has(t) || BETWEEN_COMPANIES_TABLES.has(t)) continue;
    const notNull = new Set(db.pragma(`table_info("${t}")`).filter((c) => c.notnull === 1).map((c) => c.name));
    const parents = db.pragma(`foreign_key_list("${t}")`).filter((f) => f.table !== t && notNull.has(f.from) && inScope(f.table));
    if (parents.length > 1) {
      found.push(t);
      assert.ok(OWNER_PARENT[t] !== undefined, `${t} has ${parents.length} NOT NULL parents in a workspace and no owner in OWNER_PARENT`);
      assert.ok(parents.some((f) => f.from === OWNER_PARENT[t]), `${t}: the owner ${OWNER_PARENT[t]} is one of its foreign keys`);
    }
  }
  assert.deepEqual(found, ['journal_line']);
  assert.deepEqual(Object.keys(OWNER_PARENT), found, 'no owner entry for a table that needs none');
});

test('journal_line is scoped through entry_id', () => {
  const { deps } = fixture();
  const where = workspaceRowsWhere(deps.store.db, 'journal_line', 'w');
  assert.match(where.clause, /^"entry_id" IN \(SELECT "id" FROM "journal_entry" WHERE "workspace_id" = \?\)$/);
  assert.deepEqual(where.params, ['w']);
});

// --- planted rows, through the real verbs -------------------------------------------------------
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';

const AT = '2026-07-19T00:00:00.000Z';
let n = 0;
const key = () => `sop-${++n}`;
const run = (deps, verb, input) => getAction(verb).run({ ...deps, actor: 'studio' }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
}
const everything = (db) =>
  Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())]));

/** Two companies in one book, each with a draft entry of two lines on its own accounts. */
function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'till-sop-'));
  const store = new SqliteStore({ clock: fixedClock(AT) });
  try {
    const db = store.db;
    const deps = { store, clock: fixedClock(AT), ids: systemIdGen, backupDir: join(dir, 'backups'), supportDir: join(dir, 'support'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
    const line = (id, entry, account, debit, credit) =>
      db.prepare("INSERT INTO journal_line (id, entry_id, account_id, debit_minor, credit_minor, currency, base_debit_minor, base_credit_minor) VALUES (?, ?, ?, ?, ?, 'CHF', ?, ?)").run(id, entry, account, debit, credit, debit, credit);
    const company = (name, tag) => {
      const { workspaceId } = must(run(deps, 'create_workspace', { name, idempotencyKey: key() }), name);
      const accounts = db.prepare('SELECT id FROM account WHERE workspace_id = ? ORDER BY number LIMIT 2').all(workspaceId).map((r) => r.id);
      assert.equal(accounts.length, 2, 'control: the new company has accounts');
      const entry = `je_${tag}_draft`;
      db.prepare("INSERT INTO journal_entry (id, workspace_id, date, status, source, created_at) VALUES (?, ?, '2026-03-01', 'draft', 'manual', ?)").run(entry, workspaceId, AT);
      line(`jl_${tag}_1`, entry, accounts[0], 12_300, 0);
      line(`jl_${tag}_2`, entry, accounts[1], 0, 12_300);
      return { ws: workspaceId, entry, accounts };
    };
    const a = company('Muster Garten GmbH', 'a');
    const b = company('Beispiel Velo AG', 'b');
    const backup = (ws) => must(run(deps, 'create_backup', { workspaceId: ws, idempotencyKey: key() }), 'backup').artifactRef;
    const linesIn = (bundle) => {
      const snap = new Database(join(bundle, 'data.sqlite'), { readonly: true });
      try {
        return snap.prepare('SELECT id FROM journal_line ORDER BY id').all().map((r) => r.id);
      } finally {
        snap.close();
      }
    };
    const restore = (bundle) => run(deps, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${++n}`, confirmed: true, idempotencyKey: key() });
    return fn({ deps, db, a, b, backup, linesIn, restore, line });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('control: an untouched book backs up each company with its own lines and nothing else', () =>
  world(({ a, b, backup, linesIn }) => {
    assert.deepEqual(linesIn(backup(a.ws)), ['jl_a_1', 'jl_a_2']);
    assert.deepEqual(linesIn(backup(b.ws)), ['jl_b_1', 'jl_b_2']);
  }));

test("§H-TENANT a line on the other company's entry that names an account here is not in this company's backup or export", () =>
  world(({ deps, a, b, backup, linesIn, line }) => {
    line('jl_planted', b.entry, a.accounts[0], 77_700, 0);
    assert.deepEqual(linesIn(backup(a.ws)), ['jl_a_1', 'jl_a_2'], "A's backup holds A's lines only");
    const exported = must(run(deps, 'export_workspace', { workspaceId: a.ws, idempotencyKey: key() }), 'export').artifactRef;
    const file = join(exported, 'journal_line.jsonl');
    assert.ok(existsSync(file), 'control: the export wrote its journal lines');
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes('jl_a_1'), 'control: the export holds A\'s own line');
    assert.ok(!text.includes('jl_planted') && !text.includes('77700'), "the other company's line and its amount are not in A's export");
  }));

test('an entry keeps every line of its own in the backup, so the file foots as the book does', () =>
  world(({ a, b, backup, linesIn, line }) => {
    line('jl_planted', b.entry, a.accounts[0], 77_700, 0);
    assert.deepEqual(linesIn(backup(b.ws)), ['jl_b_1', 'jl_b_2', 'jl_planted'], "B's backup holds all three lines of B's entry");
  }));

test('a backup whose line names an account of another company is refused at the restore, never restored short', () =>
  world(({ db, a, b, backup, restore, line }) => {
    line('jl_planted', b.entry, a.accounts[0], 77_700, 0);
    const bundle = backup(b.ws);
    const before = everything(db);
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason, r.table, r.column], [false, 'foreign_reference', 'journal_line', 'account_id'], JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes(a.ws) && !JSON.stringify(r).includes(a.accounts[0]), 'the refusal names nothing of the other company');
    assert.deepEqual(Object.keys(before).filter((t) => before[t] !== everything(db)[t]), [], 'nothing changed');
  }));

test('a restore of an untouched backup brings every line back', () =>
  world(({ db, a, backup, restore }) => {
    const r = must(restore(backup(a.ws)), 'restore');
    const lines = db.prepare('SELECT l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY d').all(r.workspaceId);
    assert.deepEqual(lines, [{ d: 0, c: 12_300 }, { d: 12_300, c: 0 }]);
  }));

// --- hand-edited bundles: the critic's hole (a NULL id among the entries makes IN answer NULL, not false) ---
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

/** Edit the bundle as any SQLite client can, and seal it again. */
function edit(bundle, act) {
  const file = join(bundle, 'data.sqlite');
  const snap = new Database(file);
  snap.pragma('foreign_keys = OFF');
  for (const gate of ['till_access_gate', 'till_owner_bound_gate']) snap.function(gate, { varargs: true }, () => 1);
  act(snap);
  snap.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaFingerprint;
  delete manifest.schemaShape;
  writeFileSync(path, JSON.stringify(manifest));
}
const nullEntry = (snap) => {
  const cols = snap.pragma('table_info("journal_entry")').map((c) => c.name).filter((c) => c !== 'id').map((c) => `"${c}"`).join(', ');
  snap.exec(`INSERT INTO journal_entry (id, ${cols}) SELECT NULL, ${cols} FROM journal_entry WHERE id = 'je_a_draft'`);
};
const move = (to) => (snap) => snap.prepare("UPDATE journal_line SET entry_id = ? WHERE id = 'jl_a_1'").run(to);

for (const [what, acts] of [
  ['hangs on no entry of the file', [move('je_nichts')]],
  ["hangs on the other company's live entry", [move('je_b_draft')]],
  ['hangs on no entry, beside an entry without an id', [nullEntry, move('je_nichts')]],
  ["hangs on the other company's entry, beside an entry without an id", [nullEntry, move('je_b_draft')]],
  ['and its account both name nothing', [move('je_nichts'), (snap) => snap.prepare("UPDATE journal_line SET account_id = 'acc_nichts' WHERE id = 'jl_a_1'").run()]],
]) {
  test(`a bundle whose line ${what} is refused, never restored one line short`, () =>
    world(({ db, a, backup, restore }) => {
      const bundle = backup(a.ws);
      edit(bundle, (snap) => acts.forEach((act) => act(snap)));
      const before = everything(db);
      const r = restore(bundle);
      assert.deepEqual([r.ok, r.reason, r.table, r.column], [false, 'foreign_reference', 'journal_line', 'entry_id'], JSON.stringify(r));
      const after = everything(db);
      assert.deepEqual(Object.keys(before).filter((t) => before[t] !== after[t]), [], 'nothing changed');
    }));
}

test('a posted entry whose balanced pair of lines was moved away is refused, beside an entry without an id', () =>
  world(({ deps, db, a, backup, restore }) => {
    const lines = [[a.accounts[0], 500, 0], [a.accounts[1], 0, 500], [a.accounts[0], 70_000, 0], [a.accounts[1], 0, 70_000]].map(([account, d, c]) => ({ account, ...(d ? { debit: d } : { credit: c }) }));
    must(run(deps, 'post_entry', { workspaceId: a.ws, date: '2026-05-05', description: 'Muster', source: 'manual', lines, idempotencyKey: key() }), 'post');
    const bundle = backup(a.ws);
    edit(bundle, (snap) => {
      for (const { name } of snap.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_line'").all()) snap.exec(`DROP TRIGGER "${name}"`);
      nullEntry(snap);
      assert.equal(snap.prepare("UPDATE journal_line SET entry_id = 'je_nichts' WHERE debit_minor = 70000 OR credit_minor = 70000").run().changes, 2, 'control: the pair moved');
    });
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason, r.table], [false, 'foreign_reference', 'journal_line'], JSON.stringify(r));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, 2, 'no company was made');
  }));

test('a bundle whose journal_line lost its foreign keys has no scope, and is refused instead of restored without a line', () =>
  world(({ db, a, backup, restore }) => {
    const bundle = backup(a.ws);
    edit(bundle, (snap) => {
      const { sql } = snap.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'journal_line'").get();
      const rows = snap.prepare('SELECT * FROM journal_line').all();
      const bare = sql.replace(/\s+REFERENCES\s+\w+\s*\(\w+\)/g, '');
      assert.notEqual(bare, sql, 'control: the foreign keys went');
      snap.exec('DROP TABLE journal_line');
      snap.exec(bare);
      const cols = Object.keys(rows[0]);
      for (const r of rows) snap.prepare(`INSERT INTO journal_line (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => r[c]));
    });
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason, r.table], [false, 'foreign_reference', 'journal_line'], JSON.stringify(r));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, 2, 'no company was made');
  }));

// --- a backup that cannot be played back says so when it is made and when it is checked ---------
const WHERE = [{ table: 'journal_line', column: 'account_id', references: 'account' }];

test('a line that names an account outside the file is said by create, verify and check, without a value', () =>
  world(({ deps, db, a, b, line }) => {
    line('jl_planted', b.entry, a.accounts[0], 77_700, 0);
    const made = must(run(deps, 'create_backup', { workspaceId: b.ws, idempotencyKey: key() }), 'create');
    assert.deepEqual(made.danglingReferences, { count: 1, columns: WHERE });
    const row = db.prepare('SELECT check_result, checked_at, checked_by FROM backups WHERE id = ?').get(made.backupId);
    assert.deepEqual(row, { check_result: 'dangling_reference', checked_at: AT, checked_by: 'studio' }, 'the list says it from the start');
    const seen = must(run(deps, 'verify_backup', { source: made.artifactRef }), 'verify');
    assert.deepEqual(seen.danglingReferences, { count: 1, columns: WHERE });
    const checked = must(run(deps, 'check_backup', { workspaceId: b.ws, backupId: made.backupId, idempotencyKey: key() }), 'check');
    assert.deepEqual([checked.intact, checked.finding], [false, 'dangling_reference']);
    for (const said of [seen, checked, made.danglingReferences]) assert.ok(!JSON.stringify(said).includes(a.accounts[0]) && !JSON.stringify(said).includes(a.ws), 'nothing of the other company');
    // The other company hears nothing of it.
    const other = must(run(deps, 'create_backup', { workspaceId: a.ws, idempotencyKey: key() }), 'create a');
    assert.equal(other.danglingReferences, undefined);
    assert.equal(db.prepare('SELECT check_result FROM backups WHERE id = ?').get(other.backupId).check_result, null);
  }));

test('an untouched backup has no finding', () =>
  world(({ deps, a }) => {
    const made = must(run(deps, 'create_backup', { workspaceId: a.ws, idempotencyKey: key() }), 'create');
    assert.equal(made.danglingReferences, undefined);
    assert.equal(must(run(deps, 'verify_backup', { source: made.artifactRef }), 'verify').danglingReferences, undefined);
    assert.equal(must(run(deps, 'check_backup', { workspaceId: a.ws, backupId: made.backupId, idempotencyKey: key() }), 'check').finding, 'intact');
  }));

test('a file whose index lacks a line is refused, never restored one line short', () =>
  world(({ db, a, backup, restore, deps }) => {
    const bundle = backup(a.ws);
    edit(bundle, (snap) => {
      // The index is rebuilt as a partial one without the line, then declared whole again: the pages lack the line, the schema does not say so.
      const { sql } = snap.prepare("SELECT sql FROM sqlite_master WHERE name = 'journal_line_entry'").get();
      snap.exec('DROP INDEX journal_line_entry');
      snap.exec(`${sql} WHERE id <> 'jl_a_1'`);
      snap.unsafeMode(true);
      snap.pragma('writable_schema = ON');
      snap.prepare("UPDATE sqlite_master SET sql = ? WHERE name = 'journal_line_entry'").run(sql);
      snap.pragma('writable_schema = OFF');
    });
    for (const r of [run(deps, 'verify_backup', { source: bundle }), restore(bundle)]) assert.deepEqual([r.ok, r.error, r.reason], [false, 'backup_corrupt', 'structure_damaged'], JSON.stringify(r));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, 2);
  }));

test('a file without its journal lines is refused by name', () =>
  world(({ db, a, backup, restore }) => {
    const bundle = backup(a.ws);
    edit(bundle, (snap) => snap.exec('DROP TABLE journal_line'));
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.error, r.reason], [false, 'backup_corrupt', 'ledger_table_missing'], JSON.stringify(r));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, 2);
  }));
