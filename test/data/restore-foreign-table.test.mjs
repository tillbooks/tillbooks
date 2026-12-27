/**
 * G04 restore: WHOSE A TABLE IS, IS TILL'S TO SAY, NEVER THE BUNDLE'S (instance roles critic H1, 22.12.2026).
 *
 * A bundle is a file somebody can edit: its manifest sha256 is a checksum, not a signature. One `REFERENCES workspace(id)`
 * added to a table's own DDL made any table of the install look like the company's, and the restore wrote its rows:
 * `instance.admins`, so the bundle's author named who administers the whole install, and the groups with their grants.
 *
 *  1. The attack itself, through the real verb: nobody becomes an instance admin, and nothing at all is written.
 *  2. EVERY table the live schema gives to no workspace, read from the schema (one added later is covered): claimed with a
 *     row, the restore refuses and names the table; no such table changes.
 *  3. The same table claimed under another spelling (SQLite names ignore case).
 *  4. A company table fenced through another column in the bundle: every row lands in the copy, or the restore refuses.
 *  5. The tables without a workspace column that the live schema still gives to a company are written down: a new one has to
 *     be a company's by meaning, not by a column that only says where it was made (critic F1, `migration_map_template`).
 *  6. A restored mapping template is proposed in the restored company alone until a person applies it elsewhere.
 *  7. An honest bundle, and one that claims such a table without a row, restore as before.
 *
 * Synthetic data only: invented names, muster.example addresses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

import { RESTORE_OR_IMPORT, restoreBackup } from '../../dist/core/data/portability.js';
import { getAction } from '../../dist/api/registry.js';
import { restoreLoadTables, workspaceRowsWhere } from '../../dist/core/data/portability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';

const AT = '2026-07-19T00:00:00.000Z';
let keys = 0;
const key = () => `ft-${++keys}`;
const run = (deps, verb, input) => getAction(verb).run({ ...deps, actor: 'studio' }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
}

/** An install with one company and its bundle; `restore` brings the bundle back as the holder of the file does. */
function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'till-ft-'));
  const store = new SqliteStore({ clock: fixedClock(AT) });
  try {
    const deps = { store, clock: fixedClock(AT), ids: systemIdGen, backupDir: join(dir, 'backups'), supportDir: join(dir, 'support'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
    const { workspaceId } = must(run(deps, 'create_workspace', { name: 'Muster Garten GmbH', idempotencyKey: key() }), 'workspace');
    must(run(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Beispiel AG', idempotencyKey: key() }), 'contact');
    const bundle = must(run(deps, 'create_backup', { workspaceId, idempotencyKey: key() }), 'backup').artifactRef;
    const restore = () => run(deps, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key() });
    return fn({ deps, db: store.db, workspaceId, bundle, restore });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Edit the bundle as any SQLite client can, and write its checksum again. */
function edit(bundle, act) {
  const file = join(bundle, 'data.sqlite');
  const snap = new Database(file);
  snap.pragma('foreign_keys = OFF');
  act(snap, snap.prepare('SELECT id FROM workspace').get().id);
  snap.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { ...manifest.files['data.sqlite'], sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  writeFileSync(path, JSON.stringify(manifest));
}

/** Declare `column` of `table` a reference to the workspace, the names and columns left as TILL writes them. */
function claim(snap, table, column, spelled = table) {
  const { sql } = snap.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  snap.exec(`DROP TABLE "${table}"`);
  const body = sql.slice(sql.indexOf('('), sql.lastIndexOf(')'));
  snap.exec(`CREATE TABLE "${spelled}" ${body.replace(/--[^\n]*$/, '')}\n, FOREIGN KEY ("${column}") REFERENCES workspace(id))`);
}

/** One row that satisfies the table's NOT NULL columns, `column` naming the workspace. */
function plant(snap, table, column, ws, given = {}) {
  snap.pragma('ignore_check_constraints = ON');
  const row = { ...given };
  for (const c of snap.pragma(`table_info("${table}")`)) {
    if (row[c.name] === undefined && (c.notnull === 1 || c.pk > 0)) row[c.name] = /INT/.test(c.type) ? 1 : /_json$/.test(c.name) ? '[]' : /_at$|date$/.test(c.name) ? '2026-01-01' : `x${++keys}`;
  }
  row[column] = ws;
  const names = Object.keys(row);
  snap.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
}

/** The tables no workspace owns, by the live schema; the identity tables are left out of every bundle by name. */
const installWide = (db) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name)
    .filter((t) => t !== 'workspace' && t !== 'user' && workspaceRowsWhere(db, t, 'x').clause === '1 = 0');
const contents = (db, tables) => JSON.stringify(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]));
const books = (db) => db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;

test('a crafted bundle names nobody an instance admin, and nothing of it is written', () =>
  world(({ deps, db, bundle, restore }) => {
    edit(bundle, (snap, ws) => {
      claim(snap, 'instance_setting', 'updated_by');
      plant(snap, 'instance_setting', 'updated_by', ws, { key: 'instance.admins', value_json: '["fremd@muster.example"]' });
    });
    const n = books(db);
    const r = restore();
    assert.deepEqual(must(run(deps, 'instance_settings_get', { key: 'instance.admins' }), 'read').setting.value, []);
    assert.deepEqual([r.ok, r.error, r.reason, r.table], [false, 'restore_invariant_failed', 'table_of_no_workspace', 'instance_setting']);
    assert.equal(books(db), n, 'no half company either');
  }));

test('every table no workspace owns refuses the same way, read from the live schema', () => {
  const tables = world(({ db }) => installWide(db));
  for (const t of ['instance_setting', 'instance_setting_change', 'group_def', 'group_member', 'group_grant', 'group_setting']) assert.ok(tables.includes(t), `the schema was read: ${t}`);
  for (const table of tables) {
    world(({ db, bundle, restore }) => {
      const column = db.pragma(`table_info("${table}")`).find((c) => /TEXT/.test(c.type) && c.pk === 0)?.name ?? db.pragma(`table_info("${table}")`).find((c) => /TEXT/.test(c.type)).name;
      edit(bundle, (snap, ws) => {
        claim(snap, table, column);
        assert.ok(restoreLoadTables(snap).includes(table), `control: ${table} looks like the company's in the bundle`);
        plant(snap, table, column, ws);
      });
      const before = contents(db, tables);
      const r = restore();
      assert.deepEqual([r.ok, r.reason, r.table], [false, 'table_of_no_workspace', table], JSON.stringify(r).slice(0, 300));
      assert.equal(contents(db, tables), before, table);
    });
  }
});

test('another spelling of the table is no way round', () => {
  for (const [table, column, spelled] of [['instance_setting', 'updated_by', 'Instance_Setting'], ['user', 'id', 'USER']]) {
    world(({ db, bundle, restore }) => {
      edit(bundle, (snap, ws) => {
        claim(snap, table, column, spelled);
        plant(snap, spelled, column, ws);
      });
      const before = contents(db, ['instance_setting', 'user', 'workspace']);
      const r = restore();
      assert.equal(r.ok, false, `${spelled}: ${JSON.stringify(r).slice(0, 300)}`);
      assert.equal(contents(db, ['instance_setting', 'user', 'workspace']), before);
    });
  }
});

test('a company table fenced through another column of the bundle: no row lands outside the copy', () =>
  world(({ db, workspaceId, bundle, restore }) => {
    // The bundle hangs a line on an account of the company it came from, which lives beside the copy, and fences it through its text.
    const account = db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(workspaceId).id;
    edit(bundle, (snap, ws) => {
      const text = 'axis_exempt';
      claim(snap, 'journal_line', text);
      snap.prepare('DELETE FROM account WHERE id = ?').run(account);
      plant(snap, 'journal_line', text, ws, { account_id: account });
    });
    const lines = contents(db, ['journal_line', 'workspace']);
    const r = restore();
    assert.deepEqual([r.ok, r.reason, r.table], [false, 'row_outside_workspace', 'journal_line'], JSON.stringify(r).slice(0, 300));
    assert.equal(contents(db, ['journal_line', 'workspace']), lines);
  }));

test('an honest bundle restores, and one that claims such a table without a row too', () =>
  world(({ db, bundle, restore }) => {
    const { workspaceId } = must(restore(), 'honest');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ?').get(workspaceId).n, 1);
    edit(bundle, (snap) => claim(snap, 'instance_setting', 'updated_by'));
    must(restore(), 'claimed and empty');
  }));

test('a company table without a workspace column is one somebody looked at', () =>
  world(({ db }) => {
    const loaded = restoreLoadTables(db).filter((t) => !db.pragma(`table_info("${t}")`).some((c) => c.name === 'workspace_id'));
    assert.deepEqual(loaded.sort(), [
      'journal_line', // the lines of a company's own entries, fenced through the account
      'migration_map_template', // the OPERATOR's, across companies: a restored row is marked and proposed in its own company only
    ]);
  }));

test('a restored mapping template is proposed in its own company, listed everywhere, and marked for good', () =>
  world(({ deps, db, workspaceId, bundle: _early, restore: _r }) => {
    const as = (actor) => (verb, input) => getAction(verb).run({ ...deps, actor }, input);
    const plan = (ws) => must(run(deps, 'migration_create_plan', { workspaceId: ws, sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key() }), 'plan').planId;
    const proposed = (ws) => must(run(deps, 'migration_suggest_map', { workspaceId: ws, planId: plan(ws), kind: 'account', headers: ['Kontokorrent Muster'] }), 'suggest').entries[0]?.target ?? null;
    const first = plan(workspaceId);
    must(run(deps, 'migration_set_map', { workspaceId, planId: first, kind: 'account', entries: [{ source: 'Kontokorrent Muster', target: '1020' }], idempotencyKey: key() }), 'map');
    must(run(deps, 'migration_save_map_template', { workspaceId, planId: first, name: 'Vorlage', sourceSystem: 'csv', kinds: ['account'], idempotencyKey: key() }), 'template');
    const other = must(run(deps, 'create_workspace', { name: 'Beispiel Velo AG', idempotencyKey: key() }), 'other').workspaceId;
    assert.equal(proposed(other), '1020', 'made on this install: proposed everywhere, as before');
    const bundle = must(run(deps, 'create_backup', { workspaceId, idempotencyKey: key() }), 'backup').artifactRef;
    db.prepare('DELETE FROM migration_map_template').run();
    const copy = must(run(deps, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: key() }), 'restore').workspaceId;
    assert.equal(proposed(copy), '1020', 'the restored company has its template back');
    assert.notEqual(proposed(other), '1020', 'no other company is proposed it');
    // A copied environment is another book made from this one a moment ago: its templates stay what they are there.
    const twin = must(restoreBackup({ ...deps, actor: 'studio', copyAuthority: RESTORE_OR_IMPORT, keepSiblingTestmandantLinks: true }, { source: bundle, newWorkspaceName: 'Umgebung', confirmed: true, idempotencyKey: key() }), 'as env_copy restores').workspaceId;
    assert.equal(db.prepare('SELECT own_company_only AS o FROM migration_map_template WHERE created_in_workspace_id = ?').get(twin).o, 0);
    db.prepare('DELETE FROM migration_map_template WHERE created_in_workspace_id = ?').run(twin);
    const [listed] = must(run(deps, 'migration_list_map_templates', { workspaceId: other }), 'list').templates;
    assert.equal(listed.ownCompanyOnly, true, 'the list says so');
    // A person applies it by name in the other company, and that company alone gets the entries: the mark stays. Saved again,
    // what they applied is a template of this install.
    const planId = plan(other);
    must(as('studio')('migration_apply_map_template', { workspaceId: other, planId, templateId: listed.templateId, idempotencyKey: key() }), 'apply');
    assert.notEqual(proposed(other), '1020', 'no act clears the mark');
    must(run(deps, 'migration_save_map_template', { workspaceId: other, planId, name: 'Eigene Vorlage', sourceSystem: 'csv', kinds: ['account'], idempotencyKey: key() }), 'save');
    assert.equal(proposed(other), '1020');
  }));
