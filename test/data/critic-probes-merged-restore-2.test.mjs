/**
 * Independent critic (non-author), round 2, on the repair of A1 to A5 and B1 to B5 (merged restore, one branch). Findings assert the
 * right behaviour, were RED and are green since the repair (one line rewritten, marked `Repair:`); held attacks are green. The report: `docs/planning/critics/merged-restore-critic-2.md`.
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
import { autoSyncConnections, autoSyncDecision } from '../../dist/core/banking/ebics/autoSync.js';
import { makeContext } from '../../dist/core/context.js';
import { ADAPTERS, bodySha256 } from '../../dist/core/mail/adapters.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SHADOW_BUNDLE_NAME, shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `cm2-${++keys}`;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const PAYROLL_WORDS = /shadow|payroll-|Lohn-Testdaten|wage/i;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

/** One provisioned company in a real file; `payroll` gives it a payroll test file, `agentRestore` switches agent restores on. */
function world(t, { payroll = false, agentRestore = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-cm2-'));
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

// --- Findings -------------------------------------------------------------------------------------------------------

test('C1: a payroll file the disk cannot read does not keep the books back (R-L55: "damaged, unreadable")', (t) => {
  const w = world(t, { payroll: true });
  const bundle = w.backup();
  const real = fs.copyFileSync;
  fs.copyFileSync = (from, ...rest) => {
    if (String(from).endsWith(SHADOW_BUNDLE_NAME)) throw Object.assign(new Error('EIO: i/o error, copyfile'), { code: 'EIO' });
    return real(from, ...rest);
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = w.restore('studio', bundle);
  } finally {
    fs.copyFileSync = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual([r.ok, r.shadowCarried], [true, false], JSON.stringify(r));
});

test('C2: verify_backup answers a caller without the payroll rights the same shape whichever file is damaged', (t) => {
  const w = world(t, { payroll: true });
  w.seatAgent(BASE);
  const damaged = (name) => {
    const bundle = w.backup();
    flip(join(bundle, name));
    return Object.keys(w.run('agent', 'verify_backup', { source: bundle })).sort();
  };
  assert.deepEqual(damaged(SHADOW_BUNDLE_NAME), damaged('data.sqlite'), 'only a damaged payroll file is left unnamed, which names it');
});

test('C3: a retried restore does not say the wages stayed behind while they stand in the copy', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent([...BASE, ...WAGES]);
  const bundle = w.backup();
  const byAgent = { idempotencyKey: key(), newWorkspaceName: 'Kopie eins' };
  const byPerson = { idempotencyKey: key(), newWorkspaceName: 'Kopie zwei' };
  assert.equal(must(w.restore('agent', bundle, byAgent), 'agent').shadowCarried, true);
  assert.equal(must(w.restore('studio', bundle, byPerson), 'person').shadowCarried, true);
  const said = [];
  const again = (who, input) => {
    const r = must(w.restore(who, bundle, input), 'again');
    if (w.file(r.workspaceId) !== r.shadowCarried) said.push(`${who}: shadowCarried ${r.shadowCarried}, file ${w.file(r.workspaceId)}`);
  };
  flip(join(bundle, SHADOW_BUNDLE_NAME)); // the backup went bad after the restore
  again('agent', byAgent);
  again('studio', byPerson);
  assert.deepEqual(said, []);
});

test('C4: with two folders under one address, the folder a person connects goes to the account whose letters lie in it', (t) => {
  const w = world(t);
  const box = (name, id) => {
    for (const f of ['cur', 'new', 'tmp']) mkdirSync(join(w.dir, name, 'INBOX', f), { recursive: true });
    writeFileSync(join(w.dir, name, 'INBOX', 'cur', `${id}.eml`), `From: b@muster.example\r\nTo: a@muster.example\r\nSubject: ${name}\r\nMessage-ID: <${id}@muster.example>\r\nDate: Mon, 20 Jul 2026 08:00:00 +0000\r\n\r\nText ${name}\r\n`);
    return join(w.dir, name);
  };
  const connect = (ws, storePath) => must(w.run('studio', 'mail_connect', { workspaceId: ws, adapter: 'thunderbird', storePath, address: 'a@muster.example', idempotencyKey: key() }), 'connect').accountId;
  const index = (ws, accountId) => must(w.run('studio', 'mail_reindex', { workspaceId: ws, accountId, idempotencyKey: key() }), 'index');
  const [older, newer] = [box('alt', 'm1'), box('neu', 'm2')];
  const first = connect(w.ws, older);
  index(w.ws, first);
  w.store.db.prepare("UPDATE mail_account SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(first);
  index(w.ws, connect(w.ws, newer));
  const r = must(w.restore('studio', w.backup()), 'restore');
  const took = connect(r.workspaceId, newer);
  assert.deepEqual(w.store.db.prepare('SELECT subject FROM mail_thread WHERE account_id = ?').pluck().all(took), ['neu']);
});

test('C5: a bank connection activated in the restored company is fetched daily as the backup had it, or the answer says it is not', (t) => {
  const w = world(t);
  const bundle = w.backup();
  edit(bundle, (snap, ws) =>
    snap.prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, created_at, updated_at) VALUES ('ebc_x', ?, 'https://bank.muster.example/ebics', 'MUSTER', 'P1', 'U1', 'pending_bank_activation', ?, ?)").run(ws, AT, AT),
  );
  const r = must(w.restore('studio', bundle), 'restore');
  w.store.db.prepare("UPDATE ebics_connection SET state = 'active' WHERE workspace_id = ?").run(r.workspaceId); // a person finished it
  const ctx = makeContext(w.store, { workspaceId: r.workspaceId, actor: 'system', clock: w.deps.clock, ids: w.deps.ids });
  const [connection] = autoSyncConnections(ctx);
  const { due, reason } = autoSyncDecision(ctx, connection, '2026-07-20T10:00:00.000Z');
  // Repair: the answer says it is not, by the name of the whole rhythm; the test's own title allows either.
  assert.deepEqual([due, reason, r.settingsLeftOut?.[0]?.label.en], [false, 'off', 'Automatic bank fetch']);
});

test('C6: a person who turns the error log on because a bank round fails sees the failure on the next round', async (t) => {
  const w = world(t);
  const support = process.env.TILL_SUPPORT_DIR;
  process.env.TILL_SUPPORT_DIR = w.deps.supportDir; // the log's own verbs read this one, never the folder of the person running the test
  t.after(() => (support === undefined ? delete process.env.TILL_SUPPORT_DIR : (process.env.TILL_SUPPORT_DIR = support)));
  mkdirSync(w.deps.supportDir, { recursive: true });
  const diagnostics = makeDiagnosticsPort(w.deps.supportDir);
  const prepare = w.store.db.prepare.bind(w.store.db);
  w.store.db.prepare = (sql) => {
    if (/FROM ebics_connection/.test(sql)) throw new Error('unreadable row');
    return prepare(sql);
  };
  t.after(() => delete w.store.db.prepare);
  const scheduler = createScheduler({ ...w.deps, diagnostics }, { listWorkspaceIds: () => [w.ws] });
  const logged = () => JSON.stringify(must(w.run('studio', 'get_diagnostics', { workspaceId: w.ws }), 'log')).includes('bank_round_failed');
  await scheduler.bankTickOnce(); // recording is off, as by default
  must(w.run('studio', 'set_diagnostics', { workspaceId: w.ws, capture: true }), 'on');
  await scheduler.bankTickOnce();
  const sameDay = logged();
  await createScheduler({ ...w.deps, diagnostics }, { listWorkspaceIds: () => [w.ws] }).bankTickOnce();
  assert.deepEqual([sameDay, logged()], [true, true], 'the second value is the control: TILL started anew records it');
});

test('C7: inside an environment verify_backup judges the agent where its restore is judged, in the source book', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent(BASE);
  const env = environment(t, w);
  const bundle = env.backup();
  flip(join(bundle, SHADOW_BUNDLE_NAME));
  assert.doesNotMatch(JSON.stringify(env.run('agent', 'verify_backup', { source: bundle })), PAYROLL_WORDS);
});

// --- Attacks that held ----------------------------------------------------------------------------------------------

test('held: in an environment an agent takes the wages only with both rights in the source book, a replay of the owner\'s key included', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent([...BASE, 'hr.payroll']);
  const env = environment(t, w);
  const bundle = env.backup();
  const input = () => ({ source: bundle, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', idempotencyKey: key() });
  const shared = input();
  assert.equal(must(env.run('studio', 'restore_backup', shared), 'owner').shadowCarried, true);
  assert.doesNotMatch(JSON.stringify(must(env.run('agent', 'restore_backup', shared), 'replay')), PAYROLL_WORDS);
  const without = must(env.run('agent', 'restore_backup', input()), 'without');
  assert.deepEqual([PAYROLL_WORDS.test(JSON.stringify(without)), existsSync(shadowPathOf(env.path, without.workspaceId))], [false, false]);
  process.env.TILL_DB_PATH = w.bookPath;
  w.seatAgent([...BASE, ...WAGES]);
  process.env.TILL_DB_PATH = env.path;
  assert.equal(must(env.run('agent', 'restore_backup', input()), 'with').shadowCarried, true);
});

test('held: a payroll file under another spelling, beside a journal, or a folder of that name: the books come back, the agent hears nothing', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent(BASE);
  const ways = [
    (b) => fs.renameSync(join(b, SHADOW_BUNDLE_NAME), join(b, SHADOW_BUNDLE_NAME.toUpperCase())),
    (b) => writeFileSync(join(b, `${SHADOW_BUNDLE_NAME}-journal`), 'daneben'),
    (b) => {
      rmSync(join(b, SHADOW_BUNDLE_NAME));
      mkdirSync(join(b, SHADOW_BUNDLE_NAME));
      writeFileSync(join(b, SHADOW_BUNDLE_NAME, 'x'), 'x');
    },
  ];
  for (const way of ways) {
    const bundle = w.backup();
    way(bundle);
    assert.doesNotMatch(JSON.stringify(must(w.restore('agent', bundle), 'agent')), PAYROLL_WORDS);
    must(w.restore('studio', bundle), 'owner');
  }
  const bundle = w.backup();
  writeFileSync(join(bundle, 'data.sqlite-wal'), 'daneben');
  assert.equal(w.restore('studio', bundle).reason, 'unexpected_file', 'control: a journal beside the books still refuses');
});

test('held: a bundle from before the new column restores', (t) => {
  const w = world(t);
  const bundle = w.backup();
  edit(bundle, (snap) => snap.exec('ALTER TABLE backups DROP COLUMN payroll_sha256'));
  const m = manifestOf(bundle);
  delete m.schemaFingerprint;
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(m));
  must(w.restore('studio', bundle), 'restore');
});

