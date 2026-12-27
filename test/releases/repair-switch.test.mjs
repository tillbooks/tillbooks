// @ts-check
/**
 * O01 §2e: THE SWITCH OF A REPAIR WITH REAL PROCESSES (`src/api/up-guard.ts`; the cases are those of «Tests that decide» in
 * docs/planning/2026-12-26-repair-installer-redesign.md). The old TILL is this build under the real guard; the new one is
 * this build under the next version number, or a small package that misbehaves. After each case exactly one TILL runs, or
 * the stated one has ended. Windows is not tested here.
 *
 * Proven by mutation (26.12.2026), each guard broken once and the test seen to fail: held until the release; no end and no
 * opening again while the new TILL lives after `release`; opening again after ENOENT; the book's path in `ready`; a signal
 * during the switch opens nothing.
 * And on the second check: the read-only mode lifted at the release; a fall soon after it; a second Ctrl-C; no worker and no
 * new request while TILL closes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { VERSION_LIST_URL, channelOf, versionDocUrl, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { alive, computer, doneWithTemplate, FIX, OLD, pidOf, pretendPackage, realPackage, ROOT, seenOf, sleep, until, WS } from './repair-switch-support.mjs';

const posix = process.platform !== 'win32';
const opt = { skip: !posix, timeout: 30_000 };
const PACKAGES = mkdtempSync(join(tmpdir(), 'till-switch-packages-'));
const REAL = realPackage(join(PACKAGES, 'real'), FIX);
test.after(() => {
  rmSync(PACKAGES, { recursive: true, force: true });
  doneWithTemplate();
});
const sha = (/** @type {string} */ file) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** @param {(c: Awaited<ReturnType<typeof computer>>) => Promise<void>} body @param {Parameters<typeof computer>[0]} [o] */
const on = (body, o) => async () => {
  const c = await computer(o);
  try {
    await body(c);
  } finally {
    await c.done();
  }
};
/** Signed as the Studio signs: an unsigned request is answered before its body is read, and stalls nothing. */
const studioKey = (/** @type {{ support: string }} */ c) => readFileSync(join(c.support, 'studio.key'), 'utf8').trim();
const SUM = `sha512-${'A'.repeat(86)}==`;
/** What the pretend npmjs.org says about the invented repair. */
const NPM = {
  [VERSION_LIST_URL]: { 'dist-tags': { beta: FIX, latest: FIX }, versions: { [OLD]: { deprecated: `Beispiel: ein Fehler. [till fix=${FIX}]` }, [FIX]: {} } },
  [versionDocUrl(FIX)]: { version: FIX, till: { bookGeneration: SCHEMA_GENERATION }, dist: { integrity: SUM } },
};
const READY = "say({ till: 'ready', version, book });";

/** The new TILL by itself, held by this suite in place of the old one. */
async function heldNew(/** @type {Awaited<ReturnType<typeof computer>>} */ c) {
  const n = c.launch([join(REAL, 'bin', 'till.mjs'), 'up'], { TILL_HELD_BY: 'parent' });
  /** @type {{ code: number | null } | null} */
  let end = null;
  n.on('exit', (code) => void (end = { code }));
  await until(`the new TILL is ready\n${c.err}`, () => c.said.find((m) => m.till === 'ready') ?? (end !== null));
  return { n, ready: c.said.find((m) => m.till === 'ready'), end: () => end };
}
const RUN = { id: 'run1', version: FIX, from: OLD, kind: 'npx', phase: 'switching', reason: null, startedAt: '2026-12-28T08:00:00.000Z', trigger: 'person', plannedAt: null, actor: 'studio', workspaceId: WS, newDir: REAL, answerSeconds: 8, backup: null, finalBackup: null, finalize: null, steps: [{ at: '2026-12-28T08:00:00.000Z', step: 'handed_over' }], audited: 0 };

