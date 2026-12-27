/**
 * Independent critic (non-author), delta check on the repair of C1 to C8 (`bdefe47c1`). Findings assert the right behaviour, were
 * RED and are green since the repair (D6 is left open by name); held attacks are green. The report: the section "Delta check" of `docs/planning/critics/merged-restore-critic-2.md`.
 *
 * Synthetic by construction: invented names, muster.example addresses, per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeDiagnosticsPort } from '../../dist/api/support-actions.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { ADAPTERS } from '../../dist/core/mail/adapters.js';
import { connectMailStore } from '../../dist/core/mail/mailstore.js';
import { SHADOW_BUNDLE_NAME, shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `cm3-${++keys}`;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const PAYROLL_WORDS = /shadow|payroll-|Lohn-Testdaten|wage/i;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

/** One provisioned company in a real file; `payroll` gives it a payroll test file, `agentRestore` switches agent restores on. */
function world(t, { payroll = false, agentRestore = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-cm3-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const bookPath = join(dir, 'main', 'till.db');
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = bookPath;
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  t.after(() => {
    store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: fixedClock(AT), ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const run = (actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
  const ws = mintWorkspace(deps, 'Muster Garten AG', 'ws-a').workspaceId;
  must(run('studio', 'invite_member', { workspaceId: ws, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key() }), 'provision');
  if (payroll) must(run('studio', 'payroll_wagetype_set', { workspaceId: ws, number: '1000', name: 'Monatslohn Muster', idempotencyKey: key() }), 'payroll test file');
  const set = (k, value) => must(run('studio', 'settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key() }), k);
  if (agentRestore) set('access.agent_restore', 'on');
  const backup = (k = key()) => must(run('studio', 'create_backup', { workspaceId: ws, idempotencyKey: k }), 'backup').artifactRef;
  const seatAgent = (capabilities) => {
    const name = `Rolle ${++keys}`;
    const { roleId } = must(run('studio', 'define_role', { workspaceId: ws, name, capabilities, idempotencyKey: key() }), name);
    const { id } = store.db.prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'agent'").get(ws);
    must(run('studio', 'set_role', { workspaceId: ws, memberId: id, role: roleId }), name);
    return roleId;
  };
  const restore = (actor, source, more = {}) => run(actor, 'restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key(), ...(actor === 'agent' ? { reason: 'Stand prüfen' } : {}), ...more });
  const file = (id) => existsSync(shadowPathOf(bookPath, id));
  const stored = (id) => Object.fromEntries(store.db.prepare('SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? ORDER BY key').all(id).map((r) => [r.key, r.value_json]));
  return { dir, bookPath, store, deps, run, ws, set, backup, seatAgent, restore, file, stored };
}

const manifestOf = (bundle) => JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
/** Edit the bundle as any SQLite client can, and write its checksum again. */
function edit(bundle, act) {
  const path = join(bundle, 'data.sqlite');
  const snap = new Database(path);
  snap.pragma('foreign_keys = OFF');
  for (const gate of ['till_access_gate', 'till_owner_bound_gate']) snap.function(gate, { varargs: true }, () => 1);
  act(snap, snap.prepare('SELECT id FROM workspace').get().id);
  snap.close();
  reseal(bundle, 'data.sqlite');
}
function reseal(bundle, name) {
  const manifest = manifestOf(bundle);
  const bytes = readFileSync(join(bundle, name));
  manifest.files[name] = { sha256: sha(bytes), bytes: bytes.length };
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(manifest));
}
/** Plant one stored setting in the bundle, as a file made by hand carries it. */
const plant = (bundle, k, valueJson) =>
  edit(bundle, (snap, ws) => snap.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(ws, k, valueJson, AT, 'studio'));

const BASE = ['read_master_data', 'manage_data_export'];
const WAGES = ['hr.payroll', 'hr.sensitive'];


const flip = (path) => {
  const bytes = readFileSync(path);
  bytes[bytes.length - 5] ^= 0xff;
  writeFileSync(path, bytes);
};
/** A raw environment copy of the company, opened as its own ledger. */
function environment(t, w) {
  must(w.run('studio', 'env_create', { workspaceId: w.ws, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key() }), 'environment');
  must(w.run('studio', 'env_copy', { workspaceId: w.ws, source: 'main', target: 'dst', scope: `mandate:${w.ws}`, sanitize: 'raw', confirmed: true, idempotencyKey: key() }), 'raw copy');
  const path = join(w.deps.supportDir, 'environments', 'dst', 'till.db');
  process.env.TILL_DB_PATH = path;
  const store = new SqliteStore({ location: path, clock: fixedClock(AT) });
  t.after(() => store.close());
  const run = (actor, verb, input) => getAction(verb).run({ ...w.deps, store, actor }, input);
  const ws = store.db.prepare('SELECT id FROM workspace').pluck().all().find((id) => existsSync(shadowPathOf(path, id)));
  return { path, store, run, ws, backup: () => must(run('studio', 'create_backup', { workspaceId: ws, idempotencyKey: key() }), 'backup there').artifactRef };
}

/** Two mail folders under one address, both indexed, the older account first; `letters` names what lies in each. The files are named alike. */
function twoFolders(w, letters) {
  // Repair (F1): a folder whose letters do not say whose it is is asked about; this person answers with an account of its own.
  const connect = (ws, storePath) => {
    const ask = (more) => w.run('studio', 'mail_connect', { workspaceId: ws, adapter: 'thunderbird', storePath, address: 'a@muster.example', idempotencyKey: key(), ...more });
    const first = ask({});
    return must(first.reason === 'account_unclear' ? ask({ accountId: 'new' }) : first, 'connect').accountId;
  };
  const index = (ws, accountId) => must(w.run('studio', 'mail_reindex', { workspaceId: ws, accountId, idempotencyKey: key() }), 'index');
  const box = (name, ids) => {
    for (const f of ['cur', 'new', 'tmp']) mkdirSync(join(w.dir, name, 'INBOX', f), { recursive: true });
    for (const [i, id] of ids.entries()) writeFileSync(join(w.dir, name, 'INBOX', 'cur', `${i}.eml`), `From: b@muster.example\r\nTo: a@muster.example\r\nSubject: Brief ${id}\r\nMessage-ID: <${id}@muster.example>\r\nDate: Mon, 20 Jul 2026 08:00:00 +0000\r\n\r\nText ${id}\r\n`);
    return join(w.dir, name);
  };
  const paths = letters.map((ids, i) => box(`post${i}`, ids));
  const accounts = paths.map((p) => connect(w.ws, p));
  accounts.forEach((id, i) => {
    index(w.ws, id);
    w.store.db.prepare('UPDATE mail_account SET created_at = ? WHERE id = ?').run(`2026-01-0${i + 1}T00:00:00.000Z`, id);
  });
  const subjects = (accountId) => w.store.db.prepare('SELECT subject FROM mail_thread WHERE account_id = ? ORDER BY subject').pluck().all(accountId);
  return { connect, index, box, paths, subjects };
}
const accountsOf = (w, ws) => w.store.db.prepare('SELECT id, store_path FROM mail_account WHERE workspace_id = ? ORDER BY created_at, id').all(ws);

/** A company whose bank round fails every minute: `tick` runs a round, `log` switches the error log, `count` reads its entries. */
function failingRound(t, w) {
  const before = process.env.TILL_SUPPORT_DIR;
  process.env.TILL_SUPPORT_DIR = w.deps.supportDir;
  mkdirSync(w.deps.supportDir, { recursive: true });
  const prepare = w.store.db.prepare.bind(w.store.db);
  w.store.db.prepare = (sql) => {
    if (/FROM ebics_connection/.test(sql)) throw new Error('beispiel');
    return prepare(sql);
  };
  t.after(() => {
    delete w.store.db.prepare;
    if (before === undefined) delete process.env.TILL_SUPPORT_DIR;
    else process.env.TILL_SUPPORT_DIR = before;
  });
  const scheduler = createScheduler({ ...w.deps, diagnostics: makeDiagnosticsPort(w.deps.supportDir) }, { listWorkspaceIds: () => [w.ws], now: () => new Date('2026-07-20T10:00:00.000Z') });
  return {
    tick: () => scheduler.bankTickOnce(),
    log: (capture) => must(w.run('studio', 'set_diagnostics', { workspaceId: w.ws, capture }), 'log'),
    count: () => JSON.stringify(w.run('studio', 'get_diagnostics', { workspaceId: w.ws })).split('bank_round_failed').length - 1,
  };
}

// --- Findings -------------------------------------------------------------------------------------------------------

test('D1: one letter that lies in both folders does not send a folder to the account whose other letters lie elsewhere', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['gemeinsam', 'alt'], ['gemeinsam', 'neu']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  const took = m.connect(r.workspaceId, m.paths[1]);
  assert.deepEqual(m.subjects(took), ['Brief gemeinsam', 'Brief neu']);
});

test('D2: the last account still waiting does not take a folder none of its letters lie in', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['alt'], ['neu']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  m.connect(r.workspaceId, m.paths[1]);
  const third = m.box('post9', ['dritter']);
  const took = m.connect(r.workspaceId, third);
  m.index(r.workspaceId, took);
  const all = accountsOf(w, r.workspaceId).flatMap((a) => m.subjects(a.id));
  assert.ok(all.includes('Brief alt'), `after the reindex the copy knows ${JSON.stringify(all)}`);
});

test('D3: verify_backup of a payroll file the disk refuses to open does not name it to an agent without the rights', (t) => {
  const w = world(t, { payroll: true });
  w.seatAgent(BASE);
  const bundle = w.backup();
  const real = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => {
    if (String(path).endsWith(SHADOW_BUNDLE_NAME)) throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = w.run('agent', 'verify_backup', { source: bundle });
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
  assert.doesNotMatch(JSON.stringify(r), PAYROLL_WORDS);
});

test('D4: a replay with another company\'s bundle does not tell whether the first company\'s copy has a payroll file', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent(BASE);
  const other = mintWorkspace(w.deps, 'Beispiel Velo AG', 'ws-b').workspaceId;
  const run = (verb, input) => must(w.run('studio', verb, { workspaceId: other, idempotencyKey: key(), ...input }), verb);
  run('invite_member', { email: 'v.o@muster.example', role: 'viewer' });
  run('payroll_wagetype_set', { number: '1000', name: 'Eigen' });
  run('settings_set', { key: 'access.agent_restore', value: 'on' });
  const { id } = w.store.db.prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'agent'").get(other) ?? {};
  const { roleId } = run('define_role', { name: 'Lohnbüro', capabilities: [...BASE, ...WAGES] });
  must(w.run('studio', 'set_role', { workspaceId: other, memberId: id, role: roleId }), 'role');
  const theirs = run('create_backup', {}).artifactRef;
  const shared = { idempotencyKey: key(), newWorkspaceName: 'Kopie gemeinsam' };
  const first = must(w.restore('studio', w.backup(), shared), 'the owner');
  assert.equal(first.shadowCarried, true);
  const r = w.restore('agent', theirs, shared);
  assert.notEqual(r.shadowCarried, true, JSON.stringify(r));
});

test('D6: an error log switched off and on again the same day shows the next failing round', { todo: 'LOW, left open by name: the entry comes the next day; the scheduler does not hear of the switch' }, async (t) => {
  const round = failingRound(t, world(t));
  round.log(true);
  await round.tick();
  assert.equal(round.count(), 1, 'control');
  round.log(false);
  round.log(true);
  assert.equal(round.count(), 0, 'control: switching off empties the log');
  await round.tick();
  assert.equal(round.count(), 1);
});

// --- Third look, at `473471df1`: findings, red -------------------------------------------------------------------

test('E1: a folder all of an account\'s letters lie in goes to it, not to an older account that shares more letters and has most of its own elsewhere', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['g1', 'g2', 'g3', ...Array.from({ length: 20 }, (_, i) => `alt${i}`)], ['g1', 'g2']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  // The second folder has received another shared letter since the backup.
  m.box('post1', ['g1', 'g2', 'g3']);
  const took = m.connect(r.workspaceId, m.paths[1]);
  assert.deepEqual(m.subjects(took), ['Brief g1', 'Brief g2']);
});

test('E2: a strange folder that shares one letter does not take an account whose other letters lie elsewhere', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['rundbrief', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  const took = m.connect(r.workspaceId, m.box('post9', ['rundbrief', 'fremd']));
  m.index(r.workspaceId, took);
  const all = accountsOf(w, r.workspaceId).flatMap((a) => m.subjects(a.id));
  assert.ok(all.includes('Brief a1'), JSON.stringify(all));
});

test('E3: the only restored account takes its folder back also when each letter was fetched again and carries another transport line', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  const before = accountsOf(w, r.workspaceId).map((a) => a.id);
  const cur = join(w.dir, 'post0', 'INBOX', 'cur');
  for (const f of fs.readdirSync(cur)) writeFileSync(join(cur, f), `X-TUID: ${f}abc\r\n${fs.readFileSync(join(cur, f), 'utf8')}`);
  assert.ok(before.includes(m.connect(r.workspaceId, m.paths[0])), JSON.stringify(accountsOf(w, r.workspaceId)));
});

// --- Fourth look, at `94c0e4bba` -------------------------------------------------------------------------------------

/** `mail_connect` under the address of `twoFolders`, answered as it is. */
const connectAs = (w, ws, storePath, more = {}, actor = 'studio') => w.run(actor, 'mail_connect', { workspaceId: ws, adapter: 'thunderbird', storePath, address: 'a@muster.example', idempotencyKey: key(), ...more });

test('F1: a folder still being fetched on the new computer can go to the restored account the answer names', (t) => {
  const w = world(t);
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const m = twoFolders(w, [ids]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  // Repair: the unclear case answers without writing anything, as the critic suggested; it no longer opens an account first.
  const before = accountsOf(w, r);
  const early = connectAs(w, r, m.box('neu', ids.slice(0, 2)));
  assert.deepEqual([early.reason, early.waiting], ['account_unclear', [{ accountId: before[0].id, letters: 5, found: 2, newest: '2026-07-20T08:00:00.000Z', connected: false }]]);
  assert.deepEqual(accountsOf(w, r), before);
  const waiting = before[0].id;
  const named = connectAs(w, r, join(w.dir, 'neu'), { accountId: waiting });
  assert.deepEqual([named.ok, named.accountId], [true, waiting], JSON.stringify(named));
});

test('F2: an account that never read a letter does not take a folder in which letters of another waiting account lie', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3', 'a4', 'a5'], []]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const never = accountsOf(w, r)[1].id;
  assert.notEqual(connectAs(w, r, m.box('neu', ['a1', 'a2'])).accountId, never);
});

test('F3: a folder another account of the company uses is refused whatever the address or the spelling of the path (E04)', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1'], ['b1']]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const [, b] = accountsOf(w, r);
  m.connect(r, m.paths[0]);
  const spelled = connectAs(w, r, `${m.paths[0]}/`, { accountId: b.id });
  assert.equal(spelled.reason, 'folder_in_use', JSON.stringify(accountsOf(w, r)));
});

// --- Fifth look, at `feac9f191` -------------------------------------------------------------------------------------

test('G1: the restored account that is given its folder while the mail is still being fetched, as the form advises, keeps the drafts and the fields of its threads', (t) => {
  const w = world(t);
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const m = twoFolders(w, [ids]);
  must(w.run('studio', 'define_field', { workspaceId: w.ws, entityKind: 'mail_thread', key: 'dossier', labelI18n: { 'de-CH': 'Dossier', en: 'File' }, type: 'bool', idempotencyKey: key() }), 'field');
  const thread = (ws) => w.store.db.prepare("SELECT id FROM mail_thread WHERE workspace_id = ? AND subject = 'Brief a5'").pluck().get(ws);
  must(w.run('studio', 'set_field_value', { workspaceId: w.ws, entityKind: 'mail_thread', entityId: thread(w.ws), fieldKey: 'dossier', value: true, idempotencyKey: key() }), 'value');
  must(w.run('studio', 'mail_draft_write', { workspaceId: w.ws, threadId: thread(w.ws), body: 'Erfundene Antwort', idempotencyKey: key() }), 'draft');
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const has = () => ['mail_draft', 'custom_field_value'].map((table) => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ?`).pluck().get(r));
  assert.deepEqual(has(), [1, 1], 'control: the restore brought both');
  const [waiting] = accountsOf(w, r);
  const folder = m.box('neu', ids.slice(0, 2));
  assert.equal(connectAs(w, r, folder).reason, 'account_unclear', 'control');
  must(connectAs(w, r, folder, { accountId: waiting.id }), 'the answer the form advises');
  m.index(r, waiting.id); // the Studio sends it right after the answer
  m.box('neu', ids);
  m.index(r, waiting.id);
  assert.equal(m.subjects(waiting.id).length, 5, 'control: the letters are back');
  assert.deepEqual(has(), [1, 1]);
});

test('G2: an account that never read a letter does not take a folder of new letters while an account that knows letters waits', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3'], []]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const [knows] = accountsOf(w, r);
  const folder = m.box('neu', ['neuer1', 'neuer2']); // a mail program that fetches the newest letters first
  connectAs(w, r, folder);
  m.box('neu', ['neuer1', 'neuer2', 'a1', 'a2', 'a3']);
  assert.equal(connectAs(w, r, folder, { accountId: knows.id }).accountId, knows.id);
});

test('G3: the answer kept under a key does not list the accounts to a seat that may not read mail', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3']]);
  w.store.db.prepare("UPDATE mail_account SET store_path = '' WHERE workspace_id = ?").run(w.ws);
  w.seatAgent([...BASE, 'mail.write']);
  const folder = m.box('fremd', ['n1']);
  const shared = { idempotencyKey: key() };
  assert.equal(connectAs(w, w.ws, folder, shared).waiting.length, 1, 'control: the person');
  assert.equal(connectAs(w, w.ws, folder, {}, 'agent').waiting, undefined, 'control: a key of its own');
  assert.equal(connectAs(w, w.ws, folder, shared, 'agent').waiting, undefined);
});

test('G4: a folder in use is refused for another account of the address however the path is spelled (E04)', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1'], ['b1']]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const [, b] = accountsOf(w, r);
  m.connect(r, m.paths[0]);
  assert.equal(connectAs(w, r, `${w.dir}/./post0`, { accountId: b.id }).reason, 'folder_in_use');
});

test('G1, the rest: more than half there and nothing asked keeps the missing letters too; a letter that arrived and is deleted leaves the list; the setting removes what never came', (t) => {
  const w = world(t);
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const m = twoFolders(w, [ids]);
  const back = () => must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const read = (ws, id) => { const { indexed, removed, awaited } = must(w.run('studio', 'mail_reindex', { workspaceId: ws, accountId: id, idempotencyKey: key() }), 'read'); return { indexed, removed, awaited }; };
  const r = back();
  const [a] = accountsOf(w, r);
  const folder = m.box('neu', ids.slice(0, 3));
  assert.equal(must(connectAs(w, r, folder), 'three of five').accountId, a.id);
  assert.deepEqual(read(r, a.id), { indexed: 3, removed: 0, awaited: 2 });
  const threadOf = (subject) => w.store.db.prepare('SELECT id FROM mail_thread WHERE account_id = ? AND subject = ?').pluck().get(a.id, subject);
  const errorOf = (subject) => must(w.run('studio', 'mail_thread_get', { workspaceId: r, threadId: threadOf(subject) }), 'thread').messages[0].error;
  assert.deepEqual([errorOf('Brief a5'), errorOf('Brief a1')], ['message_awaited', undefined]);
  m.box('neu', ids);
  assert.deepEqual(read(r, a.id), { indexed: 5, removed: 0, awaited: 0 });
  rmSync(join(folder, 'INBOX', 'cur', '4.eml'));
  assert.deepEqual(read(r, a.id), { indexed: 4, removed: 1, awaited: 0 }, 'the mail client deleted it');

  const q = back();
  const [b] = accountsOf(w, q);
  must(connectAs(w, q, m.box('neu2', ids.slice(0, 3))), 'three of five');
  assert.equal(w.run('agent', 'settings_set', { workspaceId: q, key: 'mail.letters_not_arrived', value: 'remove', idempotencyKey: key() }).ok, false, 'a person decides');
  must(w.run('studio', 'settings_set', { workspaceId: q, key: 'mail.letters_not_arrived', value: 'remove', idempotencyKey: key() }), 'setting');
  assert.deepEqual(read(q, b.id), { indexed: 3, removed: 2, awaited: 0 });
});

test('G4, the rest: a link to a folder in use is that folder', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1']]);
  fs.symlinkSync(m.paths[0], join(w.dir, 'link'));
  assert.deepEqual([connectAs(w, w.ws, join(w.dir, 'link')).created, accountsOf(w, w.ws).length], [false, 1]);
});

// --- Attacks that held ----------------------------------------------------------------------------------------------

test('held: who hears which file is damaged, by book and seat', (t) => {
  const w = world(t, { payroll: true });
  const bare = mintWorkspace(w.deps, 'Beispiel Ohne Mitglieder', 'ws-c').workspaceId;
  must(w.run('studio', 'payroll_wagetype_set', { workspaceId: bare, number: '1000', name: 'Eigen', idempotencyKey: key() }), 'payroll test file');
  const provisioned = w.store.db.prepare('SELECT COUNT(*) FROM workspace_member WHERE workspace_id = ?').pluck();
  assert.deepEqual([provisioned.get(w.ws) > 0, provisioned.get(bare)], [true, 0], 'control');
  const heard = (ws, actor, name, elsewhere = false) => {
    const bundle = must(w.run('studio', 'create_backup', { workspaceId: ws, idempotencyKey: key() }), 'backup').artifactRef;
    flip(join(bundle, name));
    if (elsewhere) writeFileSync(join(bundle, 'manifest.json'), JSON.stringify({ ...manifestOf(bundle), workspaceId: 'ws_anderswo' }));
    const r = w.run(actor, 'verify_backup', { source: bundle });
    assert.deepEqual([r.error, r.reason], ['backup_corrupt', 'checksum_mismatch']);
    return r.file;
  };
  for (const file of [SHADOW_BUNDLE_NAME, 'data.sqlite']) {
    w.seatAgent([...BASE, 'hr.payroll']);
    assert.deepEqual([heard(w.ws, 'studio', file), heard(w.ws, 'agent', file)], [file, undefined], `here, with members, one right: ${file}`);
    w.seatAgent([...BASE, ...WAGES]);
    assert.equal(heard(w.ws, 'agent', file), file, `both rights: ${file}`);
    assert.deepEqual([heard(bare, 'studio', file), heard(bare, 'agent', file)], [file, undefined], `here, no members: ${file}`);
    assert.deepEqual([heard(w.ws, 'studio', file, true), heard(w.ws, 'agent', file, true)], [file, undefined], `not here: ${file}`);
  }
});

test('held: a retry says "carried" only for the file the restore brought, not for none and not for one begun since', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent(BASE);
  const bundle = w.backup();
  const input = { idempotencyKey: key(), newWorkspaceName: 'Kopie still' };
  const first = must(w.restore('agent', bundle, input), 'without the rights');
  assert.equal(must(w.restore('studio', bundle, input), 'the owner asks').shadowCarried, false);
  must(w.run('studio', 'payroll_wagetype_set', { workspaceId: first.workspaceId, number: '1000', name: 'Neu begonnen', idempotencyKey: key() }), 'begun since');
  assert.deepEqual([w.file(first.workspaceId), must(w.restore('studio', bundle, input), 'again').shadowCarried], [true, false]);
  assert.doesNotMatch(JSON.stringify(must(w.restore('agent', bundle, input), 'the agent again')), PAYROLL_WORDS);
});

test('held: with two accounts waiting, a folder with the letters of neither opens a new one, and each folder finds its own in any order', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['alt'], ['neu']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  const before = accountsOf(w, r.workspaceId).map((a) => a.id);
  assert.ok(!before.includes(m.connect(r.workspaceId, m.box('post8', ['fremd']))), 'a new account');
  assert.deepEqual([m.subjects(m.connect(r.workspaceId, m.paths[1])), m.subjects(m.connect(r.workspaceId, m.paths[0]))], [['Brief neu'], ['Brief alt']]);
});

test('held: a payroll file the disk cannot read stays out of an agent\'s restore, in silence without the rights', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  const bundle = w.backup();
  rmSync(join(bundle, SHADOW_BUNDLE_NAME));
  fs.symlinkSync(join(w.dir, 'nirgends'), join(bundle, SHADOW_BUNDLE_NAME));
  w.seatAgent(BASE);
  assert.doesNotMatch(JSON.stringify(must(w.restore('agent', bundle), 'without')), PAYROLL_WORDS);
  w.seatAgent([...BASE, ...WAGES]);
  assert.equal(must(w.restore('agent', bundle), 'with').shadowCarried, false);
  assert.equal(must(w.restore('studio', bundle), 'owner').shadowCarried, false);
});

test('held: a bank round that fails every minute is recorded once a day', async (t) => {
  const round = failingRound(t, world(t));
  round.log(true);
  for (let i = 0; i < 5; i += 1) await round.tick();
  assert.equal(round.count(), 1);
});

test('an account whose letters do not say so takes the folder when it is named; a stranger\'s account and a folder in use are refused', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3']]);
  const r = must(w.restore('studio', w.backup()), 'restore');
  const [waiting] = accountsOf(w, r.workspaceId);
  const [original] = accountsOf(w, w.ws);
  const connect = (storePath, accountId) => w.run('studio', 'mail_connect', { workspaceId: r.workspaceId, adapter: 'thunderbird', storePath, address: 'a@muster.example', ...(accountId === undefined ? {} : { accountId }), idempotencyKey: key() });
  assert.equal(connect(m.box('post7', ['neu1']), original.id).error, 'not_found', 'the source book\'s account');
  // Repair (F1): a strange folder is asked about, and an account of its own is an answer like the restored one.
  assert.equal(connect(m.box('post8', ['fremd'])).reason, 'account_unclear');
  const strange = must(connect(join(w.dir, 'post8'), 'new'), 'an account of its own');
  assert.equal(strange.created, true);
  assert.equal(connect(join(w.dir, 'post8'), waiting.id).reason, 'folder_in_use');
  const given = must(connect(join(w.dir, 'post7'), waiting.id), 'named');
  assert.deepEqual([given.accountId, given.created], [waiting.id, false]);
});

test('F2 and F3, the rest: an empty folder is asked about while an account that knows letters waits; the accounts of two addresses may share a folder', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3'], []]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const [knows, never] = accountsOf(w, r);
  const empty = connectAs(w, r, m.box('leer', []));
  assert.deepEqual([empty.reason, empty.waiting], ['account_unclear', [{ accountId: knows.id, letters: 3, found: 0, newest: '2026-07-20T08:00:00.000Z', connected: false }, { accountId: never.id, letters: 0, found: 0, newest: null, connected: false }]]);
  // Repair (G2): letters nobody knows may be the newest of the account that waits, so this is asked too.
  assert.equal(connectAs(w, r, m.box('andere', ['n1'])).reason, 'account_unclear');
  const own = must(connectAs(w, r, m.paths[0], { address: 'b@muster.example' }), 'another address');
  assert.equal(own.created, true);
  assert.equal(connectAs(w, r, m.paths[0]).accountId, knows.id);
});

test('F4: a seat that may not read mail is asked whose folder it is without being told an account', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3']]);
  const workspaceId = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const ask = (closed) => connectMailStore({ ...w.deps, workspaceId, capabilities: { assert: (c) => (c === closed ? { ok: false, error: 'permission_denied' } : { ok: true }) } }, { adapter: 'thunderbird', storePath: m.box('fremd', ['n1']), address: 'a@muster.example' });
  assert.deepEqual([ask(undefined).waiting.length, ask('mail.read')], [1, { ok: false, error: 'invalid_input', field: 'accountId', reason: 'account_unclear', newAccount: 'new' }]);
});

test('held: accountId tells nothing of another company: its account reads as an invented one, and nothing is written', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3']]);
  const [foreign] = accountsOf(w, w.ws);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const before = accountsOf(w, r);
  const strip = ({ accountId: _, ...rest }) => rest;
  const strange = m.box('fremd', ['n1']);
  const invented = connectAs(w, r, strange, { accountId: 'mailacc_erfunden' });
  assert.equal(invented.error, 'not_found');
  assert.deepEqual(strip(connectAs(w, r, strange, { accountId: foreign.id })), strip(invented));
  assert.deepEqual(accountsOf(w, r), before);
  const given = must(connectAs(w, r, m.paths[0]), 'the folder the other company uses');
  assert.deepEqual([given.accountId, given.created], [before[0].id, false]);
});

test('held: half of the letters is enough, copies of one letter count once, a tie goes to the older and the other folder to the other', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3', 'a4']]);
  const bundle = w.backup();
  // Repair (F1): below half the answer is the question, where it was a new account.
  const goes = (path) => connectAs(w, must(w.restore('studio', bundle), 'restore').workspaceId, path).ok;
  const copies = m.box('kopien', ['a1']);
  for (let i = 5; i < 9; i += 1) fs.copyFileSync(join(copies, 'INBOX', 'cur', '0.eml'), join(copies, 'INBOX', 'cur', `${i}.eml`));
  assert.deepEqual([goes(m.box('halb', ['a1', 'a2', 'x'])), goes(copies)], [true, false]);
  const w2 = world(t);
  const m2 = twoFolders(w2, [['a', 'b'], ['a', 'b']]);
  const r = must(w2.restore('studio', w2.backup()), 'restore').workspaceId;
  const ids = accountsOf(w2, r).map((a) => a.id);
  assert.deepEqual(m2.paths.map((p) => connectAs(w2, r, p).accountId), ids);
});

test('held: a letter without an id is known by its text', (t) => {
  const w = world(t);
  const folder = join(w.dir, 'ohne', 'INBOX');
  for (const f of ['cur', 'new', 'tmp']) mkdirSync(join(folder, f), { recursive: true });
  writeFileSync(join(folder, 'cur', '0.eml'), 'From: b@muster.example\r\nTo: a@muster.example\r\nSubject: Ohne\r\nDate: Mon, 20 Jul 2026 08:00:00 +0000\r\n\r\nText\r\n');
  const m = twoFolders(w, []);
  m.index(w.ws, m.connect(w.ws, join(w.dir, 'ohne')));
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  assert.deepEqual([connectAs(w, r, m.box('fremd', ['n1'])).reason, connectAs(w, r, join(w.dir, 'ohne')).created], ['account_unclear', false]);
});

test('held: a first connect without a restored account reads no letter, asks nothing and is one account however often it comes', (t) => {
  const w = world(t);
  const real = ADAPTERS.thunderbird.walk;
  let walks = 0;
  ADAPTERS.thunderbird.walk = (path) => {
    walks += 1;
    return real(path);
  };
  t.after(() => {
    ADAPTERS.thunderbird.walk = real;
  });
  const m = twoFolders(w, []);
  const first = connectAs(w, w.ws, m.box('eins', ['e1']));
  assert.deepEqual([first.created, connectAs(w, w.ws, join(w.dir, 'eins')).accountId], [true, first.accountId]);
  assert.deepEqual([connectAs(w, w.ws, m.box('zwei', ['z1'])).created, connectAs(w, w.ws, m.box('leer', [])).created, walks], [true, true, 0]);
});

test('held: beside a connected account only the waiting one is asked about, and the connected one keeps its folder', (t) => {
  const w = world(t);
  const m = twoFolders(w, [['a1', 'a2', 'a3'], ['b1', 'b2']]);
  const r = must(w.restore('studio', w.backup()), 'restore').workspaceId;
  const [a, b] = accountsOf(w, r);
  assert.deepEqual([connectAs(w, r, m.paths[0]).accountId, must(connectAs(w, r, m.paths[0], { accountId: 'new' }), 'new for a folder in use').accountId], [a.id, a.id]);
  assert.deepEqual(connectAs(w, r, m.box('fremd', ['f1'])).waiting, [{ accountId: b.id, letters: 2, found: 0, newest: '2026-07-20T08:00:00.000Z', connected: false }]);
  assert.equal(connectAs(w, r, m.paths[1]).accountId, b.id);
  assert.equal(connectAs(w, r, join(w.dir, 'fremd')).created, true, 'nobody waits any more');
});
