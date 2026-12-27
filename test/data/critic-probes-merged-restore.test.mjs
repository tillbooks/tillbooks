/**
 * Independent critic (non-author), round 1, on two stacked units: the three-way merge of `portability.ts` (restore repair, small
 * settings, release batch) and the restore of settings that name this computer. Findings assert the right behaviour and were RED and are
 * green since the repair; held attacks are green. Two lines were rewritten with the repair, each marked `Repair:`. The report: `docs/planning/critics/merged-restore-critic-1.md`.
 *
 * Synthetic by construction: invented names, muster.example addresses, per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { fixedClock } from '../../dist/core/clock.js';
import { capabilityFor } from '../../dist/core/access/capability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SHADOW_BUNDLE_NAME, shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `cmr-${++keys}`;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const PAYROLL_WORDS = /shadow|payroll-|Lohn-Testdaten|wage/i;
const AS_FILES = 'thunderbird'; // the adapter that hands out any file under its folder as a message body
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

/** One provisioned company in a real file; `payroll` gives it a payroll test file, `agentRestore` switches agent restores on. */
function world(t, { payroll = false, agentRestore = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-cmr-'));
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

// --- Unit A, findings -----------------------------------------------------------------------------------------------

test('A1: an agent restores only what this book recorded (D258), the payroll file of the bundle included', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent([...BASE, ...WAGES]);
  const bundle = w.backup();
  // Control: the book file changed after the backup and sealed again is not this book's bundle any more.
  const book = readFileSync(join(bundle, 'data.sqlite'));
  const manifest = readFileSync(join(bundle, 'manifest.json'));
  plant(bundle, 'time.zone', '"UTC"');
  assert.equal(w.restore('agent', bundle).error, 'raw_copy_needs_person', 'control: a changed book file is refused');
  writeFileSync(join(bundle, 'data.sqlite'), book);
  writeFileSync(join(bundle, 'manifest.json'), manifest);
  // The same with the wages.
  const file = new Database(join(bundle, SHADOW_BUNDLE_NAME));
  for (const { name } of file.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) file.exec(`DROP TRIGGER "${name}"`);
  assert.ok(file.prepare("UPDATE payroll_shadow_wagetypes SET name = 'Untergeschoben' WHERE number = '1000'").run().changes > 0);
  file.close();
  reseal(bundle, SHADOW_BUNDLE_NAME);
  const r = w.restore('agent', bundle);
  const landed = r.ok && w.file(r.workspaceId) ? new Database(shadowPathOf(w.bookPath, r.workspaceId), { readonly: true }) : undefined;
  const names = landed?.prepare("SELECT DISTINCT name FROM payroll_shadow_wagetypes WHERE number = '1000'").pluck().all() ?? [];
  landed?.close();
  assert.ok(!names.includes('Untergeschoben'), `the copy carries wages this book never recorded: ${JSON.stringify({ shadowCarried: r.shadowCarried, names })}`);
});

test('A2: in an environment the wages follow the rights the agent has in the source book, as its seat and its settings do', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent(BASE);
  assert.equal(capabilityFor(w.store, w.ws, 'agent', 'hr.payroll'), false, 'control: no payroll right in the source book');
  must(w.run('studio', 'env_create', { workspaceId: w.ws, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key() }), 'environment');
  must(w.run('studio', 'env_copy', { workspaceId: w.ws, source: 'main', target: 'dst', scope: `mandate:${w.ws}`, sanitize: 'raw', confirmed: true, idempotencyKey: key() }), 'raw copy');
  const dst = join(w.deps.supportDir, 'environments', 'dst', 'till.db');
  process.env.TILL_DB_PATH = dst;
  const store = new SqliteStore({ location: dst, clock: fixedClock(AT) });
  t.after(() => store.close());
  const run = (actor, verb, input) => getAction(verb).run({ ...w.deps, store, actor }, input);
  const copied = store.db.prepare('SELECT id FROM workspace').all().map((x) => x.id).find((id) => existsSync(shadowPathOf(dst, id)));
  const bundle = must(run('studio', 'create_backup', { workspaceId: copied, idempotencyKey: key() }), 'backup there').artifactRef;
  const r = must(run('agent', 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie dort', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key() }), 'agent restore there');
  assert.equal(capabilityFor(store, r.workspaceId, 'agent', 'hr.payroll'), false, 'control: the seat it gets in the copy has no payroll right either');
  assert.deepEqual([existsSync(shadowPathOf(dst, r.workspaceId)), PAYROLL_WORDS.test(JSON.stringify(r))], [false, false], `carried: ${r.shadowCarried}`);
});

test('A3: a damaged, missing or stray payroll file in the bundle is not named to an agent without the payroll rights', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent(BASE);
  const bundle = w.backup();
  const path = join(bundle, SHADOW_BUNDLE_NAME);
  const good = readFileSync(path);
  const bad = Buffer.from(good);
  bad[bad.length - 5] ^= 0xff;
  const told = [];
  const ask = (what) => {
    const r = w.restore('agent', bundle);
    if (PAYROLL_WORDS.test(JSON.stringify(r))) told.push(`${what}: ${r.error} ${r.reason} ${r.file}`);
  };
  writeFileSync(path, bad);
  ask('damaged');
  rmSync(path);
  ask('missing');
  writeFileSync(path, good);
  const m = manifestOf(bundle);
  delete m.files[SHADOW_BUNDLE_NAME];
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(m));
  ask('stray');
  assert.deepEqual(told, []);
});