test('the new TILL answers: it is held until the release, then it is TILL; the old one stays as its quiet parent and ends as it ends', opt, on(async (c) => {
  await c.start();
  c.switch(REAL);
  // Another process posts while the new TILL is being started: its entry stays.
  await c.reached('new_started');
  c.post('Beispiel vom Agenten');
  await until(`the new TILL is released\n${c.err}`, () => c.run()?.phase === 'done');
  const pid = c.lockPid();
  assert.ok(pid !== null && pid !== c.p.pid && alive(pid) && alive(c.p.pid));
  assert.deepEqual(await c.health(), { ok: true });
  assert.equal((await c.api('delivery_status')).body.version, FIX);
  assert.deepEqual([c.entries().length, c.entries().at(-1)], [4, 'Beispiel vom Agenten']);
  assert.deepEqual(c.steps(), ['handed_over', 'old_closed', 'proven_on_final_copy', 'new_started', 'new_answered', 'done']);
  assert.deepEqual(c.audit(), c.steps(), 'each step once, written by the TILL that holds the book');
  assert.ok(existsSync(String(c.run()?.finalBackup?.path)));
  const { rss } = await c.ask('memory', 'rss');
  console.log(`# the quiet parent holds ${Math.round(rss / 1024 / 1024)} MB`);
  // Ctrl-C now is Ctrl-C as before: both hear it, TILL closes, and the parent ends with its code.
  c.group('SIGINT');
  assert.deepEqual(await c.ended(), { code: 0, signal: null });
  assert.deepEqual([alive(pid), c.lockPid()], [false, null]);
  assert.doesNotMatch(c.err, /opens again/);
}));

test('held means held: every write is refused, the book stays byte for byte, and only the release opens it', opt, on(async (c) => {
  const before = sha(c.book);
  const { n, ready } = await heldNew(c);
  assert.deepEqual(ready, { till: 'ready', version: FIX, book: c.book });
  assert.deepEqual(await c.health(), { ok: true, held: true });
  const refused = await c.api('create_workspace', { name: 'Muster GmbH', idempotencyKey: 'w1' });
  assert.deepEqual([refused.status, refused.body.error], [503, 'held']);
  assert.equal(sha(c.book), before);
  assert.equal(existsSync(`${c.book}-wal`) ? readFileSync(`${c.book}-wal`).length : 0, 0, 'nor beside it');
  n.send({ till: 'release', run: RUN });
  await until('released', () => c.said.some((m) => m.till === 'released'));
  assert.equal((await c.api('create_workspace', { name: 'Muster GmbH', idempotencyKey: 'w1' })).body.ok, true);
  assert.deepEqual(c.audit(), ['handed_over', 'done'], 'its own start work is done before it says so');
}));

test('the release opens the connection before the start work: a book with a dead bank-sync lease starts, and the lease is freed', opt, on(async (c) => {
  const lease = 'pid:999999999:boot:beispiel:1';
  c.sql((db) => {
    db.pragma('foreign_keys = OFF');
    const cols = /** @type {any[]} */ (db.pragma('table_info(ebics_connection)')).filter((x) => x.notnull === 1 && x.dflt_value === null);
    /** @type {Record<string, unknown>} */
    const row = { ...Object.fromEntries(cols.map((x) => [x.name, x.type === 'INTEGER' ? 1 : `beispiel ${x.name}`])), id: 'ebc_lease', workspace_id: WS, sync_started_at: '2026-12-26T05:00:00.000Z', sync_lease_owner: lease };
    db.pragma('ignore_check_constraints = ON');
    db.prepare(`INSERT INTO ebics_connection (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((k) => `@${k}`).join(', ')})`).run(row);
  });
  const { n, end } = await heldNew(c);
  n.send({ till: 'release', run: RUN });
  await until(`released\n${c.err}`, () => c.said.some((m) => m.till === 'released') || end() !== null);
  assert.equal(end(), null, c.err);
  assert.deepEqual(c.rows('SELECT sync_lease_owner AS o FROM ebics_connection'), [{ o: null }]);
  assert.deepEqual(c.audit(), ['handed_over', 'done']);
}));

test('the old TILL is killed: before the release the new one ends at once and wrote nothing, after it the new one goes on alone', opt, on(async (c) => {
  const before = sha(c.book);
  const first = await heldNew(c);
  // What the death of a parent looks like from the other end of the channel.
  first.n.disconnect();
  assert.deepEqual(await until('the held TILL ends', first.end), { code: 1 });
  assert.deepEqual([sha(c.book), c.lockPid(), await c.health()], [before, null, null]);

  c.said = [];
  const second = await heldNew(c);
  second.n.send({ till: 'release', run: RUN });
  await until('released', () => c.said.some((m) => m.till === 'released'));
  second.n.disconnect();
  await sleep(200);
  assert.equal(second.end(), null);
  assert.equal((await c.api('create_workspace', { name: 'Muster GmbH', idempotencyKey: 'w1' })).body.ok, true);
}));

