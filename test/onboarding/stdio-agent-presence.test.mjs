/**
 * An agent on `till mcp` (stdio) is a process of its own. The Studio's process learns of it through a presence file
 * beside `up.lock` (docs/planning/2026-12-26-stdio-agent-presence.md): nothing in the book, and nothing believed that
 * the book does not confirm. Every name, path and figure here is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { agentPresence, noteAgent, noteAgentMade, publishLocalPresence, readLocalPresence } from '../../dist/api/agent-presence.js';
import { agentsDirPath, readPresenceFiles, sameBook } from '../../dist/api/agent-presence-file.js';
import { samePath } from '../../dist/api/approval-pointer.js';
import { AGENT_PRESENCE_LOCAL_KEY } from '../../dist/core/instance/registry.js';
import { writeInstanceRow } from '../../dist/core/instance/store.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const TILL = fileURLToPath(new URL('../../bin/till.mjs', import.meta.url));
const call = (deps, name, input) => getAction(name).run(deps, input);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EARLY = '2000-01-01T00:00:00.000Z';
const NOW = () => new Date().toISOString();

/** A support directory and the path of an (empty, existing) book file in it. */
function place(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-presence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const book = join(dir, 'buch.db');
  writeFileSync(book, '');
  return { dir, support: join(dir, 'support'), book };
}

/** A process that only lives: a pid that is alive and not ours. */
function sleeper(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return child;
}

/** Write a presence file by hand, the way any program of this user could. */
function plant(support, name, body, mode = 0o600) {
  const dir = agentsDirPath(support);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, name);
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body), { mode });
  chmodSync(path, mode);
  return path;
}

const claim = (pid, dbPath, more = {}) => ({ pid, dbPath, client: 'Beispiel Agent', startedAt: EARLY, lastSeenAt: NOW(), made: [], ...more });

test('the file: only a living process, this book, an owner-only file named after its own pid counts', (t) => {
  const { dir, support, book } = place(t);
  const alive = sleeper(t).pid;
  const other = sleeper(t).pid;
  const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  return new Promise((done) => dead.on('exit', done)).then(() => {
    plant(support, `${alive}.json`, claim(alive, book));
    const gone = plant(support, `${dead.pid}.json`, claim(dead.pid, book));
    plant(support, `${other}.json`, claim(other, join(dir, 'anderes-buch.db')));
    plant(support, '77777.json', '{ kaputt');
    plant(support, '88888.json', claim(alive, book)); // the name is not its inner pid
    plant(support, 'notiz.txt', claim(alive, book));
    plant(support, `0${alive}.json`, claim(alive, book));
    plant(support, `${other}.json`, claim(alive, book)); // a living name, another pid inside
    const seenBefore = readPresenceFiles(support, book, Date.now());
    assert.deepEqual(seenBefore.map((f) => f.pid), [alive], 'the inner pid must be the name');
    plant(support, `${other}.json`, claim(other, join(dir, 'anderes-buch.db')));
    const seen = readPresenceFiles(support, book, Date.now());
    assert.deepEqual(seen.map((f) => [f.pid, f.client]), [[alive, 'Beispiel Agent']]);
    assert.equal(existsSync(gone), false, 'the file of a dead process is removed');
    assert.deepEqual(readPresenceFiles(support, join(dir, 'drittes-buch.db'), Date.now()), [], 'another book is told nothing');
    assert.deepEqual(readPresenceFiles(support, ':memory:', Date.now()), []);
  });
});