test('held: a place written as bytes, a space or a dot is left out like any other, for an agent\'s restore too', (t) => {
  const w = world(t, { agentRestore: true });
  w.seatAgent(BASE);
  const insert = (db, ws, id, path, state) => {
    db.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, created_at, updated_at) VALUES (?, ?, 'thunderbird', 'a@muster.example', ?, ?, ?)").run(`mailacc_${id}`, ws, path, AT, AT);
    db.prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, auto_sync_mode, created_at, updated_at) VALUES (?, ?, 'https://bank.muster.example/ebics', ?, 'P1', 'U1', ?, 'daily', ?, ?)").run(`ebc_${id}`, ws, `M${id}`, state, AT, AT);
  };
  const landed = (r) => [
    w.store.db.prepare('SELECT DISTINCT store_path FROM mail_account WHERE workspace_id = ?').pluck().all(r.workspaceId),
    w.store.db.prepare("SELECT COUNT(*) FROM ebics_connection WHERE workspace_id = ? AND state IN ('active', 'pending_bank_activation') AND auto_sync_mode <> 'off'").pluck().get(r.workspaceId),
    r.settingsLeftOut.map((s) => s.key).sort(),
  ];
  const named = ['ebics_connection.auto_sync_mode', 'mail_account.store_path'];
  const bundle = w.backup();
  edit(bundle, (snap, ws) => {
    insert(snap, ws, '1', Buffer.from('/privat'), Buffer.from('pending_bank_activation'));
    insert(snap, ws, '2', ' ', Buffer.from('active'));
    insert(snap, ws, '3', '.', 'active');
  });
  assert.deepEqual(landed(must(w.restore('studio', bundle), 'person')), [[''], 0, named]);
  insert(w.store.db, w.ws, '4', '/privat', 'pending_bank_activation');
  // Beside its original the bank connection lands retired, so only the mail account is named.
  assert.deepEqual(landed(must(w.restore('agent', w.backup()), 'agent')), [[''], 0, ['mail_account.store_path']]);
});