test('the old TILL is killed with SIGKILL while the new one is held: nothing runs, and the next start by hand is an ordinary one', opt, on(async (c) => {
  await c.start();
  // The new TILL is this build, and it never gets as far as `ready`: the parent dies while it starts.
  c.switch(REAL);
  await c.reached('new_started');
  c.p.kill('SIGKILL');
  await until('nothing answers and nobody holds the lock', async () => (await c.health()) === null && !alive(c.lockPid() ?? undefined));
  await sleep(300);
  assert.equal(await c.health(), null);
  assert.equal(c.entries().length, 3);
  c.said = [];
  await c.start();
  assert.deepEqual([await c.health(), c.run()?.phase], [{ ok: true }, 'interrupted'], 'the run without an end is noted, and it is no failure');
}));

test('after the release the old TILL may be killed: the new one goes on alone', opt, on(async (c) => {
  await c.start();
  c.switch(REAL);
  await until(`released\n${c.err}`, () => c.run()?.phase === 'done');
  const pid = c.lockPid();
  c.p.kill('SIGKILL');
  await c.ended();
  await sleep(200);
  assert.ok(pid !== null && alive(pid));
  assert.equal((await c.api('create_workspace', { name: 'Muster GmbH', idempotencyKey: 'w1' })).body.ok, true);
}));

test('the new TILL is killed after it was released: that is the end of TILL, and the parent ends with the same code', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, `${READY} on('release', () => { say({ till: 'released' }); note('released'); });`);
  c.switch(dir);
  await until('released', () => seenOf(dir).includes('released'));
  await sleep(100);
  process.kill(pidOf(dir), 'SIGKILL');
  assert.deepEqual(await c.ended(), { code: 137, signal: null });
  assert.doesNotMatch(c.err, /opens again/);
  assert.deepEqual([c.run()?.phase, c.run()?.reason, c.steps().at(-1)], ['failed', 'new_ended_soon: SIGKILL', 'failed']);
}));

test('a silent new TILL that ignores SIGTERM, one that answers as another version, one on the stand-in book, one that ends at once: ended, and the old one opens again', opt, on(async (c) => {
  await c.start();
  const cases = /** @type {[string, string, RegExp, number][]} */ ([
    ['silent', "process.on('SIGTERM', () => note('ignored'));", /^new_did_not_answer$/, 0.4],
    ['other', "say({ till: 'ready', version: '9.9.9', book });", /^new_answered_as: 9\.9\.9$/, 8],
    ['stand-in', "say({ till: 'ready', version, book: ':memory:' }); on('release', () => note('RELEASED'));", /^new_opened_another_book: :memory:$/, 8],
    ['gone', 'process.exit(3);', /^new_ended: exit 3$/, 8],
  ]);
  for (const [name, body, why, answerSeconds] of cases) {
    c.err = '';
    const dir = pretendPackage(join(c.dir, name), FIX, body);
    c.switch(dir, { id: name, answerSeconds });
    await c.oldRuns();
    assert.match(String(c.run()?.reason), why, name);
    assert.deepEqual([c.run()?.phase, alive(pidOf(dir)), seenOf(dir)[1]], ['failed', false, 'held by parent'], name);
    assert.equal(seenOf(dir).includes('RELEASED'), false, name);
    if (name === 'silent') assert.ok(seenOf(dir).includes('ignored'), 'asked first, then forced');
    await until('the audit log holds the end', () => c.audit().filter((a) => a === 'failed').length === cases.findIndex((k) => k[0] === name) + 1);
  }
  assert.equal(c.entries().length, 3);
  assert.equal((await c.api('create_workspace', { name: 'Muster GmbH', idempotencyKey: 'w1' })).body.ok, true, 'it takes writes');
}));

