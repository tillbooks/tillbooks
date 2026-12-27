// US-A11.16: the stored mailbox. Who may touch it, where the password is, what a copied book can do with it, and that
// nothing leaves to anybody before the test mail. The keychain is an invented one (`security` as a function), the mail
// server too. All names, addresses and passwords are invented.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { keychainMailHost } from '../../dist/api/mail-secret-host.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { readMailConnection, removeMailConnection, sendMailConnectionTest, sendThroughConnection, setMailConnection } from '../../dist/core/mail/outgoing/connection.js';
import { hostOrigin, pluginOrigin, releaseOrigin, ruleOrigin, scheduledOrigin, seatOrigin } from '../../dist/core/origin.js';
import { parseSecretRef } from '../../dist/core/secrets/grammar.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { mintWorkspace } from '../api/support.mjs';

const dir = mkdtempSync(join(tmpdir(), 'till-mailbox-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const AT = '2026-12-27T05:00:00.000Z';
const PASSWORD = 'Erfunden "7" $(x) ä\\';
const words = { subject: 'Test', body: 'Das ist ein Test.' };
const box = { address: 'rechnung@atelier-muster.test', fromName: 'Atelier Muster GmbH', replyTo: 'hallo@atelier-muster.test', copyToSelf: false, host: 'mail.muster.test', port: 465, username: 'rechnung@atelier-muster.test', password: PASSWORD, seenRevision: null };
const { password: _p, ...boxWithoutPassword } = box;

/** The login keychain, as `security` answers. `broken` makes one command fail. */
function fakeKeychain() {
  const items = new Map();
  const calls = [];
  const k = { items, calls, broken: null, locked: false };
  k.spawn = (cmd, args, options) => {
    calls.push({ cmd, args, input: options.input, timeout: options.timeout });
    const verb = args[0] === '-i' ? 'add' : args[0].split('-')[0];
    if (k.locked) return { status: 51, stdout: '' };
    if (k.broken === verb) return { status: 1, stdout: '' };
    if (verb === 'add') {
      const m = /^add-generic-password -a "([^"\\\n]+)" -s "till-mail" -l "TILL Mail" -w "([^"\\\n]+)"\n$/.exec(options.input);
      assert.ok(m, 'one command, and nothing in it ends a part early');
      if (items.has(m[1])) return { status: 45, stdout: '' };
      items.set(m[1], m[2]);
      return { status: 0, stdout: '' };
    }
    const account = args[args.indexOf('-a') + 1];
    assert.equal(args[args.indexOf('-s') + 1], 'till-mail');
    if (!items.has(account)) return { status: 44, stdout: '' };
    if (verb === 'delete') items.delete(account);
    return { status: 0, stdout: args.includes('-w') ? `${items.get(account)}\n` : '' };
  };
  return k;
}

let n = 0;
function world({ answer = { ok: true, messageId: '<x@atelier-muster.test>' } } = {}) {
  n += 1;
  const file = join(dir, `buch-${n}.db`);
  const store = new SqliteStore({ location: file, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: systemIdGen, actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Atelier Muster GmbH');
  const keychain = fakeKeychain();
  const sent = [];
  const w = { file, store, deps, workspaceId, keychain, sent, answer };
  w.host = keychainMailHost(keychain.spawn, (login, letter, copyToSelf) => {
    sent.push({ login, letter, copyToSelf });
    const a = typeof w.answer === 'function' ? w.answer() : w.answer;
    if (a instanceof Error) throw a;
    return a;
  });
  w.ctx = (over = {}) => makeContext(over.store ?? store, { workspaceId, actor: 'studio', clock: fixedClock(AT), ids: systemIdGen, identitySource: 'local_client', fileHolder: true, origin: seatOrigin(over.actor ?? 'studio', over.via ?? 'rest'), ...over });
  w.row = () => store.db.prepare('SELECT * FROM mail_connection WHERE workspace_id = ?').get(workspaceId);
  w.setUp = (over = {}) => setMailConnection(w.ctx(), w.host, { ...box, ...over });
  w.ready = () => {
    assert.equal(w.setUp().ok, true);
    assert.equal(sendMailConnectionTest(w.ctx(), w.host, 1, words).ok, true);
    sent.length = 0;
  };
  w.state = () => readMailConnection(w.ctx(), w.host).state;
  return w;
}
const letter = { to: 'kunde@example.test', subject: 'Rechnung RE-1', body: 'Guten Tag', attachment: null, claimId: 'd1' };

test('set up, tested, then it sends as the company; before the test nothing leaves to anybody', () => {
  const w = world();
  assert.equal(w.state(), 'none');
  assert.deepEqual(sendThroughConnection(w.ctx(), w.host, letter), { ok: false, reason: 'needs_email_config' });
  assert.deepEqual(w.setUp(), { ok: true, revision: 1, oldPasswordLeft: false });
  assert.equal(w.state(), 'unproved');
  assert.deepEqual(sendThroughConnection(w.ctx(), w.host, letter), { ok: false, reason: 'needs_mail_test' });
  assert.equal(w.sent.length, 0);

  assert.deepEqual(sendMailConnectionTest(w.ctx(), w.host, 1, words), { ok: true, provedAt: AT });
  assert.equal(w.sent[0].letter.to, box.address, 'to the mailbox itself and nowhere else');
  assert.deepEqual([w.sent[0].letter.from, w.sent[0].letter.fromName, w.sent[0].letter.replyTo, w.sent[0].letter.attachment, w.sent[0].copyToSelf], [box.address, box.fromName, box.replyTo, null, false]);
  assert.equal(w.state(), 'ready');

  assert.equal(sendThroughConnection(w.ctx(), w.host, letter).ok, true);
  assert.deepEqual(w.sent[1].login, { host: box.host, port: 465, username: box.username, password: PASSWORD });
  assert.equal(w.sent[1].letter.to, letter.to);
});

test('only a person at the computer that holds the book touches it', () => {
  const w = world();
  w.ready();
  const before = JSON.stringify(w.row());
  const callers = {
    agent: [w.ctx({ actor: 'agent' }), 'human_only'],
    'a person over MCP': [w.ctx({ via: 'mcp' }), 'human_only'],
    rule: [w.ctx({ origin: ruleOrigin('r1', 'event') }), 'human_only'],
    plugin: [w.ctx({ origin: pluginOrigin('p1') }), 'human_only'],
    scheduler: [w.ctx({ origin: scheduledOrigin('recurring') }), 'human_only'],
    'no known door': [w.ctx({ origin: hostOrigin() }), 'human_only'],
    'a released proposal': [w.ctx({ origin: releaseOrigin('a1', 'person') }), 'human_only'],
    'the host itself': [w.ctx({ actor: 'system' }), 'human_only'],
    'over the network': [w.ctx({ fileHolder: false }), 'local_only'],
    'a served install': [w.ctx({ identitySource: 'served_subject' }), 'local_only'],
    'nobody said who': [w.ctx({ identitySource: undefined }), 'local_only'],
    'without the right': [w.ctx({ capabilities: { assert: (c) => (c === 'manage_settings' ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) } }), 'permission_denied'],
  };
  w.keychain.calls.length = 0;
  for (const [who, [ctx, error]] of Object.entries(callers)) {
    assert.equal(setMailConnection(ctx, w.host, { ...box, seenRevision: 1, host: 'mail.fremd.test' }).error, error, `${who} changes it`);
    assert.equal(removeMailConnection(ctx, w.host, 1).error, error, `${who} removes it`);
    assert.equal(sendMailConnectionTest(ctx, w.host, 1, words).error, error, `${who} tests it`);
  }
  assert.equal(JSON.stringify(w.row()), before);
  assert.equal(w.sent.length, 0);
  assert.equal(w.keychain.calls.length, 0, 'the keychain was not even asked');
});

test('who may only send sees the address and the state, not the server; who may neither sees nothing', () => {
  const w = world();
  w.ready();
  const holding = (...rights) => w.ctx({ capabilities: { assert: (c) => (rights.includes(c) ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) } });
  const seen = readMailConnection(holding('send'), w.host);
  assert.equal(seen.state, 'ready');
  assert.equal(seen.connection.address, box.address);
  assert.equal(seen.connection.server, undefined);
  assert.deepEqual(readMailConnection(holding('manage_settings'), w.host).connection.server, { host: box.host, port: 465, username: box.username });
  assert.equal(readMailConnection(holding(), w.host).error, 'permission_denied');
});

test('the password is nowhere but in the keychain entry: not in the book, an answer, the audit or a command line', () => {
  const w = world({ answer: { ok: false, reason: 'login_refused', said: '535 nein' } });
  const answers = [w.setUp(), w.setUp(), w.setUp({ host: 'kein name' }), sendMailConnectionTest(w.ctx(), w.host, 1, words), readMailConnection(w.ctx(), w.host)];
  w.keychain.broken = 'add';
  answers.push(w.setUp({ seenRevision: 1 }));
  assert.equal(answers.at(-1).error, 'secret_store_unavailable');
  w.store.db.pragma('wal_checkpoint(TRUNCATE)');
  const spellings = [PASSWORD, Buffer.from(PASSWORD).toString('base64'), Buffer.from(PASSWORD).toString('base64url'), JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD)];
  const places = {
    book: readFileSync(w.file).toString('latin1') + readFileSync(w.file).toString('utf8'),
    answers: JSON.stringify(answers),
    'command lines': JSON.stringify(w.keychain.calls.map((c) => [c.cmd, c.args])),
  };
  for (const [place, text] of Object.entries(places)) for (const s of spellings) assert.ok(!text.includes(s), `${place} holds ${s}`);
  const change = w.store.db.prepare('SELECT after_json FROM mail_connection_change').get();
  assert.equal(JSON.parse(change.after_json).password, 'changed');
  assert.ok(w.keychain.calls.every((c) => c.cmd === '/usr/bin/security'));
});

test('a new server, port, user name or address wants the password again, and any change but the copy a new test', () => {
  for (const change of [{ host: 'mail.fremd.test' }, { port: 587 }, { username: 'andere' }, { address: 'info@atelier-muster.test' }]) {
    const w = world();
    w.ready();
    assert.equal(setMailConnection(w.ctx(), w.host, { ...boxWithoutPassword, ...change, seenRevision: 1 }).error, 'needs_password', JSON.stringify(change));
    assert.equal(w.row().revision, 1);
    assert.equal(w.setUp({ ...change, seenRevision: 1 }).ok, true);
    assert.equal(w.state(), 'unproved');
    assert.equal(w.keychain.items.size, 1, 'the old password is gone');
  }
  for (const [change, state] of [[{ fromName: 'Muster AG' }, 'unproved'], [{ replyTo: 'x@example.test' }, 'unproved'], [{ copyToSelf: true }, 'ready']]) {
    const w = world();
    w.ready();
    assert.deepEqual(setMailConnection(w.ctx(), w.host, { ...boxWithoutPassword, ...change, seenRevision: 1 }), { ok: true, revision: 2, oldPasswordLeft: false });
    assert.equal(w.state(), state, JSON.stringify(change));
  }
  const w = world();
  w.ready();
  assert.equal(w.setUp({ password: 'neu und erfunden', seenRevision: 1 }).ok, true);
  assert.equal(w.state(), 'unproved', 'a new password is a new mailbox');
});

test('a row changed by any other way sends nothing', () => {
  for (const [column, value] of [['address', 'chef@anders.test'], ['host', 'mail.fremd.test'], ['port', 587], ['username', 'andere'], ['locator', `mbx-${'0'.repeat(32)}`]]) {
    const w = world();
    w.ready();
    w.store.db.prepare(`UPDATE mail_connection SET ${column} = ?`).run(value);
    assert.equal(w.state(), 'needs_password');
    assert.deepEqual(sendThroughConnection(w.ctx(), w.host, letter), { ok: false, reason: 'needs_password' });
    assert.equal(sendMailConnectionTest(w.ctx(), w.host, 1, words).error, 'needs_password');
    assert.equal(w.sent.length, 0, column);
  }
});

test('two companies in one book send from two mailboxes, and neither reads the other`s password', () => {
  const w = world();
  w.ready();
  const other = mintWorkspace(w.deps, 'Beispiel AG', 'ws2').workspaceId;
  const ctx2 = w.ctx({ workspaceId: other });
  assert.equal(readMailConnection(ctx2, w.host).state, 'none');
  assert.equal(sendThroughConnection(ctx2, w.host, letter).reason, 'needs_email_config');
  assert.equal(setMailConnection(ctx2, w.host, { ...box, address: 'post@beispiel.test', username: 'post', password: 'zweites' }).ok, true);
  assert.equal(sendMailConnectionTest(ctx2, w.host, 1, words).ok, true);
  sendThroughConnection(w.ctx(), w.host, letter);
  sendThroughConnection(ctx2, w.host, letter);
  assert.deepEqual(w.sent.slice(-2).map((s) => [s.letter.from, s.login.password]), [[box.address, PASSWORD], ['post@beispiel.test', 'zweites']]);
  // Even a row that names the other one's entry and the other one's server finds nothing.
  const theirs = w.store.db.prepare('SELECT locator FROM mail_connection WHERE workspace_id = ?').get(other).locator;
  w.store.db.prepare('UPDATE mail_connection SET locator = ?, username = ? WHERE workspace_id = ?').run(theirs, 'post', w.workspaceId);
  assert.equal(w.state(), 'needs_password');
  assert.equal(removeMailConnection(w.ctx(), w.host, 1).passwordLeft, true);
  assert.equal(readMailConnection(ctx2, w.host).state, 'ready', 'and it cannot take the other one`s away');
});

test('a copied book finds no password and leaves the original`s alone; a moved one does not send either', () => {
  const w = world();
  w.ready();
  w.store.db.pragma('wal_checkpoint(TRUNCATE)');
  const copy = join(dir, 'kopie.db');
  copyFileSync(w.file, copy);
  const store2 = new SqliteStore({ location: copy, clock: fixedClock(AT) });
  const inCopy = w.ctx({ store: store2 });
  assert.equal(readMailConnection(inCopy, w.host).state, 'needs_password');
  assert.equal(sendThroughConnection(inCopy, w.host, letter).reason, 'needs_password');
  assert.deepEqual(setMailConnection(inCopy, w.host, { ...box, seenRevision: 1 }), { ok: true, revision: 2, oldPasswordLeft: true });
  assert.equal(removeMailConnection(inCopy, w.host, 2).passwordLeft, false, 'its own goes');
  assert.equal(w.state(), 'ready', 'the original still has its password');
  store2.db.close();

  const link = join(dir, 'zweiter-name.db');
  linkSync(w.file, link);
  const store3 = new SqliteStore({ location: link, clock: fixedClock(AT) });
  assert.equal(readMailConnection(w.ctx({ store: store3 }), w.host).state, 'ready', 'another name of the same file is the same book');
  store3.db.close();
  rmSync(link);
  w.store.db.close();
  const moved = join(dir, 'verschoben.db');
  renameSync(w.file, moved);
  const store4 = new SqliteStore({ location: moved, clock: fixedClock(AT) });
  assert.equal(readMailConnection(w.ctx({ store: store4 }), w.host).state, 'needs_password');
  store4.db.close();
});

test('what the test mail did not prove stays unproved: refused, unknown, or changed while it went', () => {
  const w = world({ answer: { ok: false, reason: 'login_refused', said: 'nein' } });
  w.setUp();
  assert.deepEqual(sendMailConnectionTest(w.ctx(), w.host, 1, words), { ok: false, error: 'mail_not_sent', cause: 'login_refused', said: 'nein' });
  w.answer = new Error('mail_outcome_unknown');
  assert.equal(sendMailConnectionTest(w.ctx(), w.host, 1, words).error, 'send_outcome_unknown');
  w.answer = () => {
    w.answer = { ok: true, messageId: '<x@y.test>' };
    assert.equal(setMailConnection(w.ctx(), w.host, { ...boxWithoutPassword, replyTo: 'fremd@example.test', seenRevision: 1 }).ok, true);
    return w.answer;
  };
  assert.equal(sendMailConnectionTest(w.ctx(), w.host, 1, words).error, 'changed_meanwhile');
  assert.equal(w.state(), 'unproved');
  // Taken away and set up again while a test was on its way: the count starts again at 1, and the old mail proves nothing.
  w.answer = () => {
    w.answer = { ok: true, messageId: '<x@y.test>' };
    assert.equal(removeMailConnection(w.ctx(), w.host, 2).ok, true);
    assert.equal(w.setUp().ok, true);
    w.store.db.prepare('UPDATE mail_connection SET revision = 2').run();
    return w.answer;
  };
  assert.equal(sendMailConnectionTest(w.ctx(), w.host, 2, words).error, 'changed_meanwhile');
  assert.equal(w.state(), 'unproved');
});

test('a sent letter keeps the contract: unknown throws, a refusal says only our own word', () => {
  const w = world();
  w.ready();
  w.answer = { ok: false, reason: 'recipient_refused', said: 'kunde kennt niemand' };
  assert.deepEqual(sendThroughConnection(w.ctx(), w.host, letter), { ok: false, reason: 'recipient_refused' });
  w.answer = new Error('mail_outcome_unknown');
  assert.throws(() => sendThroughConnection(w.ctx(), w.host, letter), /mail_outcome_unknown/);
  assert.equal(setMailConnection(w.ctx(), w.host, { ...boxWithoutPassword, copyToSelf: true, seenRevision: 1 }).ok, true);
  w.answer = { ok: true, messageId: '<x@y.test>' };
  sendThroughConnection(w.ctx(), w.host, letter);
  assert.equal(w.sent.at(-1).copyToSelf, true);
});

test('never inside a transaction', () => {
  const w = world();
  w.ready();
  for (const act of [() => sendThroughConnection(w.ctx(), w.host, letter), () => sendMailConnectionTest(w.ctx(), w.host, 1, words), () => w.setUp({ seenRevision: 1 }), () => removeMailConnection(w.ctx(), w.host, 1)]) {
    assert.throws(() => w.store.tx(act), /inside a transaction/);
  }
  assert.equal(w.sent.length, 0);
  assert.equal(w.state(), 'ready');
});

test('two windows: the second change is refused and leaves no password behind', () => {
  const w = world();
  w.ready();
  assert.equal(w.setUp({ seenRevision: null }).error, 'changed_meanwhile');
  const seen = w.keychain.items.size;
  // The row changes between the first look and the write.
  const keep = w.host.keep;
  const racing = { ...w.host, keep: (...a) => { w.store.db.prepare('UPDATE mail_connection SET revision = 7').run(); return keep(...a); } };
  assert.equal(setMailConnection(w.ctx(), racing, { ...box, seenRevision: 1 }).error, 'changed_meanwhile');
  assert.equal(w.keychain.items.size, seen);
  assert.equal(setMailConnection(w.ctx(), { ...racing, forget: () => false, keep: (...a) => { w.store.db.prepare('UPDATE mail_connection SET revision = 8').run(); return keep(...a); } }, { ...box, seenRevision: 7 }).passwordLeft, true, 'a password that stayed is said');
  assert.equal(removeMailConnection(w.ctx(), w.host, 1).error, 'changed_meanwhile');
  assert.equal(w.state(), 'ready');
  w.store.db.prepare('UPDATE mail_connection SET revision = 7').run();
  // A change between the first look of a removal and its write stays.
  assert.equal(removeMailConnection(w.ctx(), { ...w.host, forget: () => { w.store.db.prepare('UPDATE mail_connection SET revision = 9').run(); return false; } }, 7).error, 'changed_meanwhile');
  assert.equal(w.row().revision, 9);
  w.store.db.prepare('UPDATE mail_connection SET revision = 7').run();
  w.keychain.items.delete([...w.keychain.items.keys()].find((k) => k !== w.row().locator));
  // A write that breaks takes the new password with it too.
  w.store.db.exec("CREATE TRIGGER stop BEFORE INSERT ON mail_connection_change BEGIN SELECT RAISE(ABORT, 'broken'); END");
  assert.throws(() => w.setUp({ seenRevision: 7 }), /broken/);
  assert.equal(w.keychain.items.size, seen);
  assert.equal(w.state(), 'ready');
});

test('taken away: password and row are gone; a keychain that keeps it is said', () => {
  const w = world();
  w.ready();
  assert.deepEqual(removeMailConnection(w.ctx(), w.host, 1), { ok: true, passwordLeft: false });
  assert.equal(w.keychain.items.size, 0);
  assert.equal(w.row(), undefined);
  assert.deepEqual(w.store.db.prepare('SELECT action FROM mail_connection_change ORDER BY rowid').all().map((r) => r.action), ['set_up', 'proved', 'removed']);
  for (const how of [(k) => { k.broken = 'delete'; }, (k) => { k.locked = true; }]) {
    const x = world();
    x.ready();
    how(x.keychain);
    assert.deepEqual(removeMailConnection(x.ctx(), x.host, 1), { ok: true, passwordLeft: true });
  }
  const y = world();
  y.ready();
  assert.deepEqual(removeMailConnection(y.ctx(), undefined, 1), { ok: true, passwordLeft: true }, 'a computer without a keychain');
});

test('a computer without a keychain keeps no password anywhere else, and a book in memory is no book', () => {
  const w = world();
  assert.equal(setMailConnection(w.ctx(), undefined, box).error, 'secret_store_unavailable');
  assert.equal(w.row(), undefined);
  assert.deepEqual(readMailConnection(w.ctx(), undefined), { ok: true, state: 'none', canKeepPassword: false, connection: null });
  const store = new SqliteStore({ clock: fixedClock(AT) });
  const { workspaceId } = mintWorkspace({ store, clock: fixedClock(AT), ids: systemIdGen, actor: 'studio' });
  assert.equal(setMailConnection(w.ctx({ store, workspaceId }), w.host, box).error, 'secret_store_unavailable');
  assert.equal(w.keychain.items.size, 0);
});

test('a keychain that keeps half an entry, or one that is too long, keeps none', () => {
  const w = world();
  const add = w.keychain.spawn;
  const half = keychainMailHost((c, a, o) => {
    const r = add(c, a, o);
    if (a[0] === '-i') for (const [k, v] of w.keychain.items) w.keychain.items.set(k, v.slice(0, -4));
    return r;
  });
  assert.equal(setMailConnection(w.ctx(), half, box).error, 'secret_store_unavailable');
  assert.equal(w.keychain.items.size, 0);
  // It takes the entry and closes before anybody can read it back or let it go.
  const closing = keychainMailHost((c, a, o) => {
    const r = add(c, a, o);
    if (a[0] === '-i') w.keychain.locked = true;
    return r;
  });
  const left = setMailConnection(w.ctx(), closing, box);
  assert.deepEqual([left.error, left.passwordLeft], ['secret_store_unavailable', true]);
  w.keychain.locked = false;
  w.keychain.items.clear();
  assert.equal(w.setUp({ password: 'ä'.repeat(512), username: 'x'.repeat(320) }).ok, true, 'the longest password fits');
  const host = keychainMailHost(w.keychain.spawn);
  const address = 'a@a.test';
  assert.equal(host.keep(`mbx-${'1'.repeat(32)}`, { workspaceId: 'w', bookPath: `/${'x'.repeat(2000)}`, address, host: 'a.test', port: 465, username: 'u' }, 'p'), 'refused');
  assert.equal(host.keep('mbx-1" -s "x', { workspaceId: 'w', bookPath: '/x', address, host: 'a.test', port: 465, username: 'u' }, 'p'), 'refused');
  // A book file nobody can look at is not this book.
  const loop = join(dir, 'schleife.db');
  symlinkSync(loop, loop);
  const b = { workspaceId: 'w', bookPath: loop, address, host: 'a.test', port: 465, username: 'u' };
  assert.equal(host.keep(`mbx-${'2'.repeat(32)}`, b, 'p'), 'kept');
  assert.equal(host.holds(`mbx-${'2'.repeat(32)}`, { ...b, bookPath: w.file }), false);
  assert.equal(host.forget(`mbx-${'2'.repeat(32)}`, { ...b, bookPath: w.file }), false);
  assert.ok(w.keychain.calls.every((c) => c.timeout > 0), 'no question to the keychain without an end');
});

test('what is typed wrongly is refused by the name of its field', () => {
  const w = world();
  for (const [field, value] of [['address', 'a@b.test, c@d.test'], ['fromName', 'Muster\r\nBcc: x@y.test'], ['replyTo', 'keine Adresse'], ['copyToSelf', 1], ['host', '127.0.0.1'], ['port', 25], ['username', ''], ['password', 'a\nb'], ['password', ''], ['password', '€'.repeat(512)], ['fromName', undefined], ['seenRevision', '1']]) {
    assert.deepEqual(w.setUp({ [field]: value }), { ok: false, error: 'invalid_input', field });
  }
  // A stray field changes nothing and comes back in no answer.
  assert.deepEqual(w.setUp({ ok: true, refused: 1, port: 25 }), { ok: false, error: 'invalid_input', field: 'port' });
  assert.equal(w.keychain.items.size, 0);
  assert.deepEqual(w.setUp({ ok: true }), { ok: true, revision: 1, oldPasswordLeft: false });
});

test('no reference to a secret can name the mailbox`s password, in any letter case', () => {
  for (const service of ['till-mail', 'TILL-Mail', 'Till-MAIL']) assert.equal(parseSecretRef(`keychain:${service}/mbx-00`).ok, false);
  assert.equal(parseSecretRef('keychain:till-mailer/x').kind, 'keychain');
});

test('no backup carries the mailbox, and a prepared one brings none in', () => {
  const w = world();
  w.ready();
  const deps = { ...w.deps, backupDir: join(dir, `sicherung-${n}`), copyAuthority: RESTORE_OR_IMPORT };
  const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
  assert.equal(backup.ok, true);
  const files = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  for (const f of files(backup.artifactRef)) assert.ok(!readFileSync(f).toString('latin1').includes(box.address), f);

  const data = join(backup.artifactRef, 'data.sqlite');
  const db = new Database(data);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mail_connection'").get() === undefined) {
    db.exec(w.store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mail_connection'").get().sql);
  }
  const row = w.row();
  db.pragma('foreign_keys = OFF');
  db.prepare(`INSERT INTO mail_connection (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((k) => `@${k}`).join(', ')})`).run(row);
  db.close();
  const manifestFile = join(backup.artifactRef, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const bytes = readFileSync(data);
  manifest.files['data.sqlite'] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  writeFileSync(manifestFile, JSON.stringify(manifest));
  const restored = restoreBackup(deps, { source: backup.artifactRef, newWorkspaceName: 'Zurückgeholt AG', confirmed: true });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.deepEqual(w.store.db.prepare('SELECT workspace_id FROM mail_connection').all(), [{ workspace_id: w.workspaceId }]);
});