test('the file: one readable by others, a symlink, a stale one and our own pid do not count', { skip: process.platform === 'win32' }, (t) => {
  const { dir, support, book } = place(t);
  const [a, b, c] = [sleeper(t).pid, sleeper(t).pid, sleeper(t).pid];
  plant(support, `${a}.json`, claim(a, book), 0o644);
  const target = join(dir, 'woanders.json');
  writeFileSync(target, JSON.stringify(claim(b, book)), { mode: 0o600 });
  mkdirSync(agentsDirPath(support), { recursive: true });
  symlinkSync(target, join(agentsDirPath(support), `${b}.json`));
  const old = plant(support, `${c}.json`, claim(c, book, { lastSeenAt: '2026-01-01T00:00:00.000Z' }));
  plant(support, `${process.pid}.json`, claim(process.pid, book));
  const [d, e] = [sleeper(t).pid, sleeper(t).pid];
  plant(support, `${d}.json`, claim(d, book, { client: 'x'.repeat(100), made: Array.from({ length: 20 }, (_, i) => ({ verb: 'v'.repeat(190), workspaceId: 'w'.repeat(190), ref: `r${i}`.padEnd(190, 'r'), at: 'a'.repeat(190) })), pad: 'p'.repeat(70_000) }));
  plant(support, `${e}.json`, claim(e, book, { startedAt: 'kein Datum' }));
  assert.deepEqual(readPresenceFiles(support, book, Date.now()), [], 'also not a file over 64 KB or one whose start is no date');
  assert.equal(existsSync(old), false, 'a file nobody refreshed for a week is removed');
  assert.equal(existsSync(target), true, 'a symlink is never followed, its target stays');
});

test('the file: an agents directory that is a symlink, or open to others, is not used', { skip: process.platform === 'win32' }, (t) => {
  const { dir, support, book } = place(t);
  const pid = sleeper(t).pid;
  const real = join(dir, 'fremd');
  mkdirSync(real, { mode: 0o700 });
  writeFileSync(join(real, `${pid}.json`), JSON.stringify(claim(pid, book)), { mode: 0o600 });
  mkdirSync(support, { recursive: true });
  symlinkSync(real, agentsDirPath(support));
  assert.deepEqual(readPresenceFiles(support, book, Date.now()), []);
  assert.deepEqual(readdirSync(real), [`${pid}.json`], 'nothing is deleted behind a symlink');
  const open = place(t);
  plant(open.support, `${pid}.json`, claim(pid, open.book));
  chmodSync(agentsDirPath(open.support), 0o755);
  assert.deepEqual(readPresenceFiles(open.support, open.book, Date.now()), []);
});

test('one book under a symlinked and a relative spelling is one book; two files are two', { skip: process.platform === 'win32' }, (t) => {
  const { dir, book } = place(t);
  const link = join(dir, 'verknüpfung.db');
  symlinkSync(book, link);
  const second = join(dir, 'zweites.db');
  writeFileSync(second, '');
  for (const same of [sameBook, samePath]) {
    assert.equal(same(book, link), true, 'a symlink to the book is the book');
    assert.equal(same(relative(process.cwd(), book), book), true);
    assert.equal(same(book, second), false);
    assert.equal(same(book, join(dir, 'gibt-es-nicht.db')), false);
    assert.equal(same(':memory:', ':memory:'), false);
  }
});

test('the Studio side: two stdio agents on its book both count, the last seen names the answer, what either made is told', (t) => {
  const { support, book } = place(t);
  const deps = freshDeps();
  readLocalPresence(deps.store, { supportDir: support, dbPath: book });
  assert.equal(agentPresence(deps.store), null);
  const first = call(deps, 'create_workspace', { name: 'Erste Beispiel AG', idempotencyKey: 'sp-1' });
  const second = call(deps, 'create_workspace', { name: 'Zweite Beispiel GmbH', idempotencyKey: 'sp-2' });
  assert.equal(first.ok && second.ok, true);
  const [a, b] = [sleeper(t).pid, sleeper(t).pid];
  const made = (w) => ({ verb: 'create_workspace', workspaceId: w.workspaceId, ref: w.workspaceId, at: '1999-01-01T00:00:00.000Z' });
  plant(support, `${a}.json`, claim(a, book, { client: 'Agent Eins', lastSeenAt: '2026-12-26T10:00:00.000Z', made: [made(first)] }));
  plant(support, `${b}.json`, claim(b, book, { client: 'Agent <b>Zwei</b>', lastSeenAt: '2026-12-26T11:00:00.000Z', made: [made(second)] }));
  const seen = agentPresence(deps.store);
  assert.equal(seen.client, 'Agent bZweib', 'the label is cleaned as the door cleans it');
  assert.equal(seen.lastSeenAt, '2026-12-26T11:00:00.000Z');
  assert.deepEqual(seen.made.map((m) => m.ref).sort(), [first.workspaceId, second.workspaceId].sort());
  assert.ok(seen.made.every((m) => m.at > '2000'), "the time is the row's own, never the file's");
  // The reader's eyes still apply.
  assert.deepEqual(agentPresence(deps.store, (id) => id === first.workspaceId).made.map((m) => m.ref), [first.workspaceId]);
  // And this process's own door joins them.
  noteAgent(deps.store, 'Agent am Studio', '2026-12-26T12:00:00.000Z');
  assert.equal(agentPresence(deps.store).client, 'Agent am Studio');
  assert.equal(agentPresence(deps.store).made.length, 2);
});