test('an end after the release is a failure of the version only when it is soon, not asked for, and not a good end', opt, async () => {
  /** @param {string} name @param {string} then @param {Record<string, number>} limits @param {(c: Awaited<ReturnType<typeof computer>>, dir: string) => void} act */
  const phaseAfter = (name, then, limits, act) => {
    /** @type {unknown[]} */
    let got = [];
    return on(async (c) => {
      await c.start();
      const dir = pretendPackage(join(c.dir, name), FIX, `${READY} on('release', () => { say({ till: 'released' }); note('released'); ${then} });`);
      c.switch(dir);
      await until('released', () => seenOf(dir).includes('released'));
      act(c, dir);
      await c.ended();
      got = [c.run()?.phase, c.end?.code];
    }, { limits })().then(() => got);
  };
  const nothing = () => undefined;
  assert.deepEqual(
    await Promise.all([
      phaseAfter('falls', 'setTimeout(() => process.exit(5), 200);', {}, nothing),
      phaseAfter('later', 'setTimeout(() => process.exit(5), 400);', { soonMs: 100 }, nothing),
      phaseAfter('good', 'setTimeout(() => process.exit(0), 200);', {}, nothing),
      phaseAfter('asked', '', {}, (_, dir) => void process.kill(pidOf(dir), 'SIGTERM')),
      phaseAfter('ctrl-c', "process.on('SIGINT', () => process.exit(6));", {}, (c) => c.group('SIGINT')),
    ]),
    [['failed', 5], ['switching', 5], ['switching', 0], ['switching', 143], ['switching', 6]],
  );
});

test('the program of the new TILL is not there (ENOENT), twice in a row, and its folder is gone: the old one opens again each time', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, READY);
  for (const id of ['first', 'second']) {
    c.err = '';
    c.switch(dir, { id });
    await c.oldRuns();
    assert.match(String(c.run()?.reason), /^new_not_started: .*ENOENT/);
    assert.equal(c.run()?.id, id);
  }
  c.err = '';
  c.switch(join(c.dir, 'weg'), { id: 'third' });
  await c.oldRuns();
  assert.equal(c.run()?.reason, 'wrong_version_on_disk');
}, { execPath: '/nichts/da/node' }));

test('the point of no return: after `release` the new TILL is neither ended nor doubled while it lives, however long it is silent; when it ends before `released`, the old one opens again', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, `process.on('SIGTERM', () => note('TERM')); ${READY} on('release', (m) => { note('release with ' + m.run.steps.length); setTimeout(() => { note('goes'); process.exit(4); }, 1800); });`);
  c.switch(dir, { answerSeconds: 0.5 });
  await until('the release', () => seenOf(dir).some((l) => l.startsWith('release')));
  // Three times the time it had to answer.
  for (let n = 0; n < 15; n += 1) {
    assert.ok(alive(pidOf(dir)));
    assert.deepEqual([await c.health(), c.lockPid()], [null, null], 'no second TILL while it lives');
    await sleep(100);
  }
  await c.oldRuns();
  assert.match(c.err, /has the book and is not ready yet \(process \d+\)/, 'the wait is said');
  assert.deepEqual([seenOf(dir).includes('TERM'), seenOf(dir).at(-1)], [false, 'goes']);
  assert.deepEqual([c.run()?.phase, c.run()?.reason], ['failed', 'new_ended_after_release: exit 4']);
}));

test('Ctrl-C during the switch, twice in a row: the new TILL ends, the old one ends, nothing is opened again, and it is no failure', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, "process.on('SIGINT', () => note('INT')); note('waits');");
  c.switch(dir);
  await until('the new TILL waits', () => seenOf(dir).includes('waits'));
  c.group('SIGINT');
  c.group('SIGINT');
  assert.deepEqual(await c.ended(), { code: 0, signal: null });
  assert.deepEqual([alive(pidOf(dir)), await c.health(), c.lockPid()], [false, null, null]);
  assert.deepEqual([c.run()?.phase, c.run()?.reason, c.steps().at(-1)], ['interrupted', null, 'interrupted_during_switch']);
  assert.doesNotMatch(c.err, /opens again/);
}));

test('a signal while the old TILL still closes ends it too, and nothing is started', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, READY);
  // A request that never ends keeps the close waiting for its deadline.
  const socket = connect(c.port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.write(`POST /api/list_workspaces HTTP/1.1\r\nhost: 127.0.0.1:${c.port}\r\nx-till-studio-key: ${studioKey(c)}\r\ncontent-type: application/json\r\ncontent-length: 50\r\n\r\n{`);
  await sleep(150);
  c.switch(dir);
  await sleep(100);
  c.group('SIGTERM');
  assert.deepEqual(await c.ended(), { code: 0, signal: null });
  assert.deepEqual([seenOf(dir), c.run()?.phase], [[], 'interrupted']);
}, { drainMs: 500 }));

