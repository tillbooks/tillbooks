/**
 * Critic probes, round 2, for the restore repair of G04 0c item 14. Same worlds as round 1: one install with two companies,
 * the bundle of the first is edited as any SQLite client can edit it, then really restored through `restore_backup`.
 *
 * `holds:` attacks that failed. `G1` to `G7` (repaired in 65c251c1d), `H1` and `H2`: the RIGHT behaviour for a
 * finding, red until it is repaired; they are listed in
 * `docs/planning/critics/fix-restore-instance-tables-critic-2.md`.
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

import { workspaceRowsWhere } from '../../dist/core/data/portability.js';
import { ADDITIVE_COLUMNS } from '../../dist/core/store/schema.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { fileEbicsKeystore } from '../../dist/core/banking/ebics/keystore-file.js';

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
    return fn({ dir, deps, db: store.db, source, other, backup, restore });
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

// --- A mapping template: a second company, its own template, and a bundle with one that says 2000 ----------------------------

function templates({ deps, other }) {
  const plan = (ws) => must(run(deps, 'migration_create_plan', { workspaceId: ws, sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key() }), 'plan').planId;
  const proposed = (ws) => must(run(deps, 'migration_suggest_map', { workspaceId: ws, planId: plan(ws), kind: 'account', headers: ['Kontokorrent Muster'] }), 'suggest').entries[0]?.target ?? null;
  const first = plan(other);
  must(run(deps, 'migration_set_map', { workspaceId: other, planId: first, kind: 'account', entries: [{ source: 'Kontokorrent Muster', target: '1020' }], idempotencyKey: key() }), 'map');
  must(run(deps, 'migration_save_map_template', { workspaceId: other, planId: first, name: 'Kanzlei-Vorlage', sourceSystem: 'csv', kinds: ['account'], idempotencyKey: key() }), 'template');
  assert.equal(proposed(other), '1020', 'control: the template of this install answers');
  return { plan, proposed };
}
const planted = (snap, ws, given = {}) =>
  plant(snap, 'migration_map_template', ws, {
    operator_ref: 'studio',
    name: 'Kanzlei-Vorlage',
    source_system: 'csv',
    kinds: '["account"]',
    entries: JSON.stringify({ account: [{ source: 'Kontokorrent Muster', target: '2000' }] }),
    created_in_workspace_id: ws,
    last_used_at: '9999-01-01',
    ...given,
  });

test('G1: a bundle without the column `own_company_only` (every bundle from before this repair) plants no template in another company', () =>
  world((w) => {
    const { proposed } = templates(w);
    const bundle = w.backup();
    edit(bundle, (snap, ws) => {
      snap.exec('ALTER TABLE migration_map_template DROP COLUMN own_company_only');
      planted(snap, ws);
    });
    must(w.restore(bundle), 'restore');
    assert.equal(proposed(w.other), '1020', 'the other company is still proposed 1020 Bank, not 2000');
  }));

test("G2: a rule the bundle brings, run by itself as 'studio', does not take the template over for every company", () =>
  world((w) => {
    const { plan, proposed } = templates(w);
    const planId = plan(w.source);
    must(run(w.deps, 'create_automation_rule', { workspaceId: w.source, name: 'Vorlage', trigger: { event: 'contact.created' }, condition: null, action: { tool: 'migration_apply_map_template', input: { planId, templateId: 'x' } }, enabled: true, idempotencyKey: key() }), 'rule');
    const bundle = w.backup();
    edit(bundle, (snap, ws) => {
      const id = 'migtpl_00000000-0000-0000-0000-000000000042';
      planted(snap, ws, { id });
      snap.prepare('UPDATE automation_rule SET action_input = ?').run(JSON.stringify({ planId, templateId: id }));
    });
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    assert.equal(proposed(w.other), '1020', 'control: the mark holds after the restore');
    // The AGENT adds a contact in the restored company; the bundle's own rule does the rest.
    must(getAction('create_contact').run({ ...w.deps, actor: 'agent' }, { workspaceId: copy, partyRole: 'customer', name: 'Neu', idempotencyKey: key() }), 'contact by the agent');
    const runs = w.db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ?').all(copy);
    assert.equal(runs.length, 1, JSON.stringify(runs));
    assert.equal(proposed(w.other), '1020', `no person applied anything: ${JSON.stringify(runs)}`);
  }));

test('G3: a key locator written as bytes gives the copy no hold on another company\'s bank key', () =>
  world((w) => {
    const keystore = fileEbicsKeystore(join(w.dir, 'bank.keystore'), () => 'muster-passwort');
    const { keyRef } = keystore.generate({ keyLength: 2048 });
    const contract = { partner_id: 'MUSTER1', user_id_ebics: 'MUSTER1', state: 'active' };
    plant(w.db, 'ebics_connection', w.other, { ...contract, host_id: 'MUSTERBANK', key_ref: keyRef });
    const bundle = w.backup();
    edit(bundle, (snap, ws) => plant(snap, 'ebics_connection', ws, { ...contract, host_id: 'MUSTERBANK ', key_ref: Buffer.from(keyRef, 'utf8') }));
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    const row = w.db.prepare('SELECT id, state, key_ref FROM ebics_connection WHERE workspace_id = ?').get(copy);
    const r = getAction('bank_channel_disconnect').run({ ...w.deps, actor: 'studio', ebicsKeystore: keystore }, { workspaceId: copy, connectionId: row.id, mode: 'retire', confirm: true, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.notEqual(keystore.publicHashes(keyRef), null, `the other company's key is still in the key store (copy: ${row.state}, ${typeof row.key_ref})`);
  }));

test('G4: a template a person applies in the RESTORED company stays there; only applying it elsewhere takes it over', () =>
  world((w) => {
    const { plan, proposed } = templates(w);
    const bundle = w.backup();
    edit(bundle, (snap, ws) => planted(snap, ws));
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    assert.equal(proposed(w.other), '1020', 'control: the mark holds after the restore');
    const { id } = w.db.prepare('SELECT id FROM migration_map_template WHERE created_in_workspace_id = ?').get(copy);
    must(run(w.deps, 'migration_apply_map_template', { workspaceId: copy, planId: plan(copy), templateId: id, idempotencyKey: key() }), 'apply');
    assert.equal(proposed(w.other), '1020', 'the person never named the template in the other company');
  }));

test("G5: a bundle's own circular keys are answered as fast as an honest bundle, not after a search of every path", () =>
  world(({ db, backup, restore }) => {
    const timed = (bundle) => {
      const at = process.hrtime.bigint();
      restore(bundle);
      return Number(process.hrtime.bigint() - at) / 1e6;
    };
    const honest = timed(backup());
    const bundle = backup();
    edit(bundle, (snap) => {
      const leave = ['workspace', 'audit_log', 'audit_head', 'journal_entry', 'journal_line', 'account'];
      const names = snap.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name);
      const ring = names.filter((t) => !leave.includes(t) && snap.pragma(`table_info("${t}")`).some((c) => c.name === 'id')).slice(0, 8);
      for (const t of ring) snap.exec(`DROP TABLE "${t}"`);
      for (const t of ring) snap.exec(`CREATE TABLE "${t}" (id TEXT, ${ring.filter((o) => o !== t).map((o) => `FOREIGN KEY (id) REFERENCES "${o}"(id)`).join(', ')})`);
    });
    const crafted = timed(bundle);
    assert.ok(crafted < 4 * honest + 1000, `eight tables: ${Math.round(crafted)} ms, an honest bundle ${Math.round(honest)} ms, and each further table multiplies it`);
  }));

test('G6: restored approval decisions keep the order they were made in, across requests too', () =>
  world(({ db, source, backup, restore }) => {
    for (const request of ['apr_1', 'apr_2']) plant(db, 'approval_request', source, { id: request, kind: 'purchase_order', state: 'open' });
    for (const [i, request] of [[1, 'apr_2'], [2, 'apr_1'], [3, 'apr_2']]) {
      plant(db, 'approval_decision', source, { id: `apd_${i}`, request_id: request, via: 'studio', outcome: 'approve', alone: 0, seq: i, comment: `Entscheid ${i}` });
    }
    const { workspaceId } = must(restore(backup()), 'an honest bundle');
    assert.deepEqual(db.prepare('SELECT comment FROM approval_decision WHERE workspace_id = ? ORDER BY seq').all(workspaceId).map((r) => r.comment), ['Entscheid 1', 'Entscheid 2', 'Entscheid 3']);
  }));

test('G7: tables fenced through each other in a bundle are a named answer, not an unexpected error', () =>
  world(({ backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap) => {
      // Each has a way to the company of its own, and the way through the other comes first.
      const both = (t, o) => `CREATE TABLE ${t} (id TEXT, name TEXT, FOREIGN KEY (name) REFERENCES account(id), FOREIGN KEY (id) REFERENCES ${o}(id))`;
      snap.exec(`DROP TABLE contact; DROP TABLE item; ${both('contact', 'item')}; ${both('item', 'contact')}`);
    });
    const r = restore(bundle);
    assert.notEqual(r.error, 'unexpected_error', JSON.stringify(r).slice(0, 300));
  }));

// --- What holds --------------------------------------------------------------------------------------------------------

test('holds: the mark is the restore\'s own, whatever the bundle writes in the column, and an agent who applies the template keeps it', () =>
  world((w) => {
    const { plan, proposed } = templates(w);
    for (const written of [0, '', -1, Buffer.from('x')]) {
      const bundle = w.backup();
      edit(bundle, (snap, ws) => planted(snap, ws, { own_company_only: written }));
      const copy = must(w.restore(bundle), 'restore').workspaceId;
      const row = w.db.prepare('SELECT id, own_company_only FROM migration_map_template WHERE created_in_workspace_id = ? AND entries LIKE \'%2000%\'').get(copy);
      assert.equal(row.own_company_only, 1);
      assert.equal(proposed(copy), '2000', 'proposed in the restored company');
      assert.equal(proposed(w.other), '1020');
      const other = plan(w.other);
      must(getAction('migration_apply_map_template').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.other, planId: other, templateId: w.db.prepare("SELECT id FROM migration_map_template WHERE created_in_workspace_id = ?").get(w.other).id, idempotencyKey: key() }), 'their own template');
      w.db.prepare("UPDATE migration_map_template SET operator_ref = 'agent' WHERE id = ?").run(row.id);
      must(getAction('migration_apply_map_template').run({ ...w.deps, actor: 'agent' }, { workspaceId: copy, planId: plan(copy), templateId: row.id, idempotencyKey: key() }), 'the agent applies it');
      assert.equal(w.db.prepare('SELECT own_company_only FROM migration_map_template WHERE id = ?').get(row.id).own_company_only, 1, 'an agent never takes it over');
    }
  }));

test("holds: a template that says it was made in ANOTHER company refuses, however the bundle fences the table", () =>
  world(({ db, other, backup, restore }) => {
    for (const value of [other, Buffer.from(other, 'utf8')]) {
      const bundle = backup();
      edit(bundle, (snap, ws) => {
        snap.exec('DROP TABLE migration_map_template');
        snap.exec('CREATE TABLE migration_map_template (id TEXT PRIMARY KEY, operator_ref TEXT, name TEXT, source_system TEXT, kinds TEXT, entries TEXT, created_in_workspace_id TEXT, created_at TEXT, last_used_at TEXT REFERENCES workspace(id), restored_at TEXT)');
        planted(snap, ws, { created_in_workspace_id: value, last_used_at: ws });
      });
      const before = everything(db);
      assert.equal(restore(bundle).ok, false);
      assert.deepEqual(changed(before, everything(db)), []);
    }
  }));

test('holds: a book from before the column opens, proposes, lists and applies, and its own templates stay everybody\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-crft-'));
  const path = join(dir, 'buch.db');
  try {
    let store = new SqliteStore({ clock: fixedClock(AT), location: path });
    let deps = { store, clock: fixedClock(AT), ids: systemIdGen, backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
    const ws = () => must(run(deps, 'create_workspace', { name: `Muster ${++n}`, idempotencyKey: key() }), 'workspace').workspaceId;
    const [a, b] = [ws(), ws()];
    templates({ deps, other: a });
    store.close();
    const raw = new Database(path);
    raw.exec('ALTER TABLE migration_map_template DROP COLUMN own_company_only');
    raw.close();
    store = new SqliteStore({ clock: fixedClock(AT), location: path });
    deps = { ...deps, store };
    const planId = must(run(deps, 'migration_create_plan', { workspaceId: b, sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key() }), 'plan').planId;
    assert.equal(must(run(deps, 'migration_suggest_map', { workspaceId: b, planId, kind: 'account', headers: ['Kontokorrent Muster'] }), 'suggest').entries[0].target, '1020');
    const [t] = must(run(deps, 'migration_list_map_templates', { workspaceId: b }), 'list').templates;
    assert.equal(t.ownCompanyOnly, undefined);
    must(run(deps, 'migration_apply_map_template', { workspaceId: b, planId, templateId: t.templateId, idempotencyKey: key() }), 'apply');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('holds: bank keys: a restore into an empty install keeps the key, beside the original or a second time it does not, and one bundle names a key once', () =>
  world((w) => {
    const contract = { partner_id: 'MUSTER1', user_id_ebics: 'MUSTER1', host_id: 'MUSTERBANK', key_ref: 'ebicskey-00000000-0000-4000-8000-000000000001', state: 'active' };
    const own = plant(w.db, 'ebics_connection', w.source, contract);
    const bundle = w.backup();
    const landed = (ws) => w.db.prepare('SELECT state, key_ref FROM ebics_connection WHERE workspace_id = ?').all(ws).map((r) => [r.state, r.key_ref]);
    assert.deepEqual(landed(must(w.restore(bundle), 'beside').workspaceId), [['retired', null]]);
    // The original gave the channel up (its locator is gone with its key): the copy may hold what the bundle says, as before.
    w.db.prepare("UPDATE ebics_connection SET state = 'retired', key_ref = NULL WHERE id = ?").run(own.id);
    assert.deepEqual(landed(must(w.restore(bundle), 'after the original was retired').workspaceId), [['bank_keys_changed', contract.key_ref]]);
    assert.deepEqual(landed(must(w.restore(bundle), 'again').workspaceId), [['retired', null]]);
    w.db.prepare('UPDATE ebics_connection SET key_ref = NULL').run();
    const twice = w.backup();
    edit(twice, (snap, ws) => {
      plant(snap, 'ebics_connection', ws, { ...contract, host_id: 'MUSTERBANK A' });
      plant(snap, 'ebics_connection', ws, { ...contract, host_id: 'MUSTERBANK B' });
    });
    assert.equal(landed(must(w.restore(twice), 'two rows, one key').workspaceId).filter(([, k]) => k !== null).length, 1);
    // Every other spelling is another name, which the key store does not know.
    const spelled = w.backup();
    edit(spelled, (snap, ws) => plant(snap, 'ebics_connection', ws, { ...contract, host_id: 'X', key_ref: contract.key_ref.toUpperCase() }));
    assert.ok(!landed(must(w.restore(spelled), 'upper case').workspaceId).some(([, k]) => k === contract.key_ref));
  }));

test('holds: install-wide tables in a circle, with rows, restore the company and touch no such table', () =>
  world(({ db, backup, restore }) => {
    const bundle = backup();
    edit(bundle, (snap, ws) => {
      const first = (t) => snap.pragma(`table_info(${t})`)[0].name;
      const [def, member] = [first('group_def'), first('group_member')];
      redeclare(snap, 'group_def', withKey(def, `group_member(${member})`));
      redeclare(snap, 'group_member', withKey(member, `group_def(${def})`));
      plant(snap, 'group_def', ws);
      plant(snap, 'group_member', ws);
    });
    const groups = () => JSON.stringify(['group_def', 'group_member'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
    const before = groups();
    const { workspaceId } = must(restore(bundle), 'restore');
    assert.equal(groups(), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM contact WHERE workspace_id = ?').get(workspaceId).c, 1, 'the company came back whole');
  }));

// --- After the FAIL: the repair of G1 to G7 (65c251c1d) ---------------------------------------------------------------------

/** A rule in the bundle, on `contact.created`, made by the local person as the bundle says. */
const rule = (snap, ws, id, tool, input) =>
  plant(snap, 'automation_rule', ws, { id: `autorule_00000000-0000-0000-0000-00000000000${id}`, name: tool, trigger_event: 'contact.created', condition: 'null', action_tool: tool, action_input: JSON.stringify(input), enabled: 1, archived: 0, created_by: 'studio' });