test('A4: a damaged payroll file does not keep the books from being restored (R-L55, the one rule)', (t) => {
  const w = world(t, { payroll: true });
  const bundle = w.backup();
  const path = join(bundle, SHADOW_BUNDLE_NAME);
  const bad = readFileSync(path);
  bad[bad.length - 5] ^= 0xff;
  writeFileSync(path, bad);
  const r = w.restore('studio', bundle);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.shadowCarried, false);
});

test('A5: create_backup, replayed with the key after the payroll rights are gone, does not say the backup holds a payroll file', (t) => {
  const w = world(t, { payroll: true });
  w.seatAgent([...BASE, ...WAGES]);
  const input = { workspaceId: w.ws, idempotencyKey: 'nightly' };
  assert.equal(must(w.run('agent', 'create_backup', input), 'with the rights').manifest.payrollShadow, 'carried');
  w.seatAgent(BASE);
  const again = w.run('agent', 'create_backup', input);
  assert.equal(PAYROLL_WORDS.test(JSON.stringify({ files: again.manifest?.files, p: again.manifest?.payrollShadow })), false, JSON.stringify(again.manifest?.files));
});

// --- Unit A, attacks that held --------------------------------------------------------------------------------------

test('held: without both rights the agent learns nothing: plan, answer, replay of the owner\'s key, lists, verify, rows and leftover files', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.seatAgent([...BASE, 'hr.payroll']);
  const bundle = w.backup();
  const quiet = (r, what) => assert.doesNotMatch(JSON.stringify(must(r, what)), PAYROLL_WORDS, what);
  quiet(w.restore('agent', bundle, { confirmed: false }), 'plan');
  quiet(w.run('agent', 'list_backups', { workspaceId: w.ws }), 'list_backups');
  quiet(w.run('agent', 'list_restorable_backups', {}), 'list_restorable_backups');
  quiet(w.run('agent', 'verify_backup', { source: bundle }), 'verify_backup');
  const shared = { idempotencyKey: key(), newWorkspaceName: 'Kopie gemeinsam' };
  assert.equal(must(w.restore('studio', bundle, shared), 'owner').shadowCarried, true);
  quiet(w.restore('agent', bundle, shared), 'replay of the owner\'s key');
  const r = w.restore('agent', bundle);
  quiet(r, 'restore');
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    if (w.store.db.pragma(`table_info("${name}")`).some((c) => c.name === 'workspace_id')) {
      assert.doesNotMatch(JSON.stringify(w.store.db.prepare(`SELECT * FROM "${name}" WHERE workspace_id = ?`).all(r.workspaceId)), /shadow/i, name);
    }
  }
  assert.deepEqual(readdirSync(join(w.dir, 'main')).filter((f) => f.includes(r.workspaceId) || f.includes('staging')), []);
});

