// @ts-check
/**
 * NON-AUTHOR CRITIC PROBES for the instance roles (M01 R1, US-M01.45 to .50 and .52), branch
 * `claude/build-instance-roles-r1-c`, reviewed head `df146245e`. Report:
 * `docs/planning/critics/instance-roles-r1-code-critic.md`.
 *
 * Synthetic by construction: every company, address and value below is invented here.
 *
 * A plain test asserts a guarantee the slice keeps on the reviewed head. A `todo` test asserts what a FINDING asks for:
 * node:test runs it and reports it red without failing the run; once the finding is fixed it passes (then drop `todo`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { handleRest } from '../../dist/api/rest.js';
import { INSTANCE_VERBS } from '../../dist/api/instance-actions.js';
import { wiredContext } from '../../dist/api/registry.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { freshDeps } from '../api/support.mjs';
import { asFileHolder, assign, call, day, FULL, instanceState, k, must, NONE, plantEntry, plantRole, refused, role, rolesWorld, seat, served, unassign } from './support.mjs';

const ADMIN = 'instance_admin';
const ADMINS = 'instance.admins';
const mail = (/** @type {string} */ name) => `${name}@muster.example`;
const by = (/** @type {string} */ value) => ({ by: 'email', value });
const set = (/** @type {any} */ deps, /** @type {string} */ key, /** @type {unknown} */ value) => call(deps, 'instance_settings_set', { key, value, idempotencyKey: k() });
const full = (/** @type {any} */ deps) => call(deps, 'instance_whoami').fullAdmin;

