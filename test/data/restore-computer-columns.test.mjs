/**
 * Merged restore critic B1, B5 (G04 item 16): what a row, not a setting, says about the computer a backup was made on. The mail
 * folder, a model file and the automatic bank contact of an unfinished activation stay out of a restored company and are named;
 * a person connects the mail again and the same account takes the folder.
 *
 * Synthetic by construction: invented names, per-test temp directories, muster.example addresses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `rcc-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rcc-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const location = join(dir, 'main', 'till.db');
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = location;
  const store = new SqliteStore({ location, clock: fixedClock(AT) });
  t.after(() => {
    store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const run = (verb, input, actor = 'studio') => getAction(verb).run({ ...deps, actor }, input);
  const ws = mintWorkspace(deps, 'Muster Velo AG', 'ws-a').workspaceId;
  const backup = () => must(run('create_backup', { workspaceId: ws, idempotencyKey: key() }), 'backup').artifactRef;
  const restore = (source) => must(run('restore_backup', { source, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key() }), 'restore');
  /** A Maildir with one letter in it, as a mail client writes it. */
  const mailbox = (name) => {
    for (const f of ['cur', 'new', 'tmp']) mkdirSync(join(dir, name, 'INBOX', f), { recursive: true });
    writeFileSync(join(dir, name, 'INBOX', 'cur', '1.eml'), 'From: b@muster.example\r\nTo: a@muster.example\r\nSubject: Offerte\r\nMessage-ID: <m1@muster.example>\r\nDate: Mon, 20 Jul 2026 08:00:00 +0000\r\n\r\nGuten Tag\r\n');
    return join(dir, name);
  };
  return { dir, store, run, ws, backup, restore, mailbox };
}

/** Edit the bundle as any SQLite client can, and write its checksum again. */
function edit(bundle, act) {
  const path = join(bundle, 'data.sqlite');
  const snap = new Database(path);
  snap.pragma('foreign_keys = OFF');
  act(snap, snap.prepare('SELECT id FROM workspace').pluck().get());
  snap.close();
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  const bytes = readFileSync(path);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(manifest));
}

/**
 * Every column whose name says it may hold a place on a computer or an address, each judged once. A new one fails here until
 * somebody has asked what a bundle could point TILL at with it.
 */
const PLACES = {
  'mail_account.store_path': 'left out: `RESTORE_ROW_TRANSFORMS`',
  'runtime_selection.gguf_path': 'left out: `RESTORE_SOURCE_ROW_TRANSFORMS`',
  'ebics_connection.host_url': 'asked only on a click, or by itself while an activation is in progress, which lands off',
  'secret_paste_session.base_url': 'a paste session lands closed',
  'secret_paste_session.feed_path': 'a paste session lands closed',
  'settlement_source.base_url': 'lands without its token, so nothing is pulled until a person saves one',
  'settlement_source.feed_path': 'lands without its token, so nothing is pulled until a person saves one',
  'delivery_note.tracking_url': 'a link on a document; TILL never opens it',
  'backups.storage_ref': 'not carried',
  'belegeingang_scan.folder': 'a record of what was read; the folder is the setting',
  'belegeingang_seen.folder': 'a record of what was read; the folder is the setting',
  'file_folder.path': 'a folder inside the book',
  'stock_location.path': 'a place in the warehouse tree',
  'onboarding_progress.path': 'the name of a way through the setup',
  'stored_file.storage_ref': 'the hash of bytes inside the book',
  'mail_message.store_ref': 'read only inside the folder of its account',
  'mail_draft.store_ref': 'read only inside the folder of its account',
};

test('every column that may name a place on a computer or a server is judged', (t) => {
  const { store } = world(t);
  const found = [];
  for (const table of store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all()) {
    for (const { name } of store.db.pragma(`table_info("${table}")`)) {
      if (/(^|_)(path|url|uri|folder|directory|endpoint)$|^(store|storage)_ref$/.test(name)) found.push(`${table}.${name}`);
    }
  }
  assert.deepEqual(found.sort(), Object.keys(PLACES).sort());
});

for (const adapter of ['thunderbird', 'apple_mail']) {
  test(`a restored mail account (${adapter}) has no folder: nothing is read and nothing written, not even where TILL runs`, (t) => {
    const w = world(t);
    const bundle = w.backup();
    writeFileSync(join(w.dir, 'notiz.txt'), 'Privates Tagebuch Muster');
    edit(bundle, (snap, ws) => {
      snap.prepare("INSERT INTO mail_account (id, workspace_id, adapter, address, store_path, created_at, updated_at) VALUES ('mailacc_x', ?, ?, 'a@muster.example', ?, ?, ?)").run(ws, adapter, w.dir, AT, AT);
      snap.prepare("INSERT INTO mail_thread (id, workspace_id, account_id, thread_key, subject, created_at, updated_at) VALUES ('mthr_x', ?, 'mailacc_x', 'k', 'Offerte', ?, ?)").run(ws, AT, AT);
      snap.prepare("INSERT INTO mail_message (id, workspace_id, account_id, thread_id, message_id, direction, store_ref, body_sha256, indexed_at) VALUES ('mmsg_x', ?, 'mailacc_x', 'mthr_x', 'm1@muster.example', 'inbound', 'notiz.txt', 'x', ?)").run(ws, AT);
    });
    const home = process.cwd();
    process.chdir(w.dir); // `''` resolved as a path would be this very folder
    t.after(() => process.chdir(home));
    const before = readdirSync(w.dir).sort();
    const r = w.restore(bundle);
    assert.deepEqual(r.settingsLeftOut, [{ key: 'mail_account.store_path', label: { en: 'Mail folder', 'de-CH': 'Mail-Ordner' } }]);
    const account = must(w.run('mail_accounts_list', { workspaceId: r.workspaceId }), 'accounts').accounts[0];
    assert.equal(account.storePath, '');
    const threadId = w.store.db.prepare('SELECT id FROM mail_thread WHERE workspace_id = ?').pluck().get(r.workspaceId);
    const thread = must(w.run('mail_thread_get', { workspaceId: r.workspaceId, threadId }), 'thread');
    assert.deepEqual([thread.messages[0].body, thread.messages[0].error], [null, 'message_moved']);
    assert.equal(w.run('mail_draft_write', { workspaceId: r.workspaceId, threadId, body: 'Text', idempotencyKey: key() }).error, 'needs_mailstore');
    assert.equal(w.run('mail_reindex', { workspaceId: r.workspaceId, accountId: account.id, idempotencyKey: key() }).error, 'needs_mailstore');
    assert.deepEqual(readdirSync(w.dir).filter((f) => !before.includes(f)), []);
  });
}