test('held: a raw environment copy keeps the mail folder, the model file and the bank rhythm of the live book', (t) => {
  const w = world(t, { payroll: true });
  const { db } = w.store;
  db.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, created_at, updated_at) VALUES ('mailacc_e', ?, 'thunderbird', 'a@muster.example', '/post/muster', ?, ?)").run(w.ws, AT, AT);
  db.prepare("INSERT INTO runtime_selection (workspace_id, model_ref, source, gguf_path, selected_at, updated_at) VALUES (?, 'eigen', 'byo', '/modelle/muster.gguf', ?, ?)").run(w.ws, AT, AT);
  db.prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, auto_sync_mode, created_at, updated_at) VALUES ('ebc_e', ?, 'https://bank.muster.example/ebics', 'MUSTER', 'P1', 'U1', 'pending_bank_activation', 'daily', ?, ?)").run(w.ws, AT, AT);
  const env = environment(t, w);
  const one = (sql) => env.store.db.prepare(sql).pluck().get(env.ws);
  assert.deepEqual(
    [one('SELECT store_path FROM mail_account WHERE workspace_id = ?'), one('SELECT gguf_path FROM runtime_selection WHERE workspace_id = ?'), one('SELECT auto_sync_mode FROM ebics_connection WHERE workspace_id = ?')],
    ['/post/muster', '/modelle/muster.gguf', 'daily'],
  );
});