test('a second Ctrl-C does not wait for a stalled request: in an ordinary close and in a switch; the same one heard twice counts once', opt, async () => {
  const stalled = (/** @type {Awaited<ReturnType<typeof computer>>} */ c) => {
    const socket = connect(c.port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(`POST /api/list_workspaces HTTP/1.1\r\nhost: 127.0.0.1:${c.port}\r\nx-till-studio-key: ${studioKey(c)}\r\ncontent-type: application/json\r\ncontent-length: 50\r\n\r\n{`);
  };
  const o = { drainMs: 8000, limits: { againMs: 300 } };
  const run = (/** @type {boolean} */ inSwitch) =>
    on(async (c) => {
      await c.start();
      stalled(c);
      await sleep(150);
      if (inSwitch) c.switch(pretendPackage(join(c.dir, 'n'), FIX, READY));
      await sleep(100);
      const began = Date.now();
      c.group('SIGINT');
      await sleep(60);
      c.group('SIGINT');
      await sleep(600);
      assert.equal(c.end, null, 'the running request still has its time');
      c.group('SIGINT');
      assert.deepEqual(await c.ended(), { code: 0, signal: null });
      assert.ok(Date.now() - began < 5000, 'long before the deadline');
      assert.equal(c.lockPid(), null);
    }, o)();
  await Promise.all([run(false), run(true)]);
});

test('signals after the release: a SIGTERM to the old process alone is passed on after a moment, a SIGINT never; one to the group closes the new TILL once', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, `for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { note(s); if (s === 'SIGTERM') setTimeout(() => process.exit(7), 50); }); ${READY} on('release', () => { say({ till: 'released' }); note('released'); });`);
  c.switch(dir);
  await until('released', () => seenOf(dir).includes('released'));
  c.p.kill('SIGINT');
  await sleep(500);
  assert.deepEqual([c.end, alive(pidOf(dir)), seenOf(dir).includes('SIGINT')], [null, true, false]);
  const asked = Date.now();
  // The SIGINT before it does not swallow it: a service manager's SIGTERM still has to arrive.
  c.p.kill('SIGTERM');
  assert.deepEqual(await c.ended(), { code: 7, signal: null });
  assert.ok(Date.now() - asked >= 200, 'after the moment a service manager needs');
  assert.deepEqual(seenOf(dir).filter((l) => l.startsWith('SIG')), ['SIGTERM']);

  c.said = [];
  await c.start();
  const again = pretendPackage(join(c.dir, 'n2'), FIX, `process.on('SIGTERM', () => { note('SIGTERM'); setTimeout(() => process.exit(0), 50); }); ${READY} on('release', () => { say({ till: 'released' }); note('released'); });`);
  c.switch(again, { id: 'run2' });
  await until('released', () => seenOf(again).includes('released'));
  c.group('SIGTERM');
  assert.deepEqual(await c.ended(), { code: 0, signal: null });
  assert.deepEqual(seenOf(again).filter((l) => l.startsWith('SIG')), ['SIGTERM'], 'it heard it once: gone before the old process would have passed it on');
}));