test('held: the payroll file of another company, junk or an empty one: quiet without the rights, refused or named with them', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  const bundle = w.backup();
  const other = mintWorkspace(w.deps, 'Beispiel Velo AG', 'ws-b').workspaceId;
  must(w.run('studio', 'payroll_wagetype_set', { workspaceId: other, number: '1000', name: 'Fremd', idempotencyKey: key() }), 'their payroll file');
  const theirs = readFileSync(join(must(w.run('studio', 'create_backup', { workspaceId: other, idempotencyKey: key() }), 'their backup').artifactRef, SHADOW_BUNDLE_NAME));
  const outcome = (bytes) => {
    writeFileSync(join(bundle, SHADOW_BUNDLE_NAME), bytes);
    reseal(bundle, SHADOW_BUNDLE_NAME);
    const r = w.restore('agent', bundle);
    return r.ok ? [r.shadowCarried, w.file(r.workspaceId)] : r.reason;
  };
  w.seatAgent(BASE);
  for (const bytes of [theirs, Buffer.from('kein SQLite'), Buffer.alloc(0)]) assert.deepEqual(outcome(bytes), [undefined, false]);
  w.seatAgent([...BASE, ...WAGES]);
  // Repair: for an agent a file this book did not record is left out before anyone reads whose it is (A1); a person's restore refuses it as before.
  assert.deepEqual(outcome(theirs), [false, false]);
  writeFileSync(join(bundle, SHADOW_BUNDLE_NAME), theirs);
  reseal(bundle, SHADOW_BUNDLE_NAME);
  assert.equal(w.restore('studio', bundle).reason, 'shadow_invalid');
  for (const bytes of [Buffer.from('kein SQLite'), Buffer.alloc(0)]) assert.deepEqual(outcome(bytes), [false, false]);
});

test('held: a backup that left the payroll file out says so to an agent with the rights, and to no other', (t) => {
  const w = world(t, { payroll: true, agentRestore: true });
  w.set('payroll.shadow_in_backup', 'never');
  const bundle = w.backup();
  w.seatAgent([...BASE, ...WAGES]);
  assert.equal(must(w.restore('agent', bundle), 'with').shadowCarried, false);
  w.seatAgent(BASE);
  assert.doesNotMatch(JSON.stringify(must(w.restore('agent', bundle), 'without')), PAYROLL_WORDS);
});

// --- Unit B, findings -----------------------------------------------------------------------------------------------

test('B1: a restored company does not open this computer through its mail account: an agent reads no file and writes none', (t) => {
  const w = world(t);
  mkdirSync(join(w.dir, 'privat'));
  writeFileSync(join(w.dir, 'privat', 'notiz.txt'), 'Privates Tagebuch Muster');
  const bundle = w.backup();
  edit(bundle, (snap, ws) => {
    snap.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, created_at, updated_at) VALUES ('mailacc_x', ?, ?, 'a@muster.example', ?, ?, ?)").run(ws, AS_FILES, w.dir, AT, AT);
    snap.prepare("INSERT INTO mail_thread (id, workspace_id, account_id, thread_key, subject, created_at, updated_at) VALUES ('mthr_x', ?, 'mailacc_x', 'k', 'Offerte', ?, ?)").run(ws, AT, AT);
    snap.prepare("INSERT INTO mail_message (id, workspace_id, account_id, thread_id, message_id, direction, store_ref, body_sha256, indexed_at) VALUES ('mmsg_x', ?, 'mailacc_x', 'mthr_x', 'm1@muster.example', 'inbound', 'privat/notiz.txt', 'x', ?)").run(ws, AT);
  });
  const r = must(w.restore('studio', bundle), 'a person restores a file somebody sent');
  const { id } = w.store.db.prepare('SELECT id FROM mail_thread WHERE workspace_id = ?').get(r.workspaceId) ?? {};
  const read = id === undefined ? {} : w.run('agent', 'mail_thread_get', { workspaceId: r.workspaceId, threadId: id });
  const wrote = id === undefined ? {} : w.run('agent', 'mail_draft_write', { workspaceId: r.workspaceId, threadId: id, body: 'Text', idempotencyKey: key() });
  assert.deepEqual(
    { read: JSON.stringify(read).includes('Privates Tagebuch Muster'), wrote: existsSync(join(w.dir, 'Drafts')), named: JSON.stringify(r.settingsLeftOut ?? []).includes('mail_account.store_path') },
    // Repair: `named` compared the answer's list with the word 'named', which no answer could equal.
    { read: false, wrote: false, named: true },
    `draft: ${wrote.ok}`,
  );
});

