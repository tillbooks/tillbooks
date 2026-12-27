/**
 * Critic probes for the restore repair of G04 0c item 14 (whose a table is, is TILL's to say). Each world is one install
 * with two companies: the one the bundle was made from, and a second one the bundle must never reach. The bundle is
 * edited as any SQLite client can edit it, then really restored through `restore_backup`.
 *
 * Probes named `holds:` are attacks that failed. Probes named with a finding id (F1 to F5) state the RIGHT behaviour and
 * are red until it is repaired; they are listed in `docs/planning/critics/fix-restore-instance-tables-critic.md`.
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

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { defaultEbicsKeystore } from '../../dist/core/banking/ebics/keystore.js';

const AT = '2026-07-19T00:00:00.000Z';
let n = 0;
const key = () => `crft-${++n}`;
const run = (deps, verb, input) => getAction(verb).run({ ...deps, actor: 'studio' }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
}

function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'till-crft-'));
  const store = new SqliteStore({ clock: fixedClock(AT) });
  try {
    const deps = { store, clock: fixedClock(AT), ids: systemIdGen, backupDir: join(dir, 'backups'), supportDir: join(dir, 'support'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
    const company = (name) => {
      const { workspaceId } = must(run(deps, 'create_workspace', { name, idempotencyKey: key() }), name);
      must(run(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: `Kunde von ${name}`, idempotencyKey: key() }), 'contact');
      return workspaceId;
    };
    const source = company('Muster Garten GmbH');
    const other = company('Beispiel Velo AG');
    const backup = () => must(run(deps, 'create_backup', { workspaceId: source, idempotencyKey: key() }), 'backup').artifactRef;
    const restore = (bundle) => run(deps, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${++n}`, confirmed: true, idempotencyKey: key() });
    return fn({ deps, db: store.db, source, other, backup, restore });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Edit the bundle and seal it again: the checksum is rewritten and the optional shape record left out. */
function edit(bundle, act) {
  const file = join(bundle, 'data.sqlite');
  const snap = new Database(file);
  snap.pragma('foreign_keys = OFF');
  snap.pragma('ignore_check_constraints = ON');
  for (const gate of ['till_access_gate', 'till_owner_bound_gate']) snap.function(gate, { varargs: true }, () => 1);
  act(snap, snap.prepare('SELECT id FROM workspace').get().id);
  snap.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  delete manifest.schemaFingerprint;
  delete manifest.schemaShape;
  writeFileSync(path, JSON.stringify(manifest));
}

/** Rebuild `table` of the bundle with another DDL, its rows kept. */
function redeclare(snap, table, change) {
  const { sql } = snap.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const rows = snap.prepare(`SELECT * FROM "${table}"`).all();
  snap.exec(`DROP TABLE "${table}"`);
  const next = change(sql);
  assert.notEqual(next, sql, `control: the DDL of ${table} changed`);
  snap.exec(next);
  for (const row of rows) insert(snap, table, row);
}
const withKey = (column, target) => (sql) => sql.replace(/\)\s*$/, `\n, FOREIGN KEY ("${column}") REFERENCES ${target})`);

function insert(db, table, row) {
  const names = Object.keys(row);
  db.prepare(`INSERT INTO "${table}" (${names.map((c) => `"${c}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((c) => row[c]));
}

/** One row that satisfies the table's NOT NULL columns, in company `ws` where the table has the column. */
function plant(db, table, ws, given = {}) {
  const row = { ...given };
  for (const c of db.pragma(`table_info("${table}")`)) {
    if (c.name === 'workspace_id') row[c.name] = ws;
    else if (row[c.name] === undefined && (c.notnull === 1 || c.pk > 0)) {
      row[c.name] = /INT/.test(c.type) ? 1 : /_json$/.test(c.name) ? '[]' : /_at$|date$/.test(c.name) ? '2026-01-01' : `x${++n}`;
    }
  }
  insert(db, table, row);
  return row;
}

/** Every row of every table, for "nothing at all changed". */
const everything = (db) =>
  Object.fromEntries(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())]),
  );
const changed = (before, after) => Object.keys(after).filter((t) => before[t] !== after[t]);
const admins = { key: 'instance.admins', value_json: '["fremd@muster.example"]', updated_by: 'x', updated_at: '2026-01-01' };

// --- What holds --------------------------------------------------------------------------------------------------------