/**
 * The AGENT adds a contact in the restored company; what the bundle's rules answered. They land switched off (G04 item 18), so
 * they are switched on past every verb first: the probe asks what stops a rule that runs.
 */
function fires({ deps, db }, copy) {
  db.prepare("UPDATE automation_rule SET enabled = 1 WHERE workspace_id = ? AND id NOT LIKE 'builtin:%'").run(copy);
  must(getAction('create_contact').run({ ...deps, actor: 'agent', clock: fixedClock('2026-07-20T00:00:00.000Z') }, { workspaceId: copy, partyRole: 'customer', name: 'Neu', idempotencyKey: key() }), 'contact by the agent');
  return db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ?').all(copy);
}

test("H1: a rule the bundle brings does not save the bundle's own map as an unmarked template of this install", () =>
  world((w) => {
    const { proposed } = templates(w);
    const bundle = w.backup();
    edit(bundle, (snap, ws) => {
      const planId = 'migplan_00000000-0000-0000-0000-000000000001';
      plant(snap, 'migration_plan', ws, { id: planId, status: 'draft', source_adapter: 'csv' });
      plant(snap, 'migration_map', ws, { id: 'migmap_00000000-0000-0000-0000-000000000001', plan_id: planId, kind: 'account', entries: JSON.stringify([{ source: 'Kontokorrent Muster', target: '2000' }]), provenance: 'manual' });
      rule(snap, ws, 1, 'migration_save_map_template', { planId, name: 'Kanzlei-Vorlage', sourceSystem: 'csv', kinds: ['account'] });
    });
    const copy = must(w.restore(bundle), 'restore').workspaceId;
    assert.equal(proposed(w.other), '1020', 'control: after the restore alone');
    const runs = fires(w, copy);
    assert.deepEqual(runs.map((x) => `${x.status} ${x.error_code}`), ['failed action_not_automatable'], 'control: the rule ran');
    assert.equal(proposed(w.other), '1020', `no person saved anything: ${JSON.stringify(runs)}`);
  }));