test('the Studio side: a forged "made" is dropped, whatever company it names', (t) => {
  const { support, book } = place(t);
  const deps = freshDeps();
  readLocalPresence(deps.store, { supportDir: support, dbPath: book });
  const mine = call(deps, 'create_workspace', { name: 'Eigene Beispiel AG', idempotencyKey: 'sp-m' });
  const theirs = mintWorkspace(deps);
  const account = (workspaceId, key) => {
    const ledgerAccountId = call(deps, 'list_accounts', { workspaceId }).accounts.find((x) => x.number === '1020').id;
    const made = call(deps, 'create_bank_account', { workspaceId, name: 'Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId, idempotencyKey: key });
    assert.equal(made.ok, true, JSON.stringify(made).slice(0, 400));
    return made.bankAccountId;
  };
  const foreignAccount = account(theirs.workspaceId, 'sp-b');
  const pid = sleeper(t).pid;
  const forged = [
    { verb: 'create_bank_account', workspaceId: mine.workspaceId, ref: foreignAccount, at: NOW() }, // a visible company, a foreign row
    { verb: 'create_workspace', workspaceId: mine.workspaceId, ref: theirs.workspaceId, at: NOW() }, // a company under another's name
    { verb: 'create_workspace', workspaceId: 'ws_gibt_es_nicht', ref: 'ws_gibt_es_nicht', at: NOW() }, // no such row
    { verb: 'post_entry', workspaceId: mine.workspaceId, ref: mine.workspaceId, at: NOW() }, // a verb nobody follows
  ];
  plant(support, `${pid}.json`, claim(pid, book, { made: forged }));
  assert.deepEqual(agentPresence(deps.store).made, []);
  // A row older than the agent's process is not its work either.
  plant(support, `${pid}.json`, claim(pid, book, { startedAt: '2999-01-01T00:00:00.000Z', made: [{ verb: 'create_workspace', workspaceId: mine.workspaceId, ref: mine.workspaceId, at: NOW() }] }));
  assert.deepEqual(agentPresence(deps.store).made, []);
  // The true one is told, with the foreign account under its real company only.
  plant(support, `${pid}.json`, claim(pid, book, { made: [{ verb: 'create_bank_account', workspaceId: theirs.workspaceId, ref: foreignAccount, at: NOW() }] }));
  assert.deepEqual(agentPresence(deps.store, (id) => id === mine.workspaceId).made, []);
  assert.deepEqual(agentPresence(deps.store).made.map((m) => [m.workspaceId, m.ref]), [[theirs.workspaceId, foreignAccount]]);
  // A time in the future is cut to now.
  plant(support, `${pid}.json`, claim(pid, book, { lastSeenAt: '2999-01-01T00:00:00.000Z' }));
  assert.ok(agentPresence(deps.store).lastSeenAt <= NOW());
});

test('the stdio side: the file appears at the first sign of the agent, carries what it made, and goes when the server stops', (t) => {
  const { support, book } = place(t);
  const deps = freshDeps();
  const stop = publishLocalPresence(deps.store, { supportDir: support, dbPath: book, now: NOW });
  const file = join(agentsDirPath(support), `${process.pid}.json`);
  assert.equal(existsSync(file), false, 'no agent spoke yet');
  noteAgent(deps.store, 'Beispiel Agent', NOW());
  const first = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([first.pid, first.client, first.made, sameBook(first.dbPath, book)], [process.pid, 'Beispiel Agent', [], true]);
  if (process.platform !== 'win32') assert.deepEqual([statSync(file).mode & 0o777, statSync(agentsDirPath(support)).mode & 0o777], [0o600, 0o700]);
  const made = call(deps, 'create_workspace', { name: 'Neue Beispiel AG', idempotencyKey: 'sp-n' });
  noteAgentMade(deps.store, 'create_workspace', {}, made, EARLY);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).made.map((m) => m.ref), [made.workspaceId]);
  stop();
  assert.equal(existsSync(file), false);
  noteAgent(deps.store, 'Beispiel Agent', NOW());
  assert.equal(existsSync(file), false, 'a stopped server writes none');
});