test('connecting the mail again gives the restored account its folder: one account, and its threads open', (t) => {
  const w = world(t);
  const store = w.mailbox('post');
  const first = must(w.run('mail_connect', { workspaceId: w.ws, adapter: 'thunderbird', storePath: store, address: 'a@muster.example', idempotencyKey: key() }), 'connect');
  must(w.run('mail_reindex', { workspaceId: w.ws, accountId: first.accountId, idempotencyKey: key() }), 'index');
  const r = w.restore(w.backup());
  const waiting = must(w.run('mail_accounts_list', { workspaceId: r.workspaceId }), 'accounts').accounts[0];
  const other = must(w.run('mail_connect', { workspaceId: r.workspaceId, adapter: 'thunderbird', storePath: store, address: 'andere@muster.example', idempotencyKey: key() }), 'another mailbox');
  assert.notEqual(other.accountId, waiting.id, 'control: another address is another account');
  const again = must(w.run('mail_connect', { workspaceId: r.workspaceId, adapter: 'thunderbird', storePath: store, address: 'a@muster.example', idempotencyKey: key() }), 'connect again');
  assert.deepEqual([again.accountId, again.created, again.account.storePath], [waiting.id, false, store]);
  const threadId = w.store.db.prepare('SELECT id FROM mail_thread WHERE workspace_id = ?').pluck().get(r.workspaceId);
  assert.match(must(w.run('mail_thread_get', { workspaceId: r.workspaceId, threadId }), 'thread').messages[0].body, /Guten Tag/);
  assert.equal(w.store.db.prepare('SELECT store_path FROM mail_account WHERE workspace_id = ?').pluck().get(w.ws), store, 'the original is untouched');
});

test('a model file stays out by name, a model of the catalog comes along', (t) => {
  const w = world(t);
  const landed = (source, ref, path) => {
    const bundle = w.backup();
    edit(bundle, (snap, ws) => snap.prepare('INSERT INTO runtime_selection (workspace_id, model_ref, source, gguf_path, selected_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(ws, ref, source, path, AT, AT));
    const r = w.restore(bundle);
    return [w.store.db.prepare('SELECT COUNT(*) FROM runtime_selection WHERE workspace_id = ?').pluck().get(r.workspaceId), r.settingsLeftOut?.map((s) => s.key)];
  };
  const out = [0, ['runtime_selection.gguf_path']];
  assert.deepEqual(landed('byo', '/privat/modell.gguf', '/privat/modell.gguf'), out);
  assert.deepEqual(landed('catalog', 'muster-klein', '/privat/modell.gguf'), out, 'a path under the word catalog is a path');
  assert.deepEqual(landed('catalog', 'muster-klein', null), [1, undefined]);
});

test('an unfinished bank activation is not asked about by itself in a restored company; one switched off already says nothing', (t) => {
  const w = world(t);
  const landed = (state, mode) => {
    const bundle = w.backup();
    edit(bundle, (snap, ws) =>
      snap.prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, auto_sync_mode, created_at, updated_at) VALUES ('ebc_x', ?, 'https://bank.muster.example/ebics', 'MUSTER', ?, 'U1', ?, ?, ?, ?)").run(ws, `P${++keys}`, state, mode, AT, AT),
    );
    const r = w.restore(bundle);
    return [w.store.db.prepare('SELECT state, auto_sync_mode FROM ebics_connection WHERE workspace_id = ?').get(r.workspaceId), r.settingsLeftOut?.map((s) => s.key)];
  };
  const named = ['ebics_connection.auto_sync_mode'];
  for (const state of ['ini_sent', 'pending_bank_activation']) {
    assert.deepEqual(landed(state, 'daily'), [{ state, auto_sync_mode: 'off' }, named]);
    assert.deepEqual(landed(state, null), [{ state, auto_sync_mode: 'off' }, named], 'nothing stored reads as daily');
    assert.deepEqual(landed(state, 'off'), [{ state, auto_sync_mode: 'off' }, undefined]);
  }
  // An active one waits for the reviewed key confirm already and keeps its rhythm for afterwards.
  assert.deepEqual(landed('active', 'daily'), [{ state: 'bank_keys_changed', auto_sync_mode: 'daily' }, undefined]);
});