test('a stalled request does not keep the book open for ever: it is cut at the deadline, a running one is answered first, and a new one is refused', opt, on(async (c) => {
  await c.start();
  const stalled = connect(c.port, '127.0.0.1');
  let cut = false;
  stalled.on('close', () => void (cut = true));
  stalled.on('error', () => undefined);
  stalled.write(`POST /api/list_workspaces HTTP/1.1\r\nhost: 127.0.0.1:${c.port}\r\nx-till-studio-key: ${studioKey(c)}\r\ncontent-type: application/json\r\ncontent-length: 50\r\n\r\n{`);
  // This one is slow, not stalled: its body arrives while TILL closes, and it gets its answer.
  const slow = connect(c.port, '127.0.0.1');
  let answer = '';
  slow.on('data', (d) => void (answer += d));
  slow.on('error', () => undefined);
  slow.write(`POST /api/delivery_status HTTP/1.1\r\nhost: 127.0.0.1:${c.port}\r\nx-till-studio-key: ${studioKey(c)}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{`);
  // And this one would start a worker, which writes on a connection of its own: its body comes when TILL closes already.
  const worker = connect(c.port, '127.0.0.1');
  let refused = '';
  worker.on('data', (d) => void (refused += d));
  worker.on('error', () => undefined);
  const body = JSON.stringify({ workspaceId: WS, connectionId: 'ebc_beispiel', idempotencyKey: 'b1' });
  worker.write(`POST /api/bank_sync HTTP/1.1\r\nhost: 127.0.0.1:${c.port}\r\nx-till-studio-key: ${studioKey(c)}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n{`);
  await sleep(150);
  const dir = pretendPackage(join(c.dir, 'n'), FIX, `${READY} on('release', () => { say({ till: 'released' }); note('released'); });`);
  const began = Date.now();
  c.switch(dir);
  await sleep(150);
  slow.write('}');
  worker.write(body.slice(1));
  await until('the worker is refused', () => refused !== '');
  assert.match(refused, /"error":"held"/, refused);
  await until('the slow request is answered', () => answer !== '');
  assert.match(answer, /^HTTP\/1\.1 200 OK/);
  assert.equal(cut, false, 'the answers come first');
  // The same open connection asks again: nothing new is begun.
  slow.write(`POST /api/delivery_status HTTP/1.1\r\nhost: 127.0.0.1:${c.port}\r\nx-till-studio-key: ${studioKey(c)}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`);
  await until('it is told so', () => answer.includes('503'));
  assert.match(answer, /"error":"closing"/);
  await until('the switch goes on', () => seenOf(dir).includes('released'));
  assert.ok(cut && Date.now() - began >= 800);
  assert.equal(answer.split('200 OK').length - 1, 1, 'one answer, not two');
}, { drainMs: 800 }));

test('a lock file nobody can write during the whole switch: the new TILL does not start, the old one opens again without a lock and says so, and it remembers', opt, on(async (c) => {
  await c.start();
  // Under root a folder without the write right still takes files, so what is in the way is a folder of the same name.
  rmSync(join(c.support, 'up.lock'));
  for (const name of ['up.lock', 'repair-install/state.json']) mkdirSync(join(c.support, name, 'x'), { recursive: true });
  c.switch(REAL);
  await until(`the old TILL is back\n${c.err}`, async () => /opens again/.test(c.err) && (await c.health())?.ok === true);
  assert.match(c.err, /the lock file cannot be written .* TILL runs without it/);
  assert.match(c.err, /new_ended: exit 1/);
  assert.equal(c.end, null);
  assert.equal((await c.api('create_workspace', { name: 'Muster GmbH', idempotencyKey: 'w1' })).body.ok, true);
  await until('the steps are in the audit log although the file could not be written', () => c.audit().at(-1) === 'failed');
}));

test('somebody started another TILL in between: the old process says so and ends; exactly that one runs', opt, on(async (c) => {
  await c.start();
  const dir = pretendPackage(join(c.dir, 'n'), FIX, "note('waits'); process.on('SIGTERM', () => undefined);");
  c.switch(dir, { answerSeconds: 3 });
  await until('the new TILL waits', () => seenOf(dir).includes('waits'));
  const other = c.launch([join(ROOT, 'bin', 'till.mjs'), 'up']);
  await until(`the other TILL runs\n${c.err}`, async () => (await c.health())?.ok === true);
  assert.deepEqual(await c.ended(), { code: 0, signal: null });
  assert.match(c.err, /another TILL was started in the meantime/);
  assert.deepEqual([c.lockPid(), alive(other.pid), alive(pidOf(dir))], [other.pid, true, false]);
}));