test('held: a restored draft of an account without a folder is not looked for, listed or replaced in the folder TILL runs in', (t) => {
  const w = world(t);
  const home = process.cwd();
  process.chdir(w.dir);
  t.after(() => process.chdir(home));
  const raw = 'From: a@muster.example\r\nTo: b@muster.example\r\nSubject: Entwurf\r\nMessage-ID: <e1@muster.example>\r\n\r\nPrivater Entwurf';
  for (const adapter of [ADAPTERS.thunderbird, ADAPTERS.apple_mail]) {
    const before = readdirSync(w.dir).sort();
    const real = join(w.dir, `post-${before.length}`);
    mkdirSync(real);
    let ref;
    try {
      ref = adapter.writeDraft(w.dir, raw);
    } catch {
      continue; // this adapter wants a prepared folder; the other one shows the rule
    }
    const identity = { draftId: 'maildft_x', bodySha256: bodySha256(adapter.readBody(w.dir, ref)) };
    assert.notEqual(adapter.locateDraft(w.dir, ref, identity), undefined, 'control: with the folder it is found');
    assert.deepEqual([adapter.locateDraft('', ref, identity), adapter.readBody('', ref), adapter.prepareWrite('', ref, 'off'), adapter.walk(''), adapter.looksLike('')], [undefined, undefined, undefined, [], false]);
    assert.throws(() => adapter.replaceDraft('', ref, raw, identity), { name: 'NoMailFolderError' });
    assert.throws(() => adapter.writeDraft('', raw), { name: 'NoMailFolderError' });
  }
  assert.ok(existsSync(join(w.dir, 'Drafts')), 'control: one adapter did write');
});

test('held: the folder goes to the account of the same mail program only', (t) => {
  const w = world(t);
  w.store.db.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, created_at, updated_at) VALUES ('mailacc_a', ?, 'apple_mail', 'a@muster.example', '/post/apple', ?, ?)").run(w.ws, AT, AT);
  const r = must(w.restore('studio', w.backup()), 'restore');
  for (const f of ['cur', 'new', 'tmp']) mkdirSync(join(w.dir, 'post', 'INBOX', f), { recursive: true });
  must(w.run('studio', 'mail_connect', { workspaceId: r.workspaceId, adapter: 'thunderbird', storePath: join(w.dir, 'post'), address: 'a@muster.example', idempotencyKey: key() }), 'connect');
  assert.deepEqual(w.store.db.prepare('SELECT adapter, store_path FROM mail_account WHERE workspace_id = ? ORDER BY adapter').raw().all(r.workspaceId), [['apple_mail', ''], ['thunderbird', join(w.dir, 'post')]]);
});