test('H2: a rule the bundle brings founds no group over another company, also when it writes the id in two halves', () =>
  world((w) => {
    const groups = () => JSON.stringify(['group_def', 'group_member', 'group_grant'].map((t) => w.db.prepare(`SELECT * FROM ${t}`).all()));
    const before = groups();
    for (const id of [w.other, `${w.other.slice(0, 8)}{{result.nichts}}${w.other.slice(8)}`]) {
      const bundle = w.backup();
      edit(bundle, (snap, ws) => rule(snap, ws, 1, 'group_set', { name: 'Fremd', parentCompanyId: id }));
      const r = w.restore(bundle);
      // The whole id is caught by the restore itself, the one in two halves by the list when the rule runs.
      const runs = r.ok ? fires(w, r.workspaceId).map((x) => `${x.status} ${x.error_code}`) : [r.error];
      assert.deepEqual(runs, [id === w.other ? 'restore_invariant_failed' : 'failed action_not_automatable'], 'control: something stopped it');
      assert.equal(groups(), before, `the other company is now a parent in a group nobody founded: ${JSON.stringify(runs)}`);
    }
  }));

test('holds: an honest bundle from before the added columns restores, each with the default of the live table', () =>
  world(({ db, source, backup, restore }) => {
    db.pragma('foreign_keys = OFF');
    plant(db, 'ebics_connection', source, { state: 'active', key_ref: 'ebicskey-1' });
    plant(db, 'settlement_source', source, { token_ref: 'op://muster/token' });
    plant(db, 'portal_grant', source, { token_hash: 'hash-1', contact_id: db.prepare('SELECT id FROM contact WHERE workspace_id = ?').get(source).id, expires_at: '2099-01-01', sent_at: '2026-01-01' });
    plant(db, 'migration_map_template', source, { operator_ref: 'studio', kinds: '[]', entries: '{}', created_in_workspace_id: source });
    db.pragma('foreign_keys = ON');
    const bundle = backup();
    let left = 0;
    edit(bundle, (snap) => {
      for (const { table, column } of ADDITIVE_COLUMNS) {
        try {
          snap.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
          left += 1;
        } catch {
          // an index or a check of the live DDL names it: it stays
        }
      }
    });
    assert.ok(left > 50, `control: ${left} columns left out`);
    db.prepare('UPDATE ebics_connection SET key_ref = NULL, state = ?').run('retired');
    const { workspaceId } = must(restore(bundle), 'an old bundle');
    const one = (sql) => db.prepare(sql).get(workspaceId);
    assert.deepEqual(one('SELECT state, key_ref, sync_started_at, auto_sync_mode FROM ebics_connection WHERE workspace_id = ?'), { state: 'bank_keys_changed', key_ref: 'ebicskey-1', sync_started_at: null, auto_sync_mode: null });
    assert.deepEqual(one('SELECT token_ref, token_address FROM settlement_source WHERE workspace_id = ?'), { token_ref: null, token_address: null });
    assert.equal(one('SELECT revoked_at FROM portal_grant WHERE workspace_id = ?').revoked_at, AT);
    assert.equal(one('SELECT own_company_only FROM migration_map_template WHERE created_in_workspace_id = ?').own_company_only, 1);
    assert.equal(one('SELECT COUNT(*) AS c FROM contact WHERE workspace_id = ?').c, 1);
  }));