test('B2: the history row of a setting that stayed out names ids of the copy, never the source\'s (O1 of small settings round 3)', (t) => {
  const w = world(t);
  w.set('files.belegeingang_folder', `~/Belege/${w.ws}`);
  const r = must(w.restore('studio', w.backup()), 'restore');
  const rows = w.store.db.prepare("SELECT reason, old_value_json, new_value_json FROM workspace_setting_change WHERE workspace_id = ? AND key = 'files.belegeingang_folder' ORDER BY rowid").all(r.workspaceId);
  assert.ok(rows.some((x) => x.new_value_json?.includes(r.workspaceId)), 'control: the row the bundle brings follows the copy');
  assert.deepEqual(rows.filter((x) => JSON.stringify(x).includes(w.ws)), []);
});

test('B3: a folder of the default list written with a trailing slash is the same folder and stays', (t) => {
  const w = world(t);
  w.set('files.source_roots', '~/TILL/Belegeingang/');
  const r = must(w.restore('studio', w.backup()), 'restore');
  const effective = must(w.run('studio', 'settings_get', { workspaceId: r.workspaceId, key: 'files.source_roots' }), 'get').setting.value;
  assert.match(effective, /TILL\/Belegeingang/, `what is left: ${JSON.stringify(effective)}`);
});

test('B4: item 16 word for word: no value lands more open than the default here, how often TILL asks a server included', (t) => {
  const w = world(t);
  const bundle = w.backup();
  plant(bundle, 'releases.update_interval', '"6h"');
  plant(bundle, 'shop.scope_check_interval', '"6h"');
  plant(bundle, 'shop.scope_check_retry_minutes', '1');
  const r = must(w.restore('studio', bundle), 'restore');
  const more = ['releases.update_interval', 'shop.scope_check_interval', 'shop.scope_check_retry_minutes'].filter((k) => k in w.stored(r.workspaceId));
  assert.deepEqual(more, [], 'asks more often than the default and is not named');
});

test('B5: a bank connection of the bundle asks no server until a person at this computer says so', async (t) => {
  const w = world(t);
  const bundle = w.backup();
  edit(bundle, (snap, ws) =>
    snap
      .prepare(
        `INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, auto_sync_mode, auto_sync_at, auto_sync_actor, created_at, updated_at)
         VALUES ('ebc_x', ?, 'https://bank.muster.example/ebics', 'MUSTER', 'P1', 'U1', 'pending_bank_activation', 'daily', '00:00', 'studio', ?, ?)`,
      )
      .run(ws, AT, AT),
  );
  const r = must(w.restore('studio', bundle), 'restore');
  const asked = [];
  const wire = {
    ebicsKeystore: { state: () => 'unlocked' },
    ebicsTransport: { fetchBankKeys: (q) => (asked.push(q.connection.hostUrl), { ok: false, reason: 'bank_unreachable' }) },
  };
  await createScheduler({ ...w.deps, ...wire }, { listWorkspaceIds: () => [r.workspaceId] }).bankTickOnce();
  assert.deepEqual(asked, []);
});

// --- Unit B, attacks that held --------------------------------------------------------------------------------------

test('held: no odd spelling or type of a setting for the computer opens more than the default', (t) => {
  const w = world(t);
  const bundle = w.backup();
  const effective = (k, valueJson) => {
    plant(bundle, k, valueJson);
    const r = must(w.restore('studio', bundle), `${k} ${valueJson}`);
    return must(w.run('studio', 'settings_get', { workspaceId: r.workspaceId, key: k }), k).setting.value;
  };
  for (const v of ['"~/TILL/Belegeingang/../../privat"', '"/;~"', '"~"']) assert.equal(effective('files.source_roots', v), '', v);
  assert.equal(effective('files.source_roots', '["~/privat"]'), '~/.claude/uploads;~/TILL/Belegeingang');
  for (const v of ['"on"', ' "on"', 'true', 'on']) assert.equal(effective('secrets.allow_env', v), 'off', v);
  assert.equal(effective('secrets.paste_page_minutes', '-5'), 10);
  assert.equal(effective('releases.update_interval', '"sofort"'), 'daily');
});

test('held: a bundle whose settings table spells its columns another way is refused before a row is read', (t) => {
  const w = world(t);
  const bundle = w.backup();
  plant(bundle, 'secrets.allow_env', '"on"');
  edit(bundle, (snap) => {
    snap.exec('ALTER TABLE workspace_setting RENAME COLUMN key TO "KEY"');
  });
  const m = manifestOf(bundle);
  delete m.schemaFingerprint;
  delete m.schemaShape;
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(m));
  assert.equal(w.restore('studio', bundle).error, 'schema_newer_than_runtime');
});

