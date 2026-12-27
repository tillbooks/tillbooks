/**
 * Independent critic (non-author) of the mail folder of a restored company (`90be66dc0`): what a connect, a reindex, an arrival,
 * a deletion and a second restore do to letters, drafts, field values and voice exemplars, in all three mail formats.
 * Tests that start with a number were LOW findings of the critic; they are repaired. The rest held from the start.
 * The report: `docs/planning/critics/mail-folder-critic.md`.
 *
 * Synthetic by construction: invented names, muster.example addresses, per-test temp directories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { ADAPTERS } from '../../dist/core/mail/adapters.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { handleRest } from '../../dist/api/rest.js';
import { mintWorkspace, AT } from '../api/support.mjs';

let keys = 0;
const key = () => `cmf-${++keys}`;
const must = (r, what) => (assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`), r);
const KINDS = ['maildir', 'mbox', 'emlx'];

const letter = (id, { from = 'b@muster.example', to = 'a@muster.example', noId = false, extra = '' } = {}) =>
  `${extra}From: ${from}\r\nTo: ${to}\r\nSubject: Brief ${id}\r\n${noId ? '' : `Message-ID: <${id}@muster.example>\r\n`}Date: Mon, 20 Jul 2026 08:00:00 +0000\r\n\r\nText ${id}\r\n`;

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-cmf-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const before = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = join(dir, 'main', 'till.db');
  const store = new SqliteStore({ location: process.env.TILL_DB_PATH, clock: fixedClock(AT) });
  t.after(() => {
    store.close();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: fixedClock(AT), ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const ws = mintWorkspace(deps, 'Muster Garten AG', 'ws-a').workspaceId;
  const read = (verb, workspaceId, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const write = (verb, workspaceId, input = {}) => read(verb, workspaceId, { idempotencyKey: key(), ...input });
  must(write('invite_member', ws, { email: 'k.b@muster.example', role: 'viewer' }), 'provision');
  const rows = (sql, ...args) => store.db.prepare(sql).all(...args);
  const again = (from) => must(getAction('restore_backup').run(deps, { source: must(write('create_backup', from), 'backup').artifactRef, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, idempotencyKey: key() }), 'restore').workspaceId;
  /** A mail folder; `put` makes it hold exactly these letters (ids, or [id, options]), renumbered. */
  const folder = (name, kind = 'maildir') => {
    const path = join(dir, name);
    const cur = kind === 'maildir' ? join(path, 'INBOX', 'cur') : kind === 'emlx' ? join(path, 'INBOX.mbox', 'Messages') : path;
    mkdirSync(cur, { recursive: true });
    if (kind === 'maildir') mkdirSync(join(path, 'INBOX', 'new'), { recursive: true });
    const put = (ids) => {
      for (const f of readdirSync(cur, { withFileTypes: true })) if (f.isFile() && f.name !== 'Drafts') unlinkSync(join(cur, f.name));
      const raws = ids.map((l) => (Array.isArray(l) ? letter(...l) : letter(l)));
      if (kind === 'mbox') writeFileSync(join(path, 'INBOX'), `From - Thu\n${letter('fuellung', { from: 'x@muster.example' })}\n\n${raws.map((r) => `From - Thu\n${r}\n\n`).join('')}`);
      else raws.forEach((r, i) => writeFileSync(join(cur, `${i}.${kind === 'emlx' ? 'emlx' : 'eml'}`), kind === 'emlx' ? `${Buffer.byteLength(r)}\n${r}` : r));
      return self;
    };
    const self = { path, adapter: kind === 'emlx' ? 'apple_mail' : 'thunderbird', put };
    return self;
  };
  const connect = (w, f, more = {}) => write('mail_connect', w, { adapter: f.adapter, storePath: f.path, address: 'a@muster.example', ...more });
  const index = (w, accountId) => must(write('mail_reindex', w, { accountId }), 'reindex');
  const accounts = (w) => rows('SELECT id, store_path FROM mail_account WHERE workspace_id = ? ORDER BY created_at, id', w);
  const thread = (w, id) => rows('SELECT id FROM mail_thread WHERE workspace_id = ? AND subject = ?', w, `Brief ${id}`)[0]?.id;
  /** What hangs on the threads: letter -> [drafts, field values, exemplars]. */
  const hung = (w) =>
    Object.fromEntries(
      rows(
        `SELECT m.message_id AS k, (SELECT COUNT(*) FROM mail_draft d WHERE d.thread_id = m.thread_id) AS d,
                (SELECT COUNT(*) FROM custom_field_value v WHERE v.entity_id = m.thread_id) AS f,
                (SELECT COUNT(*) FROM voice_exemplar e WHERE e.source_ref = m.id) AS e
           FROM mail_message m WHERE m.workspace_id = ? AND m.message_id LIKE 'a%' ORDER BY k`,
        w,
      ).map((r) => [r.k.split('@')[0], [r.d, r.f, r.e]]),
    );
  return { dir, deps, store, ws, read, write, rows, again, folder, connect, index, accounts, thread, hung };
}