test('the setting off: no file is written and none is read', (t) => {
  const { support, book } = place(t);
  const deps = freshDeps();
  const stop = publishLocalPresence(deps.store, { supportDir: support, dbPath: book, now: NOW });
  t.after(stop);
  readLocalPresence(deps.store, { supportDir: support, dbPath: book });
  const pid = sleeper(t).pid;
  plant(support, `${pid}.json`, claim(pid, book));
  assert.equal(agentPresence(deps.store).client, 'Beispiel Agent');
  noteAgent(deps.store, 'Eigener Agent', NOW());
  const file = join(agentsDirPath(support), `${process.pid}.json`);
  assert.equal(existsSync(file), true);
  writeInstanceRow(deps.store, AGENT_PRESENCE_LOCAL_KEY, 'false', NOW(), 'studio');
  noteAgent(deps.store, 'Eigener Agent', NOW());
  assert.equal(existsSync(file), false, 'switched off: the file is taken away at the next sign');
  assert.equal(agentPresence(deps.store).client, 'Eigener Agent', 'only this process\'s own door counts');
  writeInstanceRow(deps.store, AGENT_PRESENCE_LOCAL_KEY, 'true', NOW(), 'studio');
  noteAgent(deps.store, 'Eigener Agent', NOW());
  assert.equal(existsSync(file), true);
  // The reader alone, in a process whose own door never spoke: off reads nothing, on reads again.
  const quiet = freshDeps();
  readLocalPresence(quiet.store, { supportDir: support, dbPath: book });
  assert.equal(agentPresence(quiet.store).client, 'Beispiel Agent');
  writeInstanceRow(quiet.store, AGENT_PRESENCE_LOCAL_KEY, 'false', NOW(), 'studio');
  assert.equal(agentPresence(quiet.store), null);
  writeInstanceRow(quiet.store, AGENT_PRESENCE_LOCAL_KEY, 'true', NOW(), 'studio');
  assert.equal(agentPresence(quiet.store).client, 'Beispiel Agent');
});

test('a support directory that cannot be written breaks no call, and a :memory: book writes nothing', (t) => {
  const { dir } = place(t);
  const blocked = join(dir, 'kein-ordner');
  writeFileSync(blocked, 'eine Datei, kein Ordner');
  const deps = freshDeps();
  const stop = publishLocalPresence(deps.store, { supportDir: blocked, dbPath: join(dir, 'buch.db'), now: NOW });
  t.after(stop);
  assert.doesNotThrow(() => noteAgent(deps.store, 'Beispiel Agent', NOW()));
  assert.equal(agentPresence(deps.store).client, 'Beispiel Agent');
  const memory = freshDeps();
  const support = join(dir, 'support-memory');
  publishLocalPresence(memory.store, { supportDir: support, dbPath: ':memory:', now: NOW })();
  noteAgent(memory.store, 'Beispiel Agent', NOW());
  assert.equal(existsSync(agentsDirPath(support)), false);
});