test('held: a key or value written as bytes lands by its rule too', (t) => {
  const w = world(t);
  const bundle = w.backup();
  edit(bundle, (snap, ws) => snap.prepare('INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(ws, Buffer.from('secrets.allow_env'), Buffer.from('"on"'), AT, 'studio'));
  const r = must(w.restore('studio', bundle), 'restore');
  assert.equal('secrets.allow_env' in w.stored(r.workspaceId), false);
  assert.deepEqual(r.settingsLeftOut.map((s) => s.key), ['secrets.allow_env']);
});

test('held: an agent restore of a company that is itself a restored one takes what a person set in it here, and no more', (t) => {
  const w = world(t);
  w.set('files.belegeingang_folder', '~/Belege Muster');
  w.set('secrets.allow_env', 'on');
  const first = must(w.restore('studio', w.backup()), 'a person restores').workspaceId;
  const run = (actor, verb, input) => w.run(actor, verb, { workspaceId: first, ...input });
  must(run('studio', 'invite_member', { email: 'm.b@muster.example', role: 'viewer', idempotencyKey: key() }), 'provision');
  must(run('studio', 'settings_set', { key: 'access.agent_restore', value: 'on', idempotencyKey: key() }), 'agent restore on');
  must(run('studio', 'settings_set', { key: 'secrets.allow_env', value: 'on', idempotencyKey: key() }), 'set again by a person here');
  const bundle = must(run('studio', 'create_backup', { idempotencyKey: key() }), 'backup').artifactRef;
  must(run('studio', 'settings_reset', { key: 'secrets.allow_env', idempotencyKey: key() }), 'and taken back since');
  const second = must(w.restore('agent', bundle), 'agent').workspaceId;
  assert.deepEqual(['files.belegeingang_folder', 'secrets.allow_env'].filter((k) => k in w.stored(second)), []);
});

test('held: a raw environment copy keeps what a person set for this computer', (t) => {
  const w = world(t);
  w.set('files.belegeingang_folder', '~/Belege Muster');
  w.set('secrets.allow_env', 'on');
  must(w.run('studio', 'env_create', { workspaceId: w.ws, name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key() }), 'environment');
  must(w.run('studio', 'env_copy', { workspaceId: w.ws, source: 'main', target: 'dst', scope: `mandate:${w.ws}`, sanitize: 'raw', confirmed: true, idempotencyKey: key() }), 'raw copy');
  const db = new Database(join(w.deps.supportDir, 'environments', 'dst', 'till.db'), { readonly: true });
  const keysThere = db.prepare("SELECT key FROM workspace_setting WHERE key IN ('files.belegeingang_folder', 'secrets.allow_env') ORDER BY key").pluck().all();
  db.close();
  assert.deepEqual(keysThere, ['files.belegeingang_folder', 'secrets.allow_env']);
});

test('held: one company\'s broken bank row and one company\'s switch keep to themselves in the bank round', async (t) => {
  const w = world(t);
  const companies = ['Muster A AG', 'Muster B AG', 'Muster C AG'].map((name, i) => mintWorkspace(w.deps, name, `ws-r${i}`).workspaceId);
  must(w.run('studio', 'settings_set', { workspaceId: companies[1], key: 'automation.scheduler', value: 'off', idempotencyKey: key() }), 'B sleeps');
  const asked = [];
  const real = w.store.db.prepare.bind(w.store.db);
  w.store.db.prepare = (sql) => {
    const st = real(sql);
    if (!/FROM ebics_connection/.test(sql)) return st;
    const all = st.all.bind(st);
    st.all = (...p) => {
      if (companies.includes(p[0]) && !asked.includes(p[0])) asked.push(p[0]);
      if (p[0] === companies[0]) throw new Error('unreadable row');
      return all(...p);
    };
    return st;
  };
  const noted = [];
  await createScheduler({ ...w.deps, diagnostics: { record: (e) => noted.push(e.code) } }, { listWorkspaceIds: () => companies }).bankTickOnce();
  delete w.store.db.prepare;
  assert.deepEqual([asked, noted], [[companies[0], companies[2]], ['bank_round_failed']]);
});