/** Run `body` with a private directory, which is also where backups land. */
function inDir(/** @type {(dir: string) => void} */ body) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r1-'));
  const was = process.env.TILL_BACKUP_DIR;
  process.env.TILL_BACKUP_DIR = dir;
  try {
    body(dir);
  } finally {
    if (was === undefined) delete process.env.TILL_BACKUP_DIR;
    else process.env.TILL_BACKUP_DIR = was;
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- H1: a workspace restore writes the instance tables --------------------------------------------------------------

/**
 * What the author of a bundle can do to it with any SQLite client: declare `table.column` a reference to `workspace`,
 * which makes the instance table look workspace-scoped to the loader, add a row, and write the checksum again (the
 * manifest's sha256 is a checksum, not a signature). The table and column NAMES stay TILL's, so the shape check passes.
 */
function craft(/** @type {string} */ bundle, /** @type {string} */ table, /** @type {string} */ column, /** @type {(db: any, ws: string) => void} */ plant) {
  const file = join(bundle, 'data.sqlite');
  const db = new Database(file);
  db.pragma('foreign_keys = OFF');
  const ws = /** @type {any} */ (db.prepare('SELECT id FROM workspace').get()).id;
  const ddl = /** @type {any} */ (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).sql;
  const scoped = ddl.replace(new RegExp(`(\\n\\s*${column}\\s+TEXT NOT NULL)`), '$1 REFERENCES workspace(id)');
  assert.notEqual(scoped, ddl, 'the reference was added');
  db.exec(`DROP TABLE ${table}`);
  db.exec(scoped);
  plant(db, ws);
  db.close();
  const path = join(bundle, 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const bytes = readFileSync(file);
  manifest.files['data.sqlite'] = { ...manifest.files['data.sqlite'], sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  writeFileSync(path, JSON.stringify(manifest));
}

test('H1: restoring a crafted backup of a company gives nobody an instance role', () => {
  inDir(() => {
    const { host, ws, ivo } = rolesWorld();
    const bundle = must(host, 'create_backup', { workspaceId: ws, idempotencyKey: k() }).artifactRef;
    craft(bundle, 'instance_role_assignment', 'assigned_by', (db, id) => {
      db.prepare("INSERT INTO instance_role_assignment (id, role_id, match_by, match_value, kind, assigned_at, assigned_by) VALUES ('x', 'instance_admin', 'email', ?, 'human', '2026-01-01', ?)").run(mail('ivo'), id);
    });
    const state = instanceState(host);
    assert.equal(full(ivo), false);
    // The person at the host brings a company back from a bundle somebody sent; refused or restored, no role comes with it.
    call(host, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie Probe AG', confirmed: true, idempotencyKey: k() });
    assert.equal(full(ivo), false, 'ivo administers the whole server, and the role log holds no row about it');
    assert.equal(instanceState(host), state);
  });
});

test('H1: a local client without the file grant, refused at every instance write, gets one through a restore', () => {
  inDir(() => {
    const { host, ws, ivo } = rolesWorld();
    const { localFiles: _grant, embedder: _embedder, ...lan } = host;
    refused(lan, 'instance_role_assign', { roleId: ADMIN, match: by(mail('ivo')) }, NONE);
    const bundle = must(host, 'create_backup', { workspaceId: ws, idempotencyKey: k() }).artifactRef;
    craft(bundle, 'instance_role_assignment', 'assigned_by', (db, id) => {
      db.prepare("INSERT INTO instance_role_assignment (id, role_id, match_by, match_value, kind, assigned_at, assigned_by) VALUES ('x', 'instance_admin', 'email', ?, 'human', '2026-01-01', ?)").run(mail('ivo'), id);
    });
    call(lan, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie Netz AG', confirmed: true, idempotencyKey: k() });
    assert.equal(full(ivo), false);
  });
});

test('H1: the same through instance_setting, on an install whose instance.admins has no row', () => {
  inDir(() => {
    const { host, ws } = rolesWorld();
    const bundle = must(host, 'create_backup', { workspaceId: ws, idempotencyKey: k() }).artifactRef;
    craft(bundle, 'instance_setting', 'updated_by', (db, id) => {
      db.prepare("INSERT INTO instance_setting (key, value_json, updated_at, updated_by) VALUES (?, ?, '2026-01-01', ?)").run(ADMINS, JSON.stringify(['fremd@nirgends.example']), id);
    });
    const target = asFileHolder(freshDeps());
    call(target, 'restore_backup', { source: bundle, newWorkspaceName: 'Kunde Probe AG', confirmed: true, idempotencyKey: k() });
    assert.deepEqual(must(target, 'instance_settings_get', { key: ADMINS }).setting.value, []);
  });
});

test('an honest backup carries no instance row, and restoring it moves none', () => {
  inDir(() => {
    const { host, ws } = rolesWorld();
    const bundle = must(host, 'create_backup', { workspaceId: ws, idempotencyKey: k() }).artifactRef;
    const db = new Database(join(bundle, 'data.sqlite'), { readonly: true });
    for (const table of ['instance_setting', 'instance_setting_change', 'instance_role', 'instance_role_assignment', 'instance_role_change', 'instance_idempotency']) {
      assert.equal(/** @type {any} */ (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n, 0, table);
    }
    db.close();
    const state = instanceState(host);
    must(host, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie Probe AG', confirmed: true, idempotencyKey: k() });
    assert.equal(instanceState(host), state);
  });
});

// --- the LOW findings ------------------------------------------------------------------------------------------------

test('L1: an address live in both homes (a TILL from before R1 listed a dated holder) can still be dated', () => {
  const { host, anna } = rolesWorld();
  assert.equal(assign(anna, ADMIN, mail('ivo'), { until: day(30) }).ok, true);
  // What the earlier version writes when a person adds the address there: the list and its log, nothing else.
  const list = JSON.stringify([mail('anna'), mail('beat'), mail('ivo')]);
  host.store.db.prepare('UPDATE instance_setting SET value_json = ? WHERE key = ?').run(list, ADMINS);
  host.store.db
    .prepare("INSERT INTO instance_setting_change (id, key, kind, new_value_json, actor, admin_by, agents_json, at) VALUES ('ichg_alt', ?, 'set', ?, ?, 'instance_admins', '[]', '2026-08-01')")
    .run(ADMINS, list, anna.actor);
  const r = assign(anna, ADMIN, mail('ivo'), { until: day(10) });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('L2: under close, an agent the removed admin named stops reading with that admin', () => {
  const { anna, beat, bot } = rolesWorld();
  assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
  assert.equal(set(beat, ADMINS, [mail('anna'), mail('beat'), mail('bot')]).ok, true);
  assert.equal(unassign(anna, `admins:${mail('beat')}`).ok, true);
  assert.equal(call(bot, 'instance_role_list').ok, false, 'the agent beat named still reads every area');
});

test('L3: a last day put inside match is refused, never dropped into an open-ended entry', () => {
  const { anna } = rolesWorld();
  const r = call(anna, 'instance_role_assign', { roleId: ADMIN, match: { ...by(mail('ivo')), until: day(5) }, idempotencyKey: k() });
  assert.equal(r.ok, false, `given with until ${r.until}`);
});

// --- what held -------------------------------------------------------------------------------------------------------

const WORKER = `
const [path, subject, verb, input, at, root] = process.argv.slice(1);
const { SqliteStore } = await import(root + 'dist/core/store/sqlite-store.js');
const { systemIdGen } = await import(root + 'dist/core/ids.js');
const { resolveServedActor } = await import(root + 'dist/api/session.js');
const { getAction } = await import(root + 'dist/api/registry.js');
const store = new SqliteStore({ location: path });
const id = resolveServedActor(store, subject);
const deps = { store, clock: { now: () => new Date().toISOString() }, ids: systemIdGen, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
while (Date.now() < Number(at)) {}
process.stdout.write(JSON.stringify(getAction(verb).run(deps, JSON.parse(input))));
`;

test('two admins removing each other from two processes on one file: exactly one or both stay, never none', async () => {
  const root = new URL('../../', import.meta.url).href;
  const off = (/** @type {string} */ name) => /** @type {[string, object]} */ (['instance_role_unassign', { assignmentId: `admins:${mail(name)}` }]);
  const only = (/** @type {string} */ name) => /** @type {[string, object]} */ (['instance_settings_set', { key: ADMINS, value: [mail(name)] }]);
  const date = (/** @type {string} */ name) => /** @type {[string, object]} */ (['instance_role_assign', { roleId: ADMIN, match: by(mail(name)), until: '2099-12-31' }]);
  /** @type {[[string, object], [string, object]][]} */
  const races = [[off('beat'), off('anna')], [off('anna'), off('beat')], [only('anna'), date('anna')], [date('beat'), only('beat')]];
  for (const [a, b] of races) {
    const dir = mkdtempSync(join(tmpdir(), 'till-critic-r1-'));
    try {
      const path = join(dir, 'till.db');
      const open = () => asFileHolder({ store: new SqliteStore({ location: path }), clock: { now: () => new Date().toISOString() }, ids: systemIdGen });
      const host = open();
      const ws = must(host, 'create_workspace', { name: 'Muster Rennen AG', idempotencyKey: k() }).workspaceId;
      for (const name of ['anna', 'beat']) seat(host, host, ws, mail(name));
      assert.equal(set(host, ADMINS, [mail('anna'), mail('beat')]).ok, true);
      host.store.close();
      const at = String(Date.now() + 2500);
      const run = (/** @type {string} */ me, /** @type {[string, object]} */ [verb, input]) =>
        new Promise((resolve) => {
          const p = spawn(process.execPath, ['--input-type=module', '-e', WORKER, path, mail(me), verb, JSON.stringify({ ...input, idempotencyKey: `${me}-1` }), at, root]);
          let out = '';
          p.stdout.on('data', (d) => (out += d));
          p.on('close', () => resolve(out));
        });
      const answers = await Promise.all([run('anna', a), run('beat', b)]);
      for (const x of answers) {
        const r = JSON.parse(String(x));
        assert.ok(r.ok === true || ['permission_denied', 'last_instance_admin', 'self_bound'].includes(r.error), String(x));
      }
      const after = open();
      assert.ok(['anna', 'beat'].filter((name) => full(served(after, mail(name)))).length >= 1, `${JSON.stringify([a, b])}: nobody administers the instance: ${answers.join(' | ')}`);
      after.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('the last day ends at midnight in Zurich, over both clock changes, and an assign judges the same second', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T12:00:00Z') });
  const to = (/** @type {string} */ iso) => t.mock.timers.setTime(Date.parse(iso));
  const { anna, ivo } = rolesWorld();
  const id = role(anna, 'Revision', ['roles_read']);
  /** @type {[string, string, string][]} */
  const ends = [
    ['2027-03-28', '2027-03-28T21:59:59.999Z', '2027-03-28T22:00:00.000Z'],
    ['2027-10-31', '2027-10-31T22:59:59.999Z', '2027-10-31T23:00:00.000Z'],
    ['2027-12-31', '2027-12-31T22:59:59.999Z', '2027-12-31T23:00:00.000Z'],
  ];
  for (const [until, last, over] of ends) {
    to('2027-01-01T12:00:00Z');
    assert.equal(assign(anna, id, mail('ivo'), { until }).ok, true);
    to(last);
    assert.equal(call(ivo, 'instance_role_list').ok, true, `${until}: the last second`);
    assert.equal(assign(anna, id, `a${until}@muster.example`, { until }).ok, true, `${until} is today`);
    to(over);
    assert.deepEqual([call(ivo, 'instance_role_list').error, call(ivo, 'instance_whoami').adminBy], ['permission_denied', null], `${until}: over`);
    assert.equal(assign(anna, id, `b${until}@muster.example`, { until }).reason, 'past');
  }
});

test('a dated holder replays nothing after its end, and its old key opens no door', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T12:00:00Z') });
  const { anna, support } = rolesWorld();
  const row = assign(anna, ADMIN, mail('support'), { until: '2027-01-02' }).assignmentId;
  t.mock.timers.setTime(Date.parse('2027-01-02T23:00:00Z'));
  refused(support, 'instance_role_unassign', { assignmentId: row }, NONE);
  refused(support, 'instance_role_assign', { roleId: ADMIN, match: by(mail('support')) }, NONE);
  refused(support, 'instance_settings_list', {}, NONE);
});

/** Every kind of caller, and one input or more for each verb of the instance verb table. */
function matrix() {
  const w = rolesWorld();
  const { host, ws, anna, ivo, support, bot } = w;
  assert.equal(set(host, ADMINS, [mail('anna'), mail('beat'), mail('bot')]).ok, true);
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  const revision = role(anna, 'Revision', ['roles_read']);
  const leer = role(anna, 'Leer', ['people_read']);
  const ivoRow = assign(anna, betrieb, mail('ivo')).assignmentId;
  const supportRow = assign(anna, ADMIN, mail('support'), { until: day(0) }).assignmentId;
  const rita = seat(host, host, ws, mail('rita'));
  assert.equal(assign(anna, revision, mail('rita')).ok, true);
  const carla = seat(host, host, ws, mail('carla'), 'human', 'owner');
  const { localFiles: _grant, ...lan } = host;
  const inputs = /** @type {Record<string, Record<string, unknown>[]>} */ ({
    instance_settings_list: [{}],
    instance_settings_get: [{ key: ADMINS }, { key: 'instance.gibtsnicht' }, {}],
    instance_settings_history: [{}, { key: ADMINS }],
    instance_settings_set: [{ key: 'instance.require_reason', value: 'optional' }],
    instance_settings_reset: [{ key: 'instance.require_reason' }],
    instance_role_list: [{}],
    instance_role_get: [{ roleId: betrieb }],
    instance_role_history: [{}],
    instance_role_define: [{ name: 'Neu', rights: ['roles_read'] }],
    instance_role_retire: [{ roleId: leer }],
    instance_role_assign: [{ roleId: leer, match: by('neu@nirgends.example') }],
    instance_role_unassign: [{ assignmentId: ivoRow }, { assignmentId: supportRow }, { assignmentId: `admins:${mail('anna')}` }, { assignmentId: 'gibtsnicht' }],
    instance_whoami: [{}],
  });
  return { ...w, seats: { host, anna, ivo, support, rita, carla, bot, agent: { ...host, actor: 'agent' }, lan }, inputs };
}

test('explain_permission answers the door of the real call, for every verb of the table and every kind of caller', () => {
  const { host, ws, seats, inputs } = matrix();
  assert.deepEqual(Object.keys(inputs).sort(), Object.keys(INSTANCE_VERBS).sort(), 'every verb is asked');
  for (const [who, deps] of Object.entries(seats)) {
    for (const [verb, list] of Object.entries(inputs)) {
      for (const given of list) {
        const input = INSTANCE_VERBS[verb]?.access === 'write' ? { ...given, idempotencyKey: k() } : given;
        const told = must(deps, 'explain_permission', { workspaceId: ws, verb, input });
        host.store.db.exec('SAVEPOINT probe');
        const real = /** @type {any} */ (handleRest(verb, input, deps).body);
        host.store.db.exec('ROLLBACK TO probe; RELEASE probe');
        const at = `${who} ${verb} ${JSON.stringify(given)}: told ${JSON.stringify(told)}, real ${JSON.stringify(real)}`;
        if (['permission_denied', 'human_only'].includes(real.error)) {
          assert.equal(told.verdict, 'refuse', at);
          assert.deepEqual([told.reason, told.refusal?.needs, told.refusal?.role, told.refusal?.reason], [real.error, real.needs, real.role, real.reason], at);
        } else assert.notEqual(told.verdict, 'refuse', at);
      }
    }
  }
});

test('call_tool, asked by its own field, dispatches no role write for anybody and no read the seat does not hold', () => {
  const { host, seats, inputs } = matrix();
  const state = instanceState(host);
  for (const [who, deps] of Object.entries(seats)) {
    for (const [verb, row] of Object.entries(INSTANCE_VERBS)) {
      const r = call(deps, 'call_tool', { name: verb, args: { ...inputs[verb]?.[0], ...(row.access === 'write' ? { idempotencyKey: k() } : {}) } });
      if (row.access === 'write') assert.deepEqual([r.error, r.reason], ['call_tool_not_dispatchable', 'human_only'], `${who} ${verb}`);
      else assert.equal(r.ok, call(deps, verb, inputs[verb]?.[0]).ok, `${who} ${verb}`);
    }
  }
  assert.equal(instanceState(host), state);
});

test('a drafted role write, planted past the gate, is no way in: approved by an owner or by a full admin it writes nothing', () => {
  const { host, ws, anna, bot } = rolesWorld();
  const carla = seat(host, host, ws, mail('carla'), 'human', 'owner');
  const payload = { roleId: ADMIN, match: by('bot2@muster.example'), idempotencyKey: 'd-1' };
  const draft = /** @type {any} */ (enqueueDraftedAction(wiredContext(bot, ws), { actionTool: 'instance_role_assign', payload, dialCapability: null, idempotencyKey: 'd-1' }));
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const state = instanceState(host);
  for (const person of [carla, anna]) assert.equal(call(person, 'approve_drafted_action', { workspaceId: ws, actionId: draft.actionId }).ok, false);
  assert.equal(instanceState(host), state);
});

test('no field of the input moves the caller: identity, grant and replay markers are the host\'s', () => {
  const { anna, ivo, bot } = matrix();
  const forged = { actor: anna.actor, subject: mail('anna'), identitySource: 'local_client', fileHolder: true, localFiles: { home: '/' }, governed: false, replay: false, adminBy: 'file_holder' };
  refused(ivo, 'instance_role_assign', { roleId: ADMIN, match: by('x@nirgends.example'), ...forged }, FULL);
  refused(bot, 'instance_settings_set', { key: ADMINS, value: ['x@nirgends.example'], ...forged }, { error: 'human_only' });
  assert.equal(call(ivo, 'instance_whoami', forged).adminBy, 'instance_role');
});

test('a refusal tells a lesser holder and an outsider nothing about an entry, an address or a role', () => {
  const { ivo, betrieb, carla } = (() => {
    const m = matrix();
    return { ivo: m.ivo, betrieb: m.inputs.instance_role_get?.[0]?.roleId, carla: m.seats.carla };
  })();
  const bare = (/** @type {any} */ deps, /** @type {string} */ verb, /** @type {Record<string, unknown>} */ input) => JSON.stringify(call(deps, verb, { ...input, idempotencyKey: k() }));
  for (const deps of [ivo, carla]) {
    assert.equal(bare(deps, 'instance_role_unassign', { assignmentId: `admins:${mail('anna')}` }), bare(deps, 'instance_role_unassign', { assignmentId: 'admins:niemand@nirgends.example' }));
    assert.equal(bare(deps, 'instance_role_get', { roleId: betrieb }), bare(deps, 'instance_role_get', { roleId: 'irole_999' }));
    assert.equal(bare(deps, 'instance_role_assign', { roleId: betrieb, match: by(mail('bot')) }), bare(deps, 'instance_role_assign', { roleId: betrieb, match: by('niemand@nirgends.example') }));
  }
});

test('idempotent on ROWS: a replay of each write adds no row to any instance table, and a second seat gets its own act', () => {
  const { host, anna, beat, support } = rolesWorld();
  const define = { name: 'Betrieb', rights: ['operations_read'], idempotencyKey: 'same' };
  const roleId = must(anna, 'instance_role_define', define).roleId;
  const row = must(anna, 'instance_role_assign', { roleId, match: by(mail('ivo')), idempotencyKey: 'same' }).assignmentId;
  const steps = /** @type {[string, Record<string, unknown>][]} */ ([
    ['instance_role_define', define],
    ['instance_role_assign', { roleId, match: by(mail('ivo')), idempotencyKey: 'same' }],
    ['instance_role_unassign', { assignmentId: row, idempotencyKey: 'same' }],
    ['instance_role_retire', { roleId, idempotencyKey: 'same' }],
    ['instance_settings_set', { key: ADMINS, value: [mail('anna'), mail('beat'), mail('support')], idempotencyKey: 'same' }],
    ['instance_settings_reset', { key: 'instance.admins', idempotencyKey: 'same' }],
  ]);
  for (const [verb, input] of steps) {
    const deps = verb === 'instance_settings_reset' ? host : anna;
    const first = must(deps, verb, input);
    const state = instanceState(host);
    assert.deepEqual(must(deps, verb, input), first, verb);
    assert.equal(instanceState(host), state, `${verb}: the replay wrote a row`);
    if (verb === 'instance_settings_set') {
      // The same key from another seat, with other arguments: its own act, never anna's answer.
      const other = must(beat, verb, { key: 'instance.require_reason', value: 'optional', idempotencyKey: 'same' });
      assert.deepEqual([other.key, other.changed], ['instance.require_reason', true]);
      assert.equal(full(support), true);
    }
  }
});

test('the role log refuses UPDATE, DELETE and REPLACE by plain SQL, inside a transaction too', () => {
  const { host } = rolesWorld();
  const { db } = host.store;
  const before = JSON.stringify(db.prepare('SELECT * FROM instance_role_change ORDER BY rowid').all());
  for (const sql of [
    "UPDATE instance_role_change SET reason = 'x'",
    'DELETE FROM instance_role_change',
    "INSERT OR REPLACE INTO instance_role_change (id, kind, role_id, actor, admin_by, at) VALUES ('irchg_1', 'retire', 'x', 'x', 'file_holder', 'x')",
  ]) {
    assert.throws(() => db.transaction(() => db.prepare(sql).run())(), /append_only/, sql);
  }
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM instance_role_change ORDER BY rowid').all()), before);
});

test('a book from before R1 (no role tables, no roles_json) opens with its admins as they were, and close knows who gave what', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r1-'));
  try {
    const path = join(dir, 'till.db');
    const open = () => asFileHolder({ store: new SqliteStore({ location: path }), clock: { now: () => '2026-12-01T00:00:00.000Z' }, ids: systemIdGen });
    let host = open();
    const ws = must(host, 'create_workspace', { name: 'Muster Alt AG', idempotencyKey: k() }).workspaceId;
    for (const name of ['anna', 'beat']) seat(host, host, ws, mail(name));
    assert.equal(set(host, ADMINS, [mail('anna'), mail('beat')]).ok, true);
    const before = must(served(host, mail('anna')), 'instance_settings_get', { key: ADMINS });
    host.store.close();
    const raw = new Database(path);
    for (const table of ['instance_role', 'instance_role_assignment', 'instance_role_change']) raw.exec(`DROP TABLE ${table}`);
    raw.exec('ALTER TABLE instance_setting_change DROP COLUMN roles_json');
    raw.close();
    host = open();
    const anna = served(host, mail('anna'));
    assert.deepEqual(must(anna, 'instance_settings_get', { key: ADMINS }), before);
    assert.deepEqual([full(anna), full(served(host, mail('beat'))), full(host)], [true, true, true]);
    assert.deepEqual(must(anna, 'instance_role_history').changes, []);
    assert.deepEqual(must(anna, 'instance_role_get', { roleId: ADMIN }).role.entries.map((/** @type {any} */ e) => [e.value, e.assignedBy]), [[mail('anna'), 'file_holder'], [mail('beat'), 'file_holder']]);
    assert.equal(unassign(anna, `admins:${mail('beat')}`).ok, true);
    refused(anna, 'instance_role_unassign', { assignmentId: `admins:${mail('anna')}` }, { error: 'last_instance_admin' });
    host.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- mutants the slice's own suite lets live (each checked against the mutant it names) --------------------------------

test('a plugin call under a named agent reads nothing either (MC15: matchCaller without its plugin leg)', () => {
  const { host, bot } = rolesWorld();
  assert.equal(set(host, ADMINS, [mail('anna'), mail('beat'), mail('bot')]).ok, true);
  assert.equal(call(bot, 'instance_role_list').ok, true, 'the agent itself reads');
  const inside = withinPluginCall(bot.actor, () => [call(bot, 'instance_role_list'), call(bot, 'instance_settings_list'), call(bot, 'instance_whoami')]);
  assert.deepEqual([inside[0].error, inside[1].error, inside[2].adminBy], ['permission_denied', 'permission_denied', null]);
});

test('a lesser holder gives up its own role on an instance with no person as full admin (MC14: the floor asked of everybody)', () => {
  const { host, anna, ivo } = rolesWorld();
  const row = assign(anna, role(anna, 'Betrieb', ['operations_read']), mail('ivo')).assignmentId;
  assert.equal(call(host, 'instance_settings_reset', { key: ADMINS, idempotencyKey: k() }).ok, true);
  const r = unassign(ivo, row);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('a retry answers its first result after reasons became required (MC12: the reason asked before the memo)', () => {
  const { anna } = rolesWorld();
  const input = { name: 'Betrieb', rights: ['operations_read'], idempotencyKey: 'retry' };
  const first = must(anna, 'instance_role_define', input);
  assert.equal(set(anna, 'instance.require_reason', 'all').ok, true);
  assert.deepEqual(call(anna, 'instance_role_define', input), first);
});

test('a role whose only entry has expired is still in use (US-M01.46; MC35: only entries in force counted)', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T12:00:00Z') });
  const { anna } = rolesWorld();
  const roleId = role(anna, 'Revision', ['roles_read']);
  const row = assign(anna, roleId, mail('ivo'), { until: '2027-01-02' }).assignmentId;
  t.mock.timers.setTime(Date.parse('2027-01-05T12:00:00Z'));
  refused(anna, 'instance_role_retire', { roleId }, { error: 'role_in_use' });
  assert.equal(unassign(anna, row).ok, true);
  assert.equal(call(anna, 'instance_role_retire', { roleId, idempotencyKey: k() }).ok, true);
});

test('an admin revives no retired role an entry names it in (MC23: a retired role counted as giving its rights already)', () => {
  const { host, anna, beat } = rolesWorld();
  plantRole(host, 'irole_alt', ['operations_read']);
  host.store.db.prepare("UPDATE instance_role SET retired_at = '2026-02-01' WHERE id = 'irole_alt'").run();
  plantEntry(host, { id: 'irole_a_alt', roleId: 'irole_alt', by: 'email', value: mail('anna') });
  const revive = { roleId: 'irole_alt', name: 'Alt', rights: ['operations_read'] };
  refused(anna, 'instance_role_define', revive, { error: 'self_bound' });
  assert.equal(call(beat, 'instance_role_define', { ...revive, idempotencyKey: k() }).ok, true, 'another admin may');
});