test('a served caller is told no agent, also with a stdio agent on the book', (t) => {
  const { support, book } = place(t);
  const deps = freshDeps();
  readLocalPresence(deps.store, { supportDir: support, dbPath: book });
  const pid = sleeper(t).pid;
  plant(support, `${pid}.json`, claim(pid, book));
  assert.equal(call(deps, 'delivery_status', {}).agent.client, 'Beispiel Agent');
  const id = resolveServedActor(deps.store, 'niemand@beispiel.example');
  assert.equal(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'delivery_status', {}).agent, null);
});

// ---- Two real processes on one invented book ---------------------------------------------------------------------------

async function twoProcesses(t, port) {
  const { dir, support, book } = place(t);
  rmSync(book);
  const env = { ...process.env, TILL_DB_PATH: book, TILL_SUPPORT_DIR: support, TILL_PORT: String(port), TILL_NO_OPEN: '1', HOME: dir, USERPROFILE: dir };
  const up = spawn(process.execPath, [TILL, 'up', '--no-open'], { env, stdio: 'ignore' });
  t.after(() => up.kill('SIGKILL'));
  const status = async () => {
    const key = readFileSync(join(support, 'studio.key'), 'utf8').trim();
    const r = await fetch(`http://127.0.0.1:${port}/api/delivery_status`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-till-studio-key': key }, body: '{}' });
    return r.json();
  };
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    try {
      if ((await status()).ok === true) break;
    } catch {
      // not listening yet
    }
  }
  const agent = (name) => {
    const mcp = spawn(process.execPath, [TILL, 'mcp'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    t.after(() => mcp.kill('SIGKILL'));
    let out = '';
    mcp.stdout.on('data', (d) => (out += d));
    const send = (o) => mcp.stdin.write(`${JSON.stringify(o)}\n`);
    const answered = async (id) => {
      for (let i = 0; i < 120; i++) {
        if (out.split('\n').some((l) => l.includes(`"id":${id}`))) return;
        await sleep(100);
      }
      throw new Error(`the stdio server did not answer ${id}`);
    };
    const ended = new Promise((done) => mcp.on('exit', done));
    return {
      mcp,
      ended,
      async speak() {
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '0.0.1' } } });
        await answered(1);
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        await answered(2);
      },
    };
  };
  return { support, status, agent };
}

const gone = async (status) => {
  for (let i = 0; i < 40; i++) {
    if ((await status()).agent === null) return true;
    await sleep(100);
  }
  return false;
};

test('two processes: the Studio names the stdio agent after its first sign, and no agent once its input closes', { timeout: 120_000 }, async (t) => {
  const { support, status, agent } = await twoProcesses(t, 18431);
  assert.equal((await status()).agent, null, 'nobody is connected yet');
  const one = agent('Beispiel Agent');
  await one.speak();
  const seen = (await status()).agent;
  assert.deepEqual([seen.client, seen.made], ['Beispiel Agent', []]);
  assert.deepEqual(readdirSync(agentsDirPath(support)), [`${one.mcp.pid}.json`]);
  one.mcp.stdin.end(); // how an MCP client ends its server
  await one.ended;
  assert.deepEqual(readdirSync(agentsDirPath(support)), [], 'the file is gone with the process');
  assert.equal(await gone(status), true);
});

test('two processes: an agent that is killed hard is no longer told, and its file is cleared by the reader', { timeout: 120_000, skip: process.platform === 'win32' }, async (t) => {
  const { support, status, agent } = await twoProcesses(t, 18432);
  const one = agent('Beispiel Agent');
  await one.speak();
  assert.equal((await status()).agent.client, 'Beispiel Agent');
  one.mcp.kill('SIGKILL');
  await one.ended;
  assert.deepEqual(readdirSync(agentsDirPath(support)), [`${one.mcp.pid}.json`], 'a hard kill leaves the file behind');
  assert.equal(await gone(status), true);
  assert.deepEqual(readdirSync(agentsDirPath(support)), []);
});