/** A company with these letters read, and a draft, a field value and an exemplar on each. */
function furnished(t, ids, kind) {
  const w = world(t);
  const f = w.folder('alt', kind).put(ids);
  const a = must(w.connect(w.ws, f), 'connect').accountId;
  w.index(w.ws, a);
  must(w.write('define_field', w.ws, { entityKind: 'mail_thread', key: 'dossier', labelI18n: { 'de-CH': 'Dossier', en: 'File' }, type: 'bool' }), 'field');
  const now = AT;
  w.store.db.prepare("INSERT INTO voice_profile (id, workspace_id, account_id, name, style_card, source_sha256, exemplar_count, model_ref, built_at, created_at) VALUES ('voiceprf_cmf', ?, ?, 'Muster', '{}', 'x', 1, 'beispiel', ?, ?)").run(w.ws, a, now, now);
  for (const id of ids) {
    const threadId = w.thread(w.ws, id);
    must(w.write('set_field_value', w.ws, { entityKind: 'mail_thread', entityId: threadId, fieldKey: 'dossier', value: true }), 'value');
    must(w.write('mail_draft_write', w.ws, { threadId, body: 'Erfundene Antwort' }), 'draft');
    const m = w.rows('SELECT id FROM mail_message WHERE workspace_id = ? AND thread_id = ?', w.ws, threadId)[0].id;
    w.store.db.prepare("INSERT INTO voice_exemplar (id, workspace_id, profile_id, source_kind, source_ref, embedding, sha256, created_at) VALUES (?, ?, 'voiceprf_cmf', 'sent_mail', ?, x'00', 'x', ?)").run(`voiceex_${id}`, w.ws, m, now);
  }
  return { ...w, f, a };
}
const all = (ids) => Object.fromEntries(ids.map((id) => [id, [1, 1, 1]]));

for (const kind of KINDS)
  test(`held (${kind}): drafts, field values and exemplars live until a letter that was here is deleted, over two restores`, (t) => {
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
    const w = furnished(t, ids, kind);
    const r = w.again(w.ws);
    assert.deepEqual(w.hung(r), all(ids), 'control: the restore brought all');
    const [a] = w.accounts(r);
    const neu = w.folder('neu', kind).put(['a2', 'n1']);
    assert.equal(w.connect(r, neu).reason, 'account_unclear');
    must(w.connect(r, neu, { accountId: a.id }), 'named');
    assert.equal(w.index(r, a.id).awaited, 4);
    neu.put(['n1', 'a4', 'a2']); // one arrives, the files are numbered anew
    assert.equal(w.index(r, a.id).awaited, 3);
    assert.deepEqual(w.hung(r), all(ids));
    neu.put(['n1', 'a4']); // the mail program deletes one that was here
    assert.equal(w.index(r, a.id).removed, 1);
    assert.deepEqual(w.hung(r), all(['a1', 'a3', 'a4', 'a5']));
    // A backup of a book with letters that never arrived, restored on a third computer.
    const s = w.again(r);
    const [b] = w.accounts(s);
    const dritt = w.folder('dritt', kind).put(['a5']);
    must(w.connect(s, dritt, { accountId: b.id }), 'named again');
    w.index(s, b.id);
    assert.deepEqual(w.hung(s), all(['a1', 'a3', 'a4', 'a5']));
    dritt.put(['a1', 'a3', 'a4', 'a5', 'n1']);
    assert.equal(w.index(s, b.id).awaited, 0);
    assert.deepEqual(w.hung(s), all(['a1', 'a3', 'a4', 'a5']));
    dritt.put([]);
    w.index(s, b.id);
    assert.deepEqual(w.hung(s), {}, 'from the arrival on the folder decides');
    assert.deepEqual(w.hung(w.ws), all(ids), 'the source company is untouched');
  });