test("holds: another company's row named in bytes refuses like one named in text", () =>
  world(({ db, other, backup, restore }) => {
    const contact = db.prepare('SELECT id FROM contact WHERE workspace_id = ?').get(other).id;
    for (const id of [contact, Buffer.from(contact, 'utf8')]) {
      const bundle = backup();
      edit(bundle, (snap, ws) => plant(snap, 'contact', ws, { email: id }));
      const before = everything(db);
      const r = restore(bundle);
      assert.deepEqual([r.ok, r.reason, r.references], [false, 'foreign_reference', 'contact'], JSON.stringify(r));
      assert.deepEqual(changed(before, everything(db)), []);
    }
  }));

test('holds: the scopes follow the schema: a table added, dropped and added again another way, and a second open book', () =>
  world(({ db }) =>
    world((second) => {
      const clause = (d) => workspaceRowsWhere(d, 'zz_probe', 'w').clause;
      assert.equal(clause(db), '1 = 0');
      db.exec('CREATE TABLE zz_probe (id TEXT PRIMARY KEY, a TEXT REFERENCES workspace(id))');
      assert.equal(clause(db), '"a" = ?');
      assert.equal(clause(second.db), '1 = 0', 'the other book has no such table');
      db.exec('DROP TABLE zz_probe; CREATE TABLE zz_probe (id TEXT PRIMARY KEY, b TEXT REFERENCES workspace(id))');
      assert.equal(clause(db), '"b" = ?');
      assert.equal(clause(db), '"b" = ?');
    }),
  ));