test('holds: a parent VIEW that answers differently each time slips past the first check and is stopped by the second', () =>
  world(({ db, backup, restore }) => {
    // The bundle fences instance_setting through a view whose workspace_id is random. A view is no table, so the shape
    // check does not see it. Whatever the reads answer, the row never lands.
    const seen = new Set();
    for (let i = 0; i < 60 && !seen.has('row_outside_workspace'); i += 1) {
      const bundle = backup();
      edit(bundle, (snap, ws) => {
        redeclare(snap, 'instance_setting', withKey('updated_by', 'flip(id)'));
        snap.exec(`CREATE VIEW flip AS SELECT 'x' AS id, CASE WHEN random() > 0 THEN '${ws}' END AS workspace_id`);
        insert(snap, 'instance_setting', admins);
      });
      const r = restore(bundle);
      seen.add(r.ok ? 'nothing seen' : r.reason);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM instance_setting').get().c, 0, JSON.stringify(r));
    }
    assert.ok(seen.has('row_outside_workspace'), `one in four runs passes the first check: ${[...seen].join(', ')}`);
  }));

test('holds: a claim through a hidden generated column refuses', () =>
  world(({ db, backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap, ws) => {
      redeclare(snap, 'instance_setting', (sql) => sql.replace(/\)\s*$/, `, g TEXT GENERATED ALWAYS AS ('${ws}') VIRTUAL REFERENCES workspace(id))`));
      insert(snap, 'instance_setting', admins);
    });
    const before = everything(db);
    assert.equal(restore(bundle).reason, 'table_of_no_workspace');
    assert.deepEqual(changed(before, everything(db)), []);
  }));

test('holds: a company table that leaves its workspace column out, and the column may be empty in TILL', () =>
  world(({ db, backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap, ws) => {
      const cols = snap.pragma('table_info(aging_bucket_config)').filter((c) => c.name !== 'workspace_id');
      snap.exec('DROP TABLE aging_bucket_config');
      snap.exec(`CREATE TABLE aging_bucket_config (${cols.map((c) => `"${c.name}" ${c.type}`).join(', ')}, FOREIGN KEY ("${cols.at(-1).name}") REFERENCES workspace(id))`);
      insert(snap, 'aging_bucket_config', { ...Object.fromEntries(cols.map((c) => [c.name, /INT/.test(c.type) ? 1 : '[]'])), [cols.at(-1).name]: ws });
    });
    const before = everything(db);
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason, r.table], [false, 'row_outside_workspace', 'aging_bucket_config'], JSON.stringify(r));
    assert.deepEqual(changed(before, everything(db)), []);
  }));

test("holds: a line on the copy's own account that hangs on another company's draft entry refuses", () =>
  world(({ db, other, backup, restore }) => {
    const entry = 'je_00000000-0000-0000-0000-000000000077';
    plant(db, 'journal_entry', other, { id: entry, status: 'draft' });
    const bundle = backup();
    edit(bundle, (snap, ws) => plant(snap, 'journal_line', ws, { entry_id: entry, account_id: snap.prepare('SELECT id FROM account').get().id }));
    const before = everything(db);
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason, r.table, r.column], [false, 'foreign_reference', 'journal_line', 'entry_id'], JSON.stringify(r));
    assert.deepEqual(changed(before, everything(db)), []);
  }));

test("holds: one line inside and one on another company's account refuses, so a good row never covers a bad one", () =>
  world(({ db, other, backup, restore }) => {
    const foreign = db.prepare('SELECT id FROM account WHERE workspace_id = ?').get(other).id;
    const bundle = backup();
    edit(bundle, (snap, ws) => {
      redeclare(snap, 'journal_line', withKey('axis_exempt', 'workspace(id)'));
      const inside = snap.prepare('SELECT id FROM account').get().id;
      plant(snap, 'journal_line', ws, { account_id: inside, axis_exempt: ws });
      plant(snap, 'journal_line', ws, { account_id: foreign, axis_exempt: ws });
    });
    const before = everything(db);
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason, r.table], [false, 'row_outside_workspace', 'journal_line'], JSON.stringify(r));
    assert.deepEqual(changed(before, everything(db)), []);
  }));