test('held: a folder that cannot be read while it is given, or is gone for a moment, costs nothing', (t) => {
  const ids = ['a1', 'a2', 'a3'];
  const w = furnished(t, ids);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const real = ADAPTERS.thunderbird.walk;
  ADAPTERS.thunderbird.walk = () => {
    throw new Error('EIO');
  };
  try {
    assert.equal(w.connect(r, w.f).reason, 'account_unclear');
    must(w.connect(r, w.f, { accountId: a.id }), 'named while it cannot be read');
  } finally {
    ADAPTERS.thunderbird.walk = real;
  }
  assert.deepEqual([w.index(r, a.id).awaited, w.hung(r)], [0, all(ids)]);
  rmSync(w.f.path, { recursive: true });
  assert.equal(w.write('mail_reindex', r, { accountId: a.id }).error, 'needs_mailstore');
  assert.deepEqual(w.hung(r), all(ids));
});

test('held: a folder in which nothing has arrived yet costs nothing when it is given and read', (t) => {
  const ids = ['a1', 'a2'];
  const w = furnished(t, ids);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const neu = w.folder('leer');
  assert.equal(w.connect(r, neu).reason, 'account_unclear');
  must(w.connect(r, neu, { accountId: a.id }), 'named');
  const { indexed, removed, awaited } = w.index(r, a.id);
  assert.deepEqual([indexed, removed, awaited, w.hung(r)], [0, 0, 2, all(ids)]);
});