test('the hold is asked for once: without a channel nothing starts, and the variable is gone afterwards', opt, on(async (c) => {
  // No channel at all: started by hand with the variable left in the environment.
  const bare = spawnSync(process.execPath, [join(ROOT, 'bin', 'till.mjs'), 'up'], { env: { ...c.env, TILL_HELD_BY: 'parent' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /no TILL started this one/);
  assert.equal(c.lockPid(), null);

  c.said = [];
  const p = c.launch([new URL('./repair-switch-p.mjs', import.meta.url).pathname, 'up'], { TILL_HELD_BY: 'parent', TILL_PORT: String(c.port), TILL_SUPPORT_DIR: join(c.dir, 'support2') });
  const up = await until(`held\n${c.err}`, () => c.said.find((m) => m.up === true));
  assert.equal(up.heldBy, null);
  p.kill('SIGKILL');
}));

test('the adopted book was moved away: the new TILL starts on its empty stand-in, and says that this is what it opened', opt, on(async (c) => {
  writeFileSync(join(c.support, 'book.json'), JSON.stringify({ dbPath: join(c.dir, 'weg.db') }));
  delete c.env.TILL_DB_PATH;
  const { ready } = await heldNew(c);
  assert.equal(ready.book, ':memory:');
}));

/**
 * A global install of the old TILL with the real CLI and the real installer, a warning that names the repair, and an npm that
 * only copies: it lays `newPackage` where it was asked to. No registry is asked: the look for updates was just done.
 * @param {string} newPackage @param {(c: Awaited<ReturnType<typeof computer>>, global: string) => Promise<void>} body
 * @param {{ npm?: string, commandAfterMs?: number }} [o] how the pretend `npm -g` behaves, and when the command moves
 */
async function installed(newPackage, body, o = {}) {
  const at = mkdtempSync(join(tmpdir(), 'till-switch-cli-'));
  const global = realPackage(join(at, 'lib', 'node_modules', 'tillbooks'), OLD);
  // The real CLI with one shorter deadline (the `till` command moves after a minute) and a pretend npmjs.org.
  const cli = join(global, 'bin', 'till.mjs');
  const text = readFileSync(cli, 'utf8');
  assert.ok(text.includes('guardUp()'));
  rmSync(cli);
  writeFileSync(cli, text.replace('guardUp()', `guardUp({ limits: { commandAfterMs: ${o.commandAfterMs ?? 200} }, up: { releaseFeed: { getJson: async (url) => (${JSON.stringify(NPM)})[url] } } })`));
  mkdirSync(join(at, 'npm', 'bin'), { recursive: true });
  writeFileSync(join(at, 'npm', 'bin', 'npm-cli.js'), `
const { cpSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('-g')) {
  require('node:fs').appendFileSync(${JSON.stringify(join(at, 'npm', 'asked.txt'))}, 'asked ');
  if (${JSON.stringify(o.npm === 'fails')}) process.exit(1);
  if (${JSON.stringify(o.npm === 'slow')}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
  const file = ${JSON.stringify(join(global, 'package.json'))};
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), version: ${JSON.stringify(FIX)} }));
} else {
  const stage = args[args.indexOf('--prefix') + 1];
  mkdirSync(stage + '/node_modules', { recursive: true });
  cpSync(${JSON.stringify(newPackage)}, stage + '/node_modules/tillbooks', { recursive: true, verbatimSymlinks: true });
  writeFileSync(stage + '/node_modules/.package-lock.json', JSON.stringify({ packages: { 'node_modules/tillbooks': { integrity: ${JSON.stringify(SUM)} } } }));
}
`);
  const c = await computer({ bin: join(global, 'bin', 'till.mjs'), env: { npm_execpath: join(at, 'npm', 'bin', 'npm-cli.js') } });
  try {
    const now = new Date().toISOString();
    writeUpdateCache(c.support, { installed: OLD, channel: channelOf(OLD), attemptedAt: now, checkedAt: now, latest: FIX, bookGeneration: SCHEMA_GENERATION, securityVersion: null, warnings: { [OLD]: `Beispiel: ein Fehler. [till fix=${FIX}]` }, warningsCheckedAt: now });
    await c.start();
    assert.equal((await c.api('settings_set', { key: 'releases.update_check', value: 'on', reason: 'Test', idempotencyKey: 's1' })).body.ok, true);
    await body(c, global);
  } finally {
    await c.done();
    rmSync(at, { recursive: true, force: true });
  }
}

test('the whole way through the real CLI and the real installer, a global install: a click, npm (pretend), the switch, the `till` command moved, each step once', opt, () => installed(REAL, async (c, global) => {
  const clicked = await c.api('repair_install_start');
  assert.deepEqual([clicked.body.state, clicked.body.version], ['running', FIX], JSON.stringify(clicked.body));
  await until(`the command is moved\n${c.err}`, () => c.steps().at(-1) === 'command_moved', 20_000);
  assert.deepEqual(c.steps(), ['started', 'backup_verified', 'fetched', 'proven_on_copy', 'handed_over', 'old_closed', 'proven_on_final_copy', 'new_started', 'new_answered', 'done', 'command_moved']);
  await until('the audit log', () => c.audit().length === c.steps().length);
  assert.deepEqual(c.audit(), c.steps());
  assert.deepEqual([(await c.api('delivery_status')).body.version, c.lockPid() !== c.p.pid], [FIX, true]);
  assert.equal(JSON.parse(readFileSync(join(global, 'package.json'), 'utf8')).version, FIX);
  c.group('SIGINT');
  assert.deepEqual(await c.ended(), { code: 0, signal: null });
}));

test('a version that failed is remembered by the process although the state file could not be written: it is not offered again, and the audit log has the run once', opt, async () => {
  const bad = pretendPackage(join(PACKAGES, 'bad'), FIX, 'process.exit(3);');
  await installed(bad, async (c) => {
    mkdirSync(join(c.support, 'repair-install', 'state.json', 'x'), { recursive: true });
    assert.equal((await c.api('repair_install_start')).body.state, 'running');
    await until(`the old TILL is back\n${c.err}`, async () => /opens again/.test(c.err) && (await c.health())?.ok === true);
    await until('the audit log', () => c.audit().at(-1) === 'failed');
    const again = await c.api('repair_install_start');
    assert.equal(again.body.state, 'unavailable', JSON.stringify(again.body));
    await sleep(300);
    assert.deepEqual(c.audit().filter((a) => a === 'started' || a === 'failed'), ['started', 'failed']);
  });
});

test('a repair that falls soon after its release, while the `till` command stayed: the old TILL started again installs it neither by itself nor by a click', opt, async () => {
  // As the real one: it writes `done` with its own hand before it says that it is released.
  const falls = pretendPackage(join(PACKAGES, 'falls'), FIX, `${READY}
on('release', async (m) => {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.TILL_SUPPORT_DIR + '/repair-install/state.json', JSON.stringify({ v: 1, run: { ...m.run, phase: 'done' }, nextStart: null, cancelled: null }));
  say({ till: 'released' });
  setTimeout(() => process.exit(5), 300);
});`);
  await installed(falls, async (c) => {
    assert.equal((await c.api('settings_set', { key: 'releases.repair_install', value: 'next_start', reason: 'Test', idempotencyKey: 's2' })).body.ok, true);
    assert.equal((await c.api('repair_install_start')).body.state, 'running');
    assert.deepEqual(await c.ended(), { code: 5, signal: null });
    assert.deepEqual([c.run()?.phase, c.run()?.reason], ['failed', 'new_ended_soon: exit 5']);
    for (const mode of ['next_start', 'quiet']) {
      c.err = '';
      await c.start();
      assert.equal((await c.api('settings_set', { key: 'releases.repair_install', value: mode, reason: 'Test', idempotencyKey: `m-${mode}` })).body.ok, true);
      assert.equal((await c.api('get_update_status')).body.warning.install.state, 'unavailable', mode);
      assert.equal((await c.api('repair_install_start')).body.state, 'unavailable', mode);
      await sleep(300);
      c.group('SIGINT');
      assert.deepEqual(await c.ended(), { code: 0, signal: null });
    }
    assert.deepEqual(c.audit().filter((a) => a === 'started' || a === 'failed'), ['started', 'failed']);
  }, { npm: 'fails' });
});

test('the `till` command moves only to a version that runs: a fall before the move or in the middle of npm leaves the old one, whole', opt, async () => {
  const falls = pretendPackage(join(PACKAGES, 'falls-later'), FIX, `${READY} on('release', () => { say({ till: 'released' }); setTimeout(() => process.exit(5), 900); });`);
  /** @param {{ npm?: string, commandAfterMs?: number }} o @param {boolean} begun */
  const stays = (o, begun) =>
    installed(falls, async (c, global) => {
      assert.equal((await c.api('repair_install_start')).body.state, 'running');
      assert.deepEqual(await c.ended(), { code: 5, signal: null });
      const asked = join(global, '..', '..', '..', 'npm', 'asked.txt');
      assert.equal(existsSync(asked), begun, 'whether npm was asked at all');
      // Longer than the pretend npm needs.
      await sleep(2800);
      assert.equal(JSON.parse(readFileSync(join(global, 'package.json'), 'utf8')).version, OLD);
      assert.equal(c.run()?.phase, 'failed');
      c.err = '';
      await c.start();
      assert.equal((await c.api('delivery_status')).body.version, OLD);
    }, o);
  await Promise.all([stays({ npm: 'slow' }, true), stays({ commandAfterMs: 5000 }, false)]);
});