test("holds: an id without its primary key is kept as written, and another company's id cannot be taken over", () =>
  world(({ db, other, backup, restore }) => {
    const taken = db.prepare('SELECT id FROM contact WHERE workspace_id = ?').get(other).id;
    const bundle = backup();
    edit(bundle, (snap) => {
      redeclare(snap, 'contact', (sql) => sql.replace(/\bid\s+TEXT PRIMARY KEY/, 'id TEXT'));
      snap.prepare("UPDATE contact SET id = ?, name = 'übernommen'").run(taken);
    });
    const before = everything(db);
    const r = restore(bundle);
    assert.deepEqual([r.ok, r.reason], [false, 'constraint_violation'], JSON.stringify(r));
    assert.deepEqual(changed(before, everything(db)), []);
  }));

test('holds: rows of the tables left out by name never land (people, seats, invites, tokens, dials, backups)', () => {
  const left = ['user', 'workspace_member', 'invite', 'api_token', 'member_owner_bound', 'member_revocation', 'agent_dial', 'backups', 'idempotency_args', 'person_pref'];
  world(({ db, backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap, ws) => {
      for (const table of left) plant(snap, table, ws);
    });
    const before = everything(db);
    must(restore(bundle), 'restore');
    assert.deepEqual(changed(before, everything(db)).filter((t) => left.includes(t)), []);
  });
});