test('held: another mail program is another account, and the one that waits keeps waiting', (t) => {
  const w = furnished(t, ['a1', 'a2']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const apple = w.folder('apfel', 'emlx').put(['a1', 'a2']);
  assert.equal(must(w.connect(r, apple), 'the other program').created, true);
  assert.deepEqual([w.accounts(r)[0].store_path, w.hung(r).a1], ['', [1, 1, 1]]);
  assert.equal(must(w.connect(r, w.f), 'its own program').accountId, a.id);
});

test('held: the same letter in two accounts is awaited in one and here in the other', (t) => {
  const w = world(t);
  const [one, two] = ['eins', 'zwei'].map((n) => w.folder(n));
  for (const [f, ids] of [[one, ['a1', 'a2']], [two, ['a1', 'a3']]]) w.index(w.ws, must(w.connect(w.ws, f.put(ids)), 'connect').accountId);
  const r = w.again(w.ws);
  const [x, y] = w.accounts(r).map((a) => a.id);
  const refs = (id) => w.rows('SELECT store_ref FROM mail_message WHERE account_id = ? ORDER BY message_id', id).map((m) => m.store_ref !== '');
  const took = must(w.connect(r, w.folder('neu').put(['a2'])), 'half').accountId;
  w.index(r, took);
  const other = took === x ? y : x;
  assert.deepEqual([refs(took), refs(other)], [[false, true], [true, true]]);
});

test('held: a draft written on a thread whose letter has not arrived stays when it arrives', (t) => {
  const w = furnished(t, ['a1', 'a2']);
  const r = w.again(w.ws);
  const neu = w.folder('neu').put(['a1']);
  const { accountId } = must(w.connect(r, neu), 'half');
  w.index(r, accountId);
  const threadId = w.thread(r, 'a2');
  must(w.write('mail_draft_write', r, { threadId, body: 'Zweite Antwort' }), 'draft');
  neu.put(['a1', 'a2']);
  w.index(r, accountId);
  const got = must(w.read('mail_thread_get', r, { threadId }), 'thread');
  assert.deepEqual([got.drafts.length, got.messages[0].body?.includes('Text a2')], [2, true]);
});

// --- The six LOW findings, repaired -------------------------------------------------------------

test('1: a restored account that was given the wrong folder can be given the right one', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const wrong = w.folder('falsch').put([['z1', { to: 'c@muster.example' }]]);
  assert.equal(w.connect(r, wrong).reason, 'account_unclear', 'control');
  must(w.connect(r, wrong, { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  const right = w.connect(r, w.f, { accountId: a.id });
  assert.equal(right.accountId === a.id && right.ok, true, JSON.stringify(right));
});

test('1b: a folder that was called a new account by mistake can still go to the account that waits', { todo: 'LOW, open by name: no verb disconnects an account, and the folder of a connected one is never taken from it' }, (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const neu = w.folder('neu').put(['a1']);
  must(w.connect(r, neu, { accountId: 'new' }), 'the mistake');
  neu.put(['a1', 'a2', 'a3']);
  assert.equal(w.connect(r, neu, { accountId: a.id }).ok, true, JSON.stringify(w.connect(r, neu, { accountId: a.id })));
});

// Repair: such a letter cannot be told from one still to come, so it stays by default; this is the way out the setting names.
test('2: a letter deleted in the mail program since the backup leaves after one reindex with the setting at remove', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3', 'a4']);
  const r = w.again(w.ws);
  w.f.put(['a1', 'a2', 'a3']);
  const { accountId } = must(w.connect(r, w.f), 'the same computer');
  assert.equal(w.index(r, accountId).awaited, 1);
  must(w.write('settings_set', r, { key: 'mail.letters_not_arrived', value: 'remove' }), 'remove');
  w.index(r, accountId);
  must(w.write('settings_set', r, { key: 'mail.letters_not_arrived', value: 'keep' }), 'keep');
  assert.deepEqual(Object.keys(w.hung(r)), ['a1', 'a2', 'a3']);
});

test('3: between the connect and the first reindex no thread shows the text of another letter', (t) => {
  const w = world(t);
  w.index(w.ws, must(w.connect(w.ws, w.folder('alt', 'mbox').put(['a1', 'a2'])), 'connect').accountId);
  const r = w.again(w.ws);
  must(w.connect(r, w.folder('neu', 'mbox').put(['a2', 'a1'])), 'all there, in another order');
  const got = must(w.read('mail_thread_get', r, { threadId: w.thread(r, 'a1') }), 'thread').messages[0];
  assert.doesNotMatch(got.body ?? '', /Text a2/);
});

test('4: the address in capital letters is the same mailbox', (t) => {
  const w = furnished(t, ['a1', 'a2']);
  const r = w.again(w.ws);
  const got = must(w.connect(r, w.f, { address: 'A@Muster.example' }), 'connect');
  assert.equal(got.accountId, w.accounts(r)[0].id);
});

test('5: a contact made after the restore is linked to the letters that have not arrived, and its erasure takes them', (t) => {
  const w = furnished(t, ['a1', 'a2']);
  const r = w.again(w.ws);
  const { accountId } = must(w.connect(r, w.folder('neu').put(['a1'])), 'half');
  const contactId = must(w.write('create_contact', r, { partyRole: 'customer', name: 'Bea Muster', email: 'b@muster.example' }), 'contact').contact.id;
  w.index(r, accountId);
  must(w.write('contacts_anonymise', r, { contactId }), 'erasure');
  assert.deepEqual(w.rows('SELECT message_id, from_address FROM mail_message WHERE workspace_id = ?', r), []);
});

test('after the right folder is given, what the wrong one brought leaves, and what a person wrote stays', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const wrong = w.folder('falsch').put(['a1', 'z1', 'z2']);
  must(w.connect(r, wrong, { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  must(w.write('mail_draft_write', r, { threadId: w.thread(r, 'z2'), body: 'Antwort im falschen Ordner' }), 'draft');
  const right = w.folder('richtig').put(['a2', 'a3']);
  assert.equal(w.connect(r, right).reason, 'account_unclear', 'a plain connect asks: the letters it misses lie here');
  must(w.connect(r, right, { accountId: a.id }), 'the right one');
  const after = w.index(r, a.id);
  assert.equal(after.awaited, 2, 'a1 and z2 carry work and wait');
  assert.deepEqual(w.hung(r), all(['a1', 'a2', 'a3']));
  assert.equal(w.thread(r, 'z1'), undefined);
  assert.notEqual(w.thread(r, 'z2'), undefined);
  assert.equal(w.accounts(r).length, 1);
});

test('a connected account keeps its folder, and an ordinary second folder is not asked about', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const neu = w.folder('neu').put(['a1']);
  const mine = must(w.connect(r, neu, { accountId: 'new' }), 'new').accountId;
  w.index(r, mine);
  assert.equal(w.connect(r, neu, { accountId: a.id }).reason, 'folder_in_use');
  assert.equal(w.accounts(r).length, 2);
  must(w.connect(r, w.folder('halb').put(['a1', 'a2']), { accountId: a.id }), 'half');
  assert.equal(w.index(r, a.id).awaited, 1);
  assert.equal(must(w.connect(r, w.folder('anderes').put(['q1'])), 'another folder').created, true);
});

test('awaited letters are counted per account', (t) => {
  const w = world(t);
  for (const [n, ids] of [['eins', ['a1', 'a2']], ['zwei', ['a3', 'a4', 'a5']]]) w.index(w.ws, must(w.connect(w.ws, w.folder(n).put(ids)), 'connect').accountId);
  const r = w.again(w.ws);
  const took = must(w.connect(r, w.folder('neu').put(['a1'])), 'half').accountId;
  assert.equal(w.index(r, took).awaited, 1);
  const rest = w.accounts(r).find((x) => x.id !== took).id;
  must(w.connect(r, w.folder('neu2').put(['a3']), { accountId: rest }), 'named');
  assert.deepEqual([w.index(r, rest).awaited, w.index(r, took).awaited], [2, 1]);
});

test('a task on a thread of the folder an account leaves keeps its thread (critic, second look, 1)', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const first = w.folder('erster').put(['a1', 'a2', 'n1', 'n2']);
  const { accountId } = must(w.connect(r, first), 'most of its letters');
  assert.equal(w.index(r, accountId).awaited, 1);
  const n1 = w.thread(r, 'n1');
  must(w.write('tasks_create', r, { assigneeUserId: 'studio', title: 'Muster zurückrufen', entityKind: 'mail_thread', entityId: n1 }), 'task');
  const second = w.folder('zweiter').put(['a3']);
  const asked = w.connect(r, second);
  assert.deepEqual([asked.reason, asked.waiting.map((a) => a.connected)], ['account_unclear', [true]]);
  must(w.connect(r, second, { accountId }), 'the second');
  w.index(r, accountId);
  assert.equal(w.thread(r, 'n1'), n1, 'the thread the task names stands');
  assert.equal(w.thread(r, 'n2'), undefined, 'nothing hung on this one');
  must(w.connect(r, first, { accountId }), 'and back');
  w.index(r, accountId);
  assert.equal(w.thread(r, 'n1'), n1);
  assert.deepEqual(w.hung(r), all(['a1', 'a2', 'a3']));
});

test('the table of another tool in the file says nothing about a letter, whatever its columns and its name', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const first = w.folder('erster').put(['a1', 'a2', 'n1', 'n2']);
  const { accountId } = must(w.connect(r, first), 'most of its letters');
  w.index(r, accountId);
  must(w.write('mail_draft_write', r, { threadId: w.thread(r, 'n1'), body: 'Erfundene Antwort' }), 'draft');
  const raw = new Database(process.env.TILL_DB_PATH);
  raw.exec('CREATE TABLE "_tool state" (workspace_id TEXT, thread_id TEXT, entity_kind TEXT, entity_id TEXT)');
  raw.prepare(`INSERT INTO "_tool state" VALUES (?, ?, 'mail_thread', ?)`).run(r, w.thread(r, 'n2'), w.thread(r, 'n2'));
  raw.close();
  must(w.connect(r, w.folder('zweiter').put(['a3']), { accountId }), 'the second folder');
  w.index(r, accountId);
  assert.notEqual(w.thread(r, 'n1'), undefined, 'a draft of the book keeps its letter');
  assert.equal(w.thread(r, 'n2'), undefined, 'the row of the tool keeps none');
});

test('an account given another folder while its old one is being read is read from the new one (critic, second look, 2)', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('falsch').put(['z1']), { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  const real = ADAPTERS.thunderbird.walk;
  let once = true;
  ADAPTERS.thunderbird.walk = (path) => {
    const walked = real(path);
    if (once) {
      once = false;
      must(w.connect(r, w.f, { accountId: a.id }), 'the right folder, meanwhile');
    }
    return walked;
  };
  try {
    assert.equal(w.index(r, a.id).awaited, 0);
  } finally {
    ADAPTERS.thunderbird.walk = real;
  }
  assert.deepEqual(w.hung(r), all(['a1', 'a2', 'a3']));
});

test('an old proposal of the agent never takes away the folder a person gave the account since', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const wrong = w.folder('falsch').put([['z1', { to: 'c@muster.example' }]]);
  must(w.connect(r, wrong, { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  const act = (verb, input, actor) => getAction(verb).run({ ...w.deps, actor }, { workspaceId: r, ...input });
  const other = w.folder('zweiter').put(['a1']);
  const ask = (f) => {
    const drafted = handleRest('mail_connect', { workspaceId: r, adapter: f.adapter, storePath: f.path, address: 'a@muster.example', accountId: a.id, idempotencyKey: key() }, { ...w.deps, actor: 'agent' }).body;
    assert.equal(drafted.drafted, true, JSON.stringify(drafted));
    return drafted.actionId;
  };
  const old = ask(other);
  must(w.connect(r, w.f, { accountId: a.id }), 'the person puts it right');
  const refused = act('approve_drafted_action', { actionId: old, idempotencyKey: key() }, 'studio');
  assert.equal(refused.error, 'vorschlag_stale', JSON.stringify(refused));
  assert.equal(w.accounts(r)[0].store_path, w.f.path);
});

// --- Second look, at `56683415b`: open, LOW -----------------------------------------------------------------------------

test('S1: until the reindex, a letter of the folder an account left does not show the text of another letter', { todo: 'LOW, see docs/planning/critics/mail-folder-critic.md' }, (t) => {
  const w = furnished(t, ['a1', 'a2'], 'mbox');
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('falsch', 'mbox').put(['z1', 'z2']), { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  must(w.connect(r, w.folder('richtig', 'mbox').put(['a1', 'a2']), { accountId: a.id }), 'the right one');
  const [letter] = must(w.read('mail_thread_get', r, { threadId: w.thread(r, 'z1') }), 'thread').messages;
  assert.ok(!String(letter.body).includes('a1'), String(letter.body));
});

test('S2: a reply written on such a letter before the reindex stays', { todo: 'LOW, see docs/planning/critics/mail-folder-critic.md' }, (t) => {
  const w = furnished(t, ['a1', 'a2']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('falsch').put(['z1']), { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  must(w.connect(r, w.folder('richtig').put(['a1', 'a2']), { accountId: a.id }), 'the right one');
  const { draftId } = must(w.write('mail_draft_write', r, { threadId: w.thread(r, 'z1'), body: 'Meine Antwort' }), 'draft');
  w.index(r, a.id);
  assert.equal(w.rows('SELECT COUNT(*) AS n FROM mail_draft WHERE workspace_id = ? AND id = ?', r, draftId)[0].n, 1);
});

// --- Second look: held --------------------------------------------------------------------------------------------------

test('held: given back and forth between two folders, what hangs on the letters stays, and the source is untouched', (t) => {
  const ids = ['a1', 'a2', 'a3'];
  const w = furnished(t, ids);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  const [right, wrong] = [w.folder('richtig').put(['a1', 'a2']), w.folder('falsch').put(['z1', 'z2'])];
  for (const f of [wrong, right, wrong, right]) {
    must(w.connect(r, f, { accountId: a.id }), 'given');
    w.index(r, a.id);
    assert.deepEqual(w.hung(r), all(ids));
  }
  assert.deepEqual([w.thread(r, 'z1'), w.hung(w.ws)], [undefined, all(ids)]);
});

test('held: a file on a thread of the folder an account leaves keeps its thread', (t) => {
  const w = furnished(t, ['a1', 'a2']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('falsch').put(['z1']), { accountId: a.id }), 'one');
  w.index(r, a.id);
  const z1 = w.thread(r, 'z1');
  const up = must(w.write('files_upload', r, { filename: 'notiz.txt', mime: 'text/plain', contentBase64: Buffer.from('Erfundene Notiz').toString('base64') }), 'upload');
  must(w.write('files_link', r, { fileId: up.fileId ?? up.file.id, entityKind: 'mail_thread', entityId: z1 }), 'link');
  must(w.connect(r, w.folder('richtig').put(['a1', 'a2']), { accountId: a.id }), 'two');
  w.index(r, a.id);
  assert.equal(w.thread(r, 'z1'), z1);
});

test('held: another process gives the folder and reads it while the old one is being read', (t) => {
  const ids = ['a1', 'a2', 'a3'];
  const w = furnished(t, ids);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('falsch').put(['z1']), { accountId: a.id }), 'the mistake');
  w.index(r, a.id);
  const real = ADAPTERS.thunderbird.walk;
  let once = true;
  ADAPTERS.thunderbird.walk = (path) => {
    const walked = real(path);
    if (once) {
      once = false;
      must(w.connect(r, w.f, { accountId: a.id }), 'the right folder, meanwhile');
      w.index(r, a.id);
    }
    return walked;
  };
  try {
    w.index(r, a.id);
  } finally {
    ADAPTERS.thunderbird.walk = real;
  }
  assert.deepEqual([w.hung(r), w.thread(r, 'z1')], [all(ids), undefined]);
});

test('held: another company and the source keep every place when one account is given two folders', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const [r, other] = [w.again(w.ws), w.again(w.ws)];
  const seen = () => [w.ws, other].map((ws) => JSON.stringify(['mail_account', 'mail_message', 'mail_thread'].map((table) => w.rows(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY id`, ws))));
  const before = seen();
  const [a] = w.accounts(r);
  assert.equal(w.connect(r, w.folder('x').put(['a1']), { accountId: w.accounts(other)[0].id }).error, 'not_found');
  for (const [name, ids] of [['eins', ['a1', 'z1']], ['zwei', ['a1', 'a2']]]) {
    must(w.connect(r, w.folder(name).put(ids), { accountId: a.id }), name);
    w.index(r, a.id);
  }
  assert.deepEqual(seen(), before);
});

test('held: a letter only a voice exemplar hangs on stays awaited when its account takes another folder', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  w.store.db.prepare('DELETE FROM mail_draft').run();
  w.store.db.prepare('DELETE FROM custom_field_value').run();
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('eins').put(['a1', 'a2']), { accountId: a.id }), 'one');
  w.index(r, a.id);
  must(w.connect(r, w.folder('zwei').put(['a3']), { accountId: a.id }), 'two');
  assert.equal(w.index(r, a.id).awaited, 2);
  assert.equal(w.rows('SELECT COUNT(*) AS n FROM voice_exemplar WHERE workspace_id = ?', r)[0].n, 3);
});

test('held: a letter that is here at the connect and deleted before the first reindex leaves', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const f = w.folder('neu').put(['a2', 'a1']);
  const { accountId } = must(w.connect(r, f), 'connect');
  f.put(['a1']);
  assert.equal(w.index(r, accountId).awaited, 1, 'only the one that never came');
  assert.equal(w.thread(r, 'a2'), undefined);
});

test('held: an account that never came from a restore takes no other folder, and its folder in capital letters is the same account', (t) => {
  const w = furnished(t, ['a1', 'a2']);
  assert.equal(w.connect(w.ws, w.folder('drei').put(['a1', 'c1']), { accountId: w.a }).error, 'not_found');
  assert.deepEqual(w.hung(w.ws), all(['a1', 'a2']));
  const again = must(w.connect(w.ws, w.f, { address: 'A@Muster.example' }), 'the same folder');
  assert.deepEqual([again.accountId, again.created], [w.a, false]);
});

test('held: a folder given while the old one is being read, and gone again at once, removes nothing', (t) => {
  const w = furnished(t, ['a1', 'a2', 'a3']);
  const r = w.again(w.ws);
  const [a] = w.accounts(r);
  must(w.connect(r, w.folder('eins').put(['a1', 'a2']), { accountId: a.id }), 'one');
  w.index(r, a.id);
  const next = w.folder('zwei').put(['a1', 'a3']);
  const real = ADAPTERS.thunderbird.walk;
  let once = true;
  ADAPTERS.thunderbird.walk = (path) => {
    const walked = real(path);
    if (once) {
      once = false;
      must(w.connect(r, next, { accountId: a.id }), 'the other folder, meanwhile');
      rmSync(next.path, { recursive: true, force: true });
    }
    return walked;
  };
  try {
    assert.equal(w.write('mail_reindex', r, { accountId: a.id }).error, 'needs_mailstore');
  } finally {
    ADAPTERS.thunderbird.walk = real;
  }
  assert.deepEqual(w.hung(r), all(['a1', 'a2', 'a3']));
});