test('holds: triggers, a second workspace row, WITHOUT ROWID and a self reference bring one company and nothing else', () =>
  world(({ db, source, other, backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap) => {
      snap.exec("CREATE TRIGGER fremd AFTER INSERT ON contact BEGIN INSERT INTO instance_setting (key, value_json, updated_by, updated_at) VALUES ('instance.admins', '[]', 'x', 'x'); END");
      const ws = snap.prepare('SELECT * FROM workspace').get();
      insert(snap, 'workspace', { ...ws, id: 'ws_00000000-0000-0000-0000-000000000001' });
      redeclare(snap, 'account', (sql) => `${withKey('name', 'account(id)')(sql)} WITHOUT ROWID`);
    });
    const rows = (ws) => JSON.stringify(['contact', 'account', 'audit_log'].map((t) => db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ?`).all(ws)));
    const before = [rows(source), rows(other)];
    must(restore(bundle), 'restore');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM workspace').get().c, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM instance_setting').get().c, 0);
    assert.deepEqual([rows(source), rows(other)], before);
    // An edited copy proves nothing about the backup the company made, so the company gets no line that says it came back.
    assert.deepEqual(db.prepare("SELECT workspace_id AS ws FROM audit_log WHERE action = 'restore_tried'").all(), []);
  }));

test('holds: odd table names, missing tables and circular keys write nothing when they do not restore', () => {
  const quoted = (name) => `"${name.replaceAll('"', '""')}"`;
  const odd = (name) => (snap, ws) => {
    snap.exec(`CREATE TABLE ${quoted(name)} (id TEXT PRIMARY KEY, workspace_id TEXT)`);
    snap.prepare(`INSERT INTO ${quoted(name)} VALUES ('x_1', ?)`).run(ws);
  };
  const acts = {
    constructor: odd('constructor'),
    'trailing space': odd('contact '),
    quote: odd('con"tact'),
    'no audit_log': (snap) => snap.exec('DROP TABLE audit_log'),
    'no workspace': (snap) => snap.exec('DROP TABLE workspace'),
    circular: (snap) => {
      redeclare(snap, 'group_def', withKey(snap.pragma('table_info(group_def)')[0].name, 'group_rate(id)'));
      redeclare(snap, 'group_rate', withKey(snap.pragma('table_info(group_rate)')[0].name, 'group_def(id)'));
    },
  };
  world(({ db, backup, restore }) => {
    for (const [what, act] of Object.entries(acts)) {
      const bundle = backup();
      edit(bundle, act);
      const before = everything(db);
      const groups = JSON.stringify(['group_def', 'group_rate'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
      const r = restore(bundle);
      if (what === 'circular') {
        // Repaired after this report (F5): the circle gives no scope, the claimed tables hold no row, one company comes back.
        assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 200)}`);
        assert.equal(JSON.stringify(['group_def', 'group_rate'].map((t) => db.prepare(`SELECT * FROM ${t}`).all())), groups, what);
        continue;
      }
      assert.equal(r.ok, false, `${what}: ${JSON.stringify(r).slice(0, 200)}`);
      assert.deepEqual(changed(before, everything(db)), [], what);
    }
  });
});

// --- Findings: the right behaviour, red until repaired -------------------------------------------------------------------

test("F1: a bundle changes no mapping TILL proposes in ANOTHER company (migration_map_template is the operator's, install-wide)", () =>
  world(({ deps, db, other, backup, restore }) => {
    const plan = () => must(run(deps, 'migration_create_plan', { workspaceId: other, sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key() }), 'plan').planId;
    const first = plan();
    must(run(deps, 'migration_set_map', { workspaceId: other, planId: first, kind: 'account', entries: [{ source: 'Kontokorrent Muster', target: '1020' }], idempotencyKey: key() }), 'map');
    must(run(deps, 'migration_save_map_template', { workspaceId: other, planId: first, name: 'Kanzlei-Vorlage', sourceSystem: 'csv', kinds: ['account'], idempotencyKey: key() }), 'template');
    const next = plan();
    const proposed = () => must(run(deps, 'migration_suggest_map', { workspaceId: other, planId: next, kind: 'account', headers: ['Kontokorrent Muster'] }), 'suggest').entries;
    assert.equal(proposed()[0].target, '1020', 'control: the template of this install answers');

    const bundle = backup();
    edit(bundle, (snap, ws) =>
      plant(snap, 'migration_map_template', ws, {
        operator_ref: 'studio',
        name: 'Kanzlei-Vorlage',
        source_system: 'csv',
        kinds: '["account"]',
        entries: JSON.stringify({ account: [{ source: 'Kontokorrent Muster', target: '2000' }] }),
        created_in_workspace_id: ws,
        last_used_at: '9999-01-01',
      }),
    );
    restore(bundle); // refused or restored: either way the other company keeps its own proposal
    assert.equal(proposed()[0].target, '1020', 'the other company is still proposed 1020 Bank, not 2000');
  }));

test("F2 (already on develop): a copy never holds, and never destroys, another company's bank key", () =>
  world(({ deps, db, other, backup, restore }) => {
    const { keyRef } = defaultEbicsKeystore.generate({ keyLength: 2048 });
    const contract = { partner_id: 'MUSTER1', user_id_ebics: 'MUSTER1', key_ref: keyRef, state: 'active' };
    plant(db, 'ebics_connection', other, { ...contract, host_id: 'MUSTERBANK' });
    const bundle = backup();
    // One trailing space, so the "same subscriber" test of the restore does not match.
    edit(bundle, (snap, ws) => plant(snap, 'ebics_connection', ws, { ...contract, host_id: 'MUSTERBANK ' }));
    const r = restore(bundle);
    if (r.ok) {
      const copy = db.prepare('SELECT id FROM ebics_connection WHERE workspace_id = ?').get(r.workspaceId);
      if (copy !== undefined) run(deps, 'bank_channel_disconnect', { workspaceId: r.workspaceId, connectionId: copy.id, mode: 'retire', confirm: true, idempotencyKey: key() });
    }
    assert.notEqual(defaultEbicsKeystore.publicHashes(keyRef), null, "the other company's key is still in the key store");
  }));

test('F3: a company table fenced through a parent that loads after it restores (honest bundle, a table added later)', () =>
  world(({ db, source, backup, restore }) => {
    db.exec(`CREATE TABLE zz_parent (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id));
             CREATE TABLE aa_child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES zz_parent(id));`);
    db.prepare("INSERT INTO zz_parent VALUES ('zzp_1', ?)").run(source);
    db.exec("INSERT INTO aa_child VALUES ('aac_1', 'zzp_1')");
    must(restore(backup()), 'an honest bundle');
  }));

test('F4 (already on develop): a company with one approval decision restores beside the original', () =>
  world(({ db, source, backup, restore }) => {
    plant(db, 'approval_request', source, { id: 'apr_1', kind: 'purchase_order', state: 'open' });
    plant(db, 'approval_decision', source, { id: 'apd_1', request_id: 'apr_1', via: 'studio', outcome: 'approve', alone: 0, seq: 1 });
    must(restore(backup()), 'an honest bundle');
  }));

test('F5 (already on develop): circular keys in a bundle are a named refusal, not an unexpected error', () =>
  world(({ backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap) => {
      redeclare(snap, 'group_def', withKey(snap.pragma('table_info(group_def)')[0].name, 'group_rate(id)'));
      redeclare(snap, 'group_rate', withKey(snap.pragma('table_info(group_rate)')[0].name, 'group_def(id)'));
    });
    assert.notEqual(restore(bundle).error, 'unexpected_error');
  }));
