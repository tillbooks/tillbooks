// @ts-check
/**
 * O01 §2e: THE INSTALLER OF A REPAIR UP TO THE SWITCH, WITH FAKES. No network, no npm, no second TILL: npm is a recorder
 * that puts a `package.json` into a pretend folder, the clock is a number, the state file is an object, the guard is a
 * recorder that takes the run. The one real thing is the backup, taken from a book of invented entries in a temporary
 * folder. The switch itself runs with real processes in `repair-switch.test.mjs`. Every version, name, figure and path is
 * invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync, openSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { channelOf, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { createRepairInstaller, repairEligibility, strictestChoices, REPAIR_ANSWER_SECONDS_SETTING } from '../../dist/core/releases/repairInstaller.js';
import { proveOnCopy, readPackageFacts } from '../../dist/core/releases/repairProof.js';
import { readRepairState, writeRepairState, recallRepairState, rememberRepairState, EMPTY_REPAIR_STATE } from '../../dist/core/releases/repairState.js';
import { takeRepairBackup, verifyRepairBackup, npmCommand, stageOf } from '../../dist/api/repair-install-host.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { landComputerSetting } from '../../dist/core/settings/computerSettings.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { refuseUpgrade } from '../../dist/core/store/generation.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const T0 = '2026-12-28T08:00:00.000Z';
const TEXT = 'Beispiel: Skonto wird in der MWST-Abrechnung doppelt abgezogen.';
const OLD = '1.0.0-beta.11';
const FIX = '1.0.0-beta.11.1';
const LATER = '1.0.0-beta.11.2';
const GEN = 7;
const NEW_DIR = '/pretend/support/repair-install/versions/fix/node_modules/tillbooks';
const GLOBAL_DIR = '/pretend/lib/node_modules/tillbooks';
const SCRATCH = '/pretend/support/repair-install/proof-run1.db';

/** What npm said last, as the cache holds it. */
const cacheOf = (/** @type {Record<string, string>} */ warnings, latest = FIX, bookGeneration = GEN, installed = OLD) => ({
  installed, channel: channelOf(installed), attemptedAt: T0, checkedAt: T0, latest, bookGeneration, securityVersion: null, warnings, warningsCheckedAt: T0,
});
const NAMED = { [OLD]: `${TEXT} [till fix=${FIX}]` };

/**
 * A pretend computer.
 * @param {{ kind?: 'npx' | 'global' | 'other', facts?: Record<string, unknown> }} [o]
 */
function computer(o = {}) {
  const kind = o.kind ?? 'npx';
  /** @type {any} */
  const c = {
    ms: Date.parse(T0),
    /** Every outside effect, in the order it happened. */
    did: /** @type {string[]} */ ([]),
    state: /** @type {any} */ (structuredClone(EMPTY_REPAIR_STATE)),
    audits: /** @type {string[]} */ ([]),
    logs: /** @type {string[]} */ ([]),
    facts: { installed: OLD, installKind: kind, served: false, supervised: false, held: false, book: true, ownGeneration: GEN, cache: cacheOf(NAMED), ...(o.facts ?? {}) },
    choices: /** @type {any} */ ({ mode: 'quiet', quietMinutes: 10, answerSeconds: 90 }),
    lastRequest: /** @type {string | null} */ (null),
    job: false,
    /** How often npm was asked right before an install, and what it says. */
    asked: /** @type {string[]} */ ([]),
    npmSays: /** @type {any} */ ({ ok: true, integrity: 'sha512-aa' }),
    /** Whether the guard takes the run: not while TILL closes. */
    guardTakes: true,
    handed: /** @type {any} */ (null),
    backupProof: /** @type {any} */ ({ ok: true }),
    /** What the new build does on the copy of the book, before the old TILL closes. */
    copyProof: /** @type {any} */ ({ ok: true }),
    /** What the fetch does: by default it puts the asked version, at this book format, into the new folder. */
    fetch: /** @type {(version: string, signal: AbortSignal) => Promise<{ dir: string }>} */ (async (version) => {
      c.disk[NEW_DIR] = { version, bookGeneration: GEN };
      return { dir: NEW_DIR };
    }),
    disk: /** @type {Record<string, { version: string, bookGeneration: number | null }>} */ ({}),
    swept: 0,
    audit: /** @type {(run: any, step: any) => void} */ ((run, step) => void c.audits.push(`${run.version}:${step.step}`)),
  };
  const now = () => new Date(c.ms).toISOString();
  /** @type {import('../../dist/core/releases/repairInstaller.js').RepairInstallerPorts} */
  c.ports = {
    now,
    facts: () => c.facts,
    // What the computer decided, read fresh. `c.choices = null`: it cannot be read.
    askNpm: async (version) => (c.asked.push(version), c.npmSays),
    policy: () => c.choices,
    proveOnCopy: async (_run, dir) => (c.did.push(`prove ${dir}`), c.copyProof),
    lastRequestAt: () => c.lastRequest,
    jobRunning: () => c.job,
    takeBackup: () => (c.did.push('backup'), { path: '/pretend/backups/repair-install/1/till.db', sha256: 'aa' }),
    verifyBackup: () => (c.did.push('verify'), c.backupProof),
    fetchVersion: (version, integrity, signal) => (c.did.push(`fetch ${version}`), assert.equal(integrity, 'sha512-aa'), c.fetch(version, signal)),
    readPackage: (dir) => (c.did.push(`read ${dir}`), c.disk[dir] ?? null),
    finalizeFor: (version, k) => (k === 'global' ? { command: ['npm', 'install', '-g', `tillbooks@${version}`], dir: GLOBAL_DIR } : null),
    readState: () => structuredClone(c.state),
    writeState: (state) => void (c.state = structuredClone(state)),
    handOver: (run) => (c.did.push('hand over'), (c.handed = run), c.guardTakes),
    sweep: () => void (c.swept += 1),
    audit: (run, step) => c.audit(run, step),
    newId: () => 'run1',
    log: (line) => void c.logs.push(line),
  };
  c.installer = createRepairInstaller(c.ports);
  /** A TILL of `version` that starts on this computer afterwards, with its own installer over the same state file. */
  c.restartedAs = (/** @type {string} */ version) => {
    c.facts = { ...c.facts, installed: version };
    c.installer = createRepairInstaller(c.ports);
    return c.installer;
  };
  /** The switch went well: the new TILL was started for the run and is released. */
  c.switched = () => {
    const fresh = c.restartedAs(FIX);
    fresh.released(structuredClone(c.handed));
    fresh.atStart();
    return fresh;
  };
  c.start = (version = FIX) => c.installer.port.start({ version, actor: 'person:mia', now: now(), workspaceId: 'ws1' });
  c.cancel = (version = FIX) => c.installer.port.cancel({ version, actor: 'person:mia', now: now(), workspaceId: 'ws1' });
  c.status = (mode = 'quiet', version = FIX) => c.installer.port.status({ version, mode, quietMinutes: c.choices.quietMinutes, now: now(), workspaceId: 'ws1' });
  c.steps = () => (c.state.run?.steps ?? []).map((/** @type {any} */ s) => s.step);
  return c;
}

test('npx and global, the happy path: backup proven, then the fetch, then the proofs, and only then the guard gets the run', async () => {
  for (const kind of /** @type {const} */ (['npx', 'global'])) {
    const c = computer({ kind });
    assert.deepEqual(c.start(), { state: 'running', plannedAt: null });
    assert.deepEqual(c.did, [], 'the answer to the click goes out before the copy is taken');
    await c.installer.idle();
    assert.deepEqual(c.did, ['backup', 'verify', `fetch ${FIX}`, `read ${NEW_DIR}`, `prove ${NEW_DIR}`, 'hand over']);
    const run = c.handed;
    assert.deepEqual([run.phase, run.newDir, run.from, run.version, run.kind, run.answerSeconds], ['switching', NEW_DIR, OLD, FIX, kind, 90]);
    assert.deepEqual(run.finalize, kind === 'npx' ? null : { command: ['npm', 'install', '-g', `tillbooks@${FIX}`], dir: GLOBAL_DIR });
    assert.deepEqual(Object.keys(run).filter((k) => /pid/i.test(k)), [], 'a run knows no process numbers');
    assert.deepEqual(c.steps(), ['started', 'backup_verified', 'fetched', 'proven_on_copy', 'handed_over']);

    // The new TILL is released: what the guard wrote and its own word reach the audit log, each once.
    c.audits.length = 0;
    run.steps.push({ at: T0, step: 'old_closed' });
    const fresh = c.switched();
    fresh.tick();
    assert.deepEqual([c.state.run.phase, c.audits], ['done', [`${FIX}:old_closed`, `${FIX}:done`]]);
    assert.equal(c.status().state, 'done');
    // A global install hears whether its `till` command was moved; npx has none.
    fresh.commandMoved(false);
    assert.deepEqual([c.steps().at(-1), c.state.run.phase], [kind === 'global' ? 'command_not_moved' : 'done', 'done']);
  }
});

test('every case that is not the named repair on an npm install answers unavailable and installs nothing', async () => {
  /** @type {[string, Record<string, unknown>, string, string][]} */
  const cases = [
    ['another kind of install', { installKind: 'other' }, FIX, 'install_kind'],
    ['served or cloud mode', { served: true }, FIX, 'served'],
    ['under the desktop app', { supervised: true }, FIX, 'supervised'],
    ['a book an upgrade holds', { held: true }, FIX, 'held'],
    ['no book file', { book: false }, FIX, 'no_book'],
    ['the repair changes the book format', { cache: cacheOf(NAMED, FIX, GEN + 1) }, FIX, 'book_format'],
    ['the release does not say its book format', { cache: cacheOf(NAMED, FIX, /** @type {any} */ (null)) }, FIX, 'book_format'],
    ['the named repair is not the newest version', { cache: cacheOf(NAMED, LATER) }, FIX, 'book_format'],
    ['the warning names no repair', { cache: cacheOf({ [OLD]: TEXT }) }, FIX, 'not_named_repair'],
    ['another version than the named one', { cache: cacheOf({ [OLD]: `${TEXT} [till fix=${FIX}]` }, LATER) }, LATER, 'not_named_repair'],
    ['a named repair somebody warns about', { cache: cacheOf({ [OLD]: `${TEXT} [till fix=${FIX}]`, [FIX]: 'Beispiel: auch betroffen.' }) }, FIX, 'not_named_repair'],
    ['an older version', { installed: LATER, cache: cacheOf({ [LATER]: `${TEXT} [till fix=${FIX}]` }, LATER, GEN, LATER) }, FIX, 'not_newer'],
    ['the version that runs', { cache: cacheOf({ [OLD]: `${TEXT} [till fix=${OLD}]` }) }, OLD, 'not_newer'],
    ['no warning about the version that runs', { cache: cacheOf({}) }, FIX, 'no_warning'],
    ['nobody looked', { cache: null }, FIX, 'no_warning'],
  ];
  for (const [name, facts, version, reason] of cases) {
    const c = computer({ facts });
    assert.deepEqual(repairEligibility(version, c.facts), { ok: false, reason }, name);
    assert.deepEqual(c.start(version), { state: 'unavailable', plannedAt: null }, name);
    assert.deepEqual(c.status('quiet', version), { state: 'unavailable', plannedAt: null }, name);
    c.lastRequest = null;
    c.installer.tick();
    await c.installer.idle();
    assert.deepEqual([c.did, c.state.run], [[], null], `${name}: no backup, no fetch, no run`);
  }
  assert.deepEqual(repairEligibility(FIX, computer().facts), { ok: true });
});

test('the setting off: nothing is planned and no tick installs; a person who clicks still installs', async () => {
  const c = computer();
  c.choices = { ...c.choices, mode: 'off' };
  assert.deepEqual(c.status('off'), { state: 'none', plannedAt: null });
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did, []);
  // The setting was quiet when the screens asked, and is off by the time of the tick: the tick reads it anew.
  c.status('quiet');
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did, [], 'a company that turned it off in the meantime gets no install');
  assert.equal(c.start().state, 'running');
  await c.installer.idle();
  assert.equal(c.did.includes('hand over'), true);
});

test('the quiet moment: planned for the last request plus the minutes, and a tick begins only when nobody asked and no job runs', async () => {
  const c = computer();
  c.lastRequest = '2026-12-28T07:55:00.000Z';
  assert.deepEqual(c.status(), { state: 'planned', plannedAt: '2026-12-28T08:05:00.000Z' });
  c.installer.tick();
  assert.deepEqual(c.did, [], 'five minutes after the last request is not quiet');
  c.ms = Date.parse('2026-12-28T08:06:00.000Z');
  assert.deepEqual(c.status(), { state: 'planned', plannedAt: '2026-12-28T08:06:00.000Z' }, 'never a time that is over');
  c.job = true;
  c.installer.tick();
  assert.deepEqual(c.did, [], 'a running job is not a quiet moment');
  c.job = false;
  c.lastRequest = '2026-12-28T08:05:30.000Z';
  c.installer.tick();
  assert.deepEqual(c.did, [], 'somebody asked again');
  c.ms = Date.parse('2026-12-28T08:16:00.000Z');
  c.installer.tick();
  // The time the line last showed stays with the run: `plannedAt` on the state `running`, and in the state file.
  assert.deepEqual(c.status(), { state: 'running', plannedAt: '2026-12-28T08:06:00.000Z' });
  await c.installer.idle();
  assert.deepEqual([c.did.at(-1), c.state.run.actor, c.state.run.workspaceId, c.state.run.plannedAt, c.state.run.trigger], ['hand over', 'system', 'ws1', '2026-12-28T08:06:00.000Z', 'quiet']);
});

test('next_start: never by a tick; the repair is noted and the run begins when TILL is next started, if the company still wants it', async () => {
  const c = computer();
  c.choices = { ...c.choices, mode: 'next_start' };
  assert.deepEqual(c.status('next_start'), { state: 'planned', plannedAt: null });
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did, c.state.nextStart], [[], { version: FIX, workspaceId: 'ws1' }]);

  // The next start of the old version.
  const next = c.restartedAs(OLD);
  next.atStart();
  assert.deepEqual(next.port.status({ version: FIX, mode: 'next_start', quietMinutes: 10, now: T0 }), { state: 'running', plannedAt: null });
  await next.idle();
  assert.deepEqual([c.did.at(-1), c.state.run.actor, c.state.nextStart], ['hand over', 'system', null]);

  // A company that chose off in the meantime gets nothing at the start, and the note is gone.
  const d = computer();
  d.choices = { ...d.choices, mode: 'next_start' };
  d.status('next_start');
  d.installer.tick();
  d.choices = { ...d.choices, mode: 'off' };
  const off = d.restartedAs(OLD);
  off.atStart();
  await off.idle();
  assert.deepEqual([d.did, d.state.nextStart, d.state.run], [[], null, null]);
});

test('the backup is not proven: nothing is fetched, nothing stops, the state reads unavailable', async () => {
  const c = computer();
  c.backupProof = { ok: false, reason: 'integrity check: Beispiel' };
  assert.equal(c.start().state, 'running');
  await c.installer.idle();
  assert.deepEqual(c.did, ['backup', 'verify'], 'no fetch, no switch');
  assert.deepEqual([c.state.run.phase, c.state.run.reason], ['failed', 'backup_not_verified: integrity check: Beispiel']);
  assert.deepEqual(c.status(), { state: 'unavailable', plannedAt: null });
  // A failed repair does not try again, neither by itself nor by a click.
  c.ms += 60 * 60_000;
  c.installer.tick();
  assert.equal(c.start().state, 'unavailable');
  await c.installer.idle();
  assert.deepEqual(c.did, ['backup', 'verify']);
  assert.equal(c.audits.at(-1), `${FIX}:failed`);
});

test('a backup that cannot be written: the same, nothing is fetched', async () => {
  const c = computer();
  c.ports.takeBackup = () => {
    throw new Error('Beispiel: kein Platz');
  };
  c.start();
  await c.installer.idle();
  assert.deepEqual([c.did, c.state.run.reason], [[], 'backup_failed: Beispiel: kein Platz']);
});

test('the fetch fails: the old TILL keeps running, nothing is switched', async () => {
  const c = computer();
  c.fetch = async () => {
    throw new Error('npm ended with 1');
  };
  c.start();
  await c.installer.idle();
  assert.deepEqual(c.did, ['backup', 'verify', `fetch ${FIX}`]);
  assert.deepEqual([c.state.run.phase, c.state.run.reason], ['failed', 'fetch_failed: npm ended with 1']);
  assert.equal(c.status().state, 'unavailable');
});

test('the version on disk is read, not assumed: another version, an unreadable folder or another book format stops before the switch', async () => {
  /** @type {[string, (c: any) => void, string][]} */
  const cases = [
    ['npm put another version there', (c) => void (c.disk[NEW_DIR] = { version: LATER, bookGeneration: GEN }), `wrong_version_on_disk: ${LATER}`],
    ['the old version came back from a cache', (c) => void (c.disk[NEW_DIR] = { version: OLD, bookGeneration: GEN }), `wrong_version_on_disk: ${OLD}`],
    ['no package file', () => undefined, 'wrong_version_on_disk: unreadable'],
    ['the version is right and the book format is not', (c) => void (c.disk[NEW_DIR] = { version: FIX, bookGeneration: GEN + 1 }), `book_format_on_disk: ${GEN + 1}`],
  ];
  for (const [name, put, reason] of cases) {
    const c = computer();
    c.fetch = async () => (put(c), { dir: NEW_DIR });
    c.start();
    await c.installer.idle();
    assert.deepEqual([c.state.run.phase, c.state.run.reason], ['failed', reason], name);
    assert.deepEqual([c.did.includes('hand over')], [false], `${name}: the old TILL was not stopped`);
  }
});

test('Abbrechen before the switch: the fetch is stopped, nothing is switched, the old TILL runs on, and nothing plans itself again', async () => {
  const c = computer();
  /** @type {(v: { dir: string }) => void} */
  let arrive = () => undefined;
  /** @type {AbortSignal | undefined} */
  let seen;
  c.fetch = (_version, signal) => ((seen = signal), new Promise((resolve) => void (arrive = resolve)));
  c.start();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([c.did, c.state.run.phase], [['backup', 'verify', `fetch ${FIX}`], 'fetching']);
  assert.deepEqual(c.cancel(), { state: 'none', plannedAt: null });
  assert.equal(seen?.aborted, true, 'npm is told to stop');
  c.disk[NEW_DIR] = { version: FIX, bookGeneration: GEN };
  arrive({ dir: NEW_DIR });
  await c.installer.idle();
  assert.deepEqual([c.state.run.phase, c.did.includes('hand over')], ['cancelled', false]);
  assert.deepEqual(c.status(), { state: 'none', plannedAt: null });
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.equal(c.did.filter((d) => d === 'backup').length, 1, 'a quiet moment does not start what a person stopped');
  // A person's click starts it again.
  c.fetch = async () => ({ dir: NEW_DIR });
  assert.equal(c.start().state, 'running');
  await c.installer.idle();
  assert.equal(c.did.at(-1), 'hand over');
});

test('Abbrechen of a planned install: it is not planned again until a person starts it', async () => {
  const c = computer();
  assert.equal(c.status().state, 'planned');
  assert.deepEqual(c.cancel(), { state: 'none', plannedAt: null });
  assert.deepEqual(c.status(), { state: 'none', plannedAt: null });
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did, []);
  assert.equal(c.restartedAs(OLD).port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0 }).state, 'none', 'kept over a restart');
});

test('Abbrechen after the switch began: there is no way back by a button, and the run goes on', async () => {
  const c = computer();
  c.start();
  await c.installer.idle();
  assert.equal(c.state.run.phase, 'switching');
  assert.deepEqual(c.cancel(), { state: 'running', plannedAt: null });
  assert.deepEqual([c.state.run.phase, c.state.cancelled], ['switching', null]);
});

test('a TILL that closes takes no switch: the run is interrupted, which is no failure', async () => {
  const c = computer();
  c.guardTakes = false;
  c.start();
  await c.installer.idle();
  assert.deepEqual([c.state.run.phase, c.state.run.reason, c.status().state], ['interrupted', null, 'planned']);
});

test('the new TILL, while it is held, leaves the run alone: it is the old one\'s until the release', async () => {
  const c = computer();
  c.start();
  await c.installer.idle();
  const before = JSON.stringify(c.state);
  c.facts = { ...c.facts, held: true };
  const fresh = c.restartedAs(FIX);
  fresh.tick();
  assert.equal(c.status().state, 'running');
  assert.equal(c.start().state, 'running');
  await fresh.idle();
  assert.deepEqual([JSON.stringify(c.state), c.did.at(-1)], [before, 'hand over']);
});

test('what the process knows survives a file that cannot be written: a failed version stays failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-memory-'));
  try {
    // Something else lies where the state file belongs.
    mkdirSync(join(dir, 'repair-install', 'state.json', 'x'), { recursive: true });
    const memory = { state: null };
    assert.deepEqual(recallRepairState(dir, memory), EMPTY_REPAIR_STATE);
    assert.equal(rememberRepairState(dir, memory, { ...EMPTY_REPAIR_STATE, cancelled: FIX }), false);
    const known = recallRepairState(dir, memory);
    assert.equal(known.cancelled, FIX);
    known.cancelled = null;
    assert.equal(recallRepairState(dir, memory).cancelled, FIX, 'a copy: nobody changes the memory by reading it');
    assert.deepEqual(recallRepairState(dir, { state: null }), EMPTY_REPAIR_STATE, 'another process knows nothing of it');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one run only: a second start, a tick and another version while one runs begin nothing', async () => {
  const c = computer();
  /** @type {(v: { dir: string }) => void} */
  let arrive = () => undefined;
  c.fetch = () => new Promise((resolve) => void (arrive = resolve));
  assert.equal(c.start().state, 'running');
  assert.equal(c.start().state, 'running');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  c.status();
  c.ms += 60 * 60_000;
  c.installer.tick();
  assert.equal(c.start().state, 'running');
  assert.equal(c.start(LATER).state, 'running');
  c.disk[NEW_DIR] = { version: FIX, bookGeneration: GEN };
  arrive({ dir: NEW_DIR });
  await c.installer.idle();
  assert.deepEqual(c.did, ['backup', 'verify', `fetch ${FIX}`, `read ${NEW_DIR}`, `prove ${NEW_DIR}`, 'hand over']);
  // While the guard has it, no second run begins either.
  assert.equal(c.start().state, 'running');
  await c.installer.idle();
  assert.equal(c.did.filter((d) => d === 'backup').length, 1);
});

test('after a crash: a start reads the half-done run and finishes it', async () => {
  // (a) The old TILL died while it fetched. Nothing was replaced: the run is closed, the old TILL runs.
  const a = computer();
  a.fetch = () => new Promise(() => undefined);
  a.start();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(a.state.run.phase, 'fetching');
  const again = a.restartedAs(OLD);
  again.atStart();
  // Not a failure: nothing was replaced, so the version is not given up. It is planned again.
  assert.deepEqual([a.state.run.phase, a.state.run.reason, a.steps().at(-1)], ['interrupted', null, 'interrupted_before_switch']);
  assert.equal(again.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0 }).state, 'planned');

  // (b) The computer went down during the switch. The next start is an ordinary one, whichever version it is: the book is
  // whole, the run without an end is noted, and nothing is a failure.
  for (const version of [OLD, FIX]) {
    const b = computer();
    b.start();
    await b.installer.idle();
    assert.equal(b.state.run.phase, 'switching');
    b.restartedAs(version).atStart();
    assert.deepEqual([b.state.run.phase, b.state.run.reason, b.steps().at(-1), b.audits.at(-1)], ['interrupted', null, 'interrupted_during_switch', `${FIX}:interrupted_during_switch`]);
  }
});

test('audit rows that cannot be written now are kept and written later, each once', async () => {
  const c = computer();
  let held = true;
  c.audit = (run, step) => {
    if (held) throw new Error('held');
    c.audits.push(`${run.version}:${step.step}`);
  };
  c.backupProof = { ok: false, reason: 'Beispiel' };
  c.start();
  await c.installer.idle();
  assert.deepEqual([c.audits, c.state.run.audited], [[], 0]);
  held = false;
  c.installer.tick();
  c.installer.tick();
  assert.deepEqual(c.audits, [`${FIX}:started`, `${FIX}:failed`]);
});

test('the state file: written whole, owner-only, and a file that is not ours reads as empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-state-'));
  try {
    assert.deepEqual(readRepairState(dir), EMPTY_REPAIR_STATE);
    writeRepairState(dir, { v: 1, run: null, nextStart: { version: FIX, workspaceId: 'ws1' }, cancelled: LATER });
    assert.deepEqual(readRepairState(dir), { v: 1, run: null, nextStart: { version: FIX, workspaceId: 'ws1' }, cancelled: LATER });
    const file = join(dir, 'repair-install', 'state.json');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
    writeFileSync(file, '{"v":2,"run":{"version":"x"}}');
    assert.deepEqual(readRepairState(dir), EMPTY_REPAIR_STATE);
    writeFileSync(file, 'Beispiel');
    assert.deepEqual(readRepairState(dir), EMPTY_REPAIR_STATE);
    // A package folder says its version and its book format in its own file.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tillbooks', version: FIX, till: { bookGeneration: GEN } }));
    assert.deepEqual(readPackageFacts(dir), { name: 'tillbooks', version: FIX, bookGeneration: GEN });
    assert.equal(readPackageFacts(join(dir, 'nichts')), null);
    assert.deepEqual(stageOf(dir, FIX), { stage: join(dir, 'repair-install', 'versions', FIX), dir: join(dir, 'repair-install', 'versions', FIX, 'node_modules', 'tillbooks') });
    assert.equal(npmCommand({}, join(dir, 'bin', 'node')), null, 'no npm beside node: nothing is fetched');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the backup, for real: a copy of a book of invented entries is proven, and a damaged, emptier or changed copy is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-backup-'));
  try {
    const location = join(dir, 'till.db');
    const store = new SqliteStore({ location, clock: fixedClock(T0), beforeUpgrade: refuseUpgrade('test') });
    /** @type {any} */
    const deps = { store, clock: fixedClock(T0), ids: sequenceIdGen(), actor: 'studio', embedder: true };
    const { workspaceId, accId } = mintWorkspace(deps);
    for (const n of [1, 2, 3]) {
      const posted = /** @type {any} */ (getAction('post_entry')?.run(deps, { workspaceId, date: '2026-11-0' + n, source: 'manual', idempotencyKey: `e${n}`, lines: [{ account: accId('1020'), debit: 1000 * n }, { account: accId('3200'), credit: 1000 * n }] }));
      assert.equal(posted.ok, true, JSON.stringify(posted));
    }
    const backup = takeRepairBackup(location, join(dir, 'backups'), `${OLD}-to-${FIX}`, new Date(T0));
    assert.deepEqual([backup.entries, backup.path], [3, join(dir, 'backups', 'repair-install', `20261228T080000Z-${OLD}-to-${FIX}`, 'till.db')]);
    assert.deepEqual(verifyRepairBackup(backup), { ok: true });
    assert.equal(JSON.parse(readFileSync(join(backup.path, '..', 'note.json'), 'utf8')).generation, SCHEMA_GENERATION);
    // A second copy in the same second gets its own folder; nothing is overwritten.
    const second = takeRepairBackup(location, join(dir, 'backups'), `${OLD}-to-${FIX}`, new Date(T0));
    assert.notEqual(second.path, backup.path);
    assert.equal(existsSync(backup.path), true);

    assert.equal(verifyRepairBackup({ ...backup, entries: 4 }).ok, false, 'fewer entries than the book held');
    assert.equal(verifyRepairBackup({ ...backup, sha256: 'ab'.repeat(32) }).ok, false, 'not the bytes that were written');
    assert.equal(verifyRepairBackup({ ...backup, path: join(dir, 'nichts.db') }).ok, false, 'no file');
    // Bytes in the middle of the copy are overwritten: the proof fails, whatever SQLite still reads.
    const fd = openSync(second.path, 'r+');
    writeSync(fd, Buffer.alloc(8192, 0x58), 0, 8192, 4096);
    closeSync(fd);
    assert.equal(verifyRepairBackup(second).ok, false, 'a damaged copy');
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the doors tell the host about every verb, with its kind and its seat, and a listener that fails changes no answer', () => {
  /** @type {any[]} */
  const seen = [];
  /** @type {any} */
  const deps = { ...freshDeps(T0), actor: 'studio', verbSeen: (/** @type {any} */ s) => void seen.push(s) };
  const { workspaceId } = mintWorkspace(deps);
  const read = /** @type {any} */ (getAction('whats_new'));
  assert.equal(runGoverned(deps, read, { workspaceId }).ok, true);
  assert.equal(runGoverned({ ...deps, actor: 'agent' }, read, { workspaceId }).ok, true);
  assert.deepEqual(seen, [{ name: 'whats_new', kind: 'read', governed: false }, { name: 'whats_new', kind: 'read', governed: true }]);
  const loud = { ...deps, verbSeen: () => { throw new Error('Beispiel'); } };
  assert.equal(runGoverned(loud, read, { workspaceId }).ok, true);
});

/** A company whose TILL carries the real installer over the pretend computer, behind the two verbs. */
function company(/** @type {any} */ c) {
  const dir = mkdtempSync(join(tmpdir(), 'till-repair-verbs-'));
  /** @type {any} */
  const deps = { ...freshDeps(T0), supportDir: dir, actor: 'studio', installKind: 'npx', repairInstall: c.installer.port };
  const { workspaceId } = mintWorkspace(deps);
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] */
  const run = (name, input = {}, actor = 'studio') => /** @type {any} */ (getAction(name)?.run({ ...deps, actor }, { workspaceId, ...input }));
  let n = 0;
  const set = (/** @type {string} */ key, /** @type {unknown} */ value, actor = 'studio') => run('settings_set', { key, value, reason: 'Test', idempotencyKey: `${key}-${(n += 1)}` }, actor);
  assert.equal(set('releases.update_check', 'on').ok, true);
  const fix = `${TILL_PACKAGE_VERSION}.1`;
  const cache = { installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: T0, checkedAt: T0, latest: fix, bookGeneration: SCHEMA_GENERATION, securityVersion: null, warnings: { [TILL_PACKAGE_VERSION]: `${TEXT} [till fix=${fix}]` }, warningsCheckedAt: T0 };
  writeUpdateCache(dir, cache);
  // The pretend computer is this install: the version that runs and this build's book format.
  c.facts = { ...c.facts, installed: TILL_PACKAGE_VERSION, ownGeneration: SCHEMA_GENERATION, cache };
  c.fetch = async (/** @type {string} */ version) => ((c.disk[NEW_DIR] = { version, bookGeneration: SCHEMA_GENERATION }), { dir: NEW_DIR });
  // This pretend host cannot read a company's settings: what the verb read from the company counts.
  c.choices = null;
  return { deps, workspaceId, run, set, fix, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('through the verbs: an agent and a person without the right start and stop nothing; a person with it starts the one run', async () => {
  const c = computer();
  const w = company(c);
  try {
    assert.deepEqual(w.run('get_update_status').warning.install, { mode: 'quiet', kind: 'able', plannedAt: T0, state: 'planned' });
    // An agent: refused as a call, whatever it sends.
    for (const verb of ['repair_install_start', 'repair_install_cancel']) {
      assert.deepEqual([w.run(verb, {}, 'agent').ok, w.run(verb, {}, 'agent').error], [false, 'person_only'], verb);
    }
    // A person without the right to change the settings.
    const invited = w.run('invite_member', { email: 'lea.muster@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'inv-1' });
    assert.equal(w.run('accept_invite', { token: invited.token }, 'person:lea').ok, true);
    const role = w.run('define_role', { name: 'Eigene Rolle', capabilities: ['read_books', 'read_master_data'], idempotencyKey: 'role-1' });
    const seat = w.run('list_members').members.find((/** @type {any} */ m) => m.actorId === 'person:lea');
    assert.equal(w.run('set_role', { memberId: seat.memberId, role: role.role?.id ?? role.roleId }).ok, true);
    assert.equal(w.run('repair_install_start', {}, 'person:lea').ok, false);
    assert.equal(w.run('repair_install_cancel', {}, 'person:lea').ok, false);
    await c.installer.idle();
    assert.deepEqual([c.did, c.state.run, c.state.cancelled], [[], null, null], 'the installer heard nothing');

    // An agent changes none of the three settings.
    for (const [key, value] of /** @type {[string, unknown][]} */ ([['releases.repair_install', 'off'], ['releases.repair_quiet_minutes', 1], [REPAIR_ANSWER_SECONDS_SETTING, 600]])) {
      assert.equal(w.set(key, value, 'agent').ok, false, `${key}: an agent does not set it`);
    }
    assert.equal(w.set(REPAIR_ANSWER_SECONDS_SETTING, 45).ok, true);

    // The time the line showed stays with the run that a click begins.
    assert.deepEqual(w.run('repair_install_start'), { ok: true, version: w.fix, state: 'running', plannedAt: T0 });
    assert.deepEqual(w.run('repair_install_start'), { ok: true, version: w.fix, state: 'running', plannedAt: T0 });
    assert.equal(w.run('get_update_status').warning.install.state, 'running');
    await c.installer.idle();
    assert.deepEqual(c.did, ['backup', 'verify', `fetch ${w.fix}`, `read ${NEW_DIR}`, `prove ${NEW_DIR}`, 'hand over']);
    assert.deepEqual([c.state.run.actor, c.state.run.workspaceId, c.state.run.answerSeconds], ['studio', w.workspaceId, 45], 'the time limit is the company\'s setting');
    assert.equal(w.run('repair_install_cancel').state, 'running', 'after the switch began there is no way back by the verb');
  } finally { w.done(); }
});

test('through the verbs: with the setting off nothing is planned, and served mode never reaches a run', async () => {
  const c = computer();
  const w = company(c);
  try {
    assert.equal(w.set('releases.repair_install', 'off').ok, true);
    assert.equal(w.run('get_update_status').warning.install.state, 'none');
    c.ms += 60 * 60_000;
    c.installer.tick();
    await c.installer.idle();
    assert.deepEqual(c.did, []);
    assert.equal(w.set('releases.repair_install', 'quiet').ok, true);
    c.facts = { ...c.facts, served: true };
    assert.equal(w.run('get_update_status').warning.install.state, 'unavailable');
    assert.deepEqual(w.run('repair_install_start'), { ok: true, version: w.fix, state: 'unavailable', plannedAt: null });
    await c.installer.idle();
    assert.deepEqual([c.did, c.state.run], [[], null]);
  } finally { w.done(); }
});

test('the third setting: 90 seconds by default, a person only, and a backup brings no other value', () => {
  const def = settingDef(REPAIR_ANSWER_SECONDS_SETTING);
  assert.deepEqual([def?.default, def?.humanOnly, def?.schema, def?.portable], [90, true, { type: 'integer', min: 20, max: 600 }, 'computer']);
  assert.deepEqual(landComputerSetting(REPAIR_ANSWER_SECONDS_SETTING, '600'), { valueJson: null, leftOut: true });
});


// ---------------------------------------------------------------------------------------------------------------------
// THE CRITIC'S ROUND 1 (26.12.2026). Each test below was written to fail on the build the critic read, then the code
// was repaired. Findings 1 to 3 were also proven by mutation: the guard was broken again and the test seen to fail.
// ---------------------------------------------------------------------------------------------------------------------

test('finding 1: the new build is proven on a COPY of the book before the old TILL stops; one that would change the book never meets it', async () => {
  const c = computer();
  c.copyProof = { ok: false, reason: 'book_would_be_changed' };
  c.start();
  await c.installer.idle();
  assert.deepEqual(c.did, ['backup', 'verify', `fetch ${FIX}`, `read ${NEW_DIR}`, `prove ${NEW_DIR}`], 'no switch');
  assert.deepEqual([c.state.run.phase, c.state.run.reason], ['failed', 'not_proven_on_copy: book_would_be_changed']);
  assert.equal(c.status().state, 'unavailable', 'a build that is not of the same book format reads like one that cannot install by itself');
});

test('finding 1: the proof itself: the copy must be byte for byte what it was, answered by exactly the version, with the entries read', async () => {
  /** @param {{ after?: string, said?: any, before?: string | null }} o */
  const io = (o = {}) => {
    /** @type {any} */
    const t = { opened: /** @type {string[]} */ ([]), removed: /** @type {string[]} */ ([]), n: 0 };
    t.io = {
      sha256: () => ((t.n += 1) === 1 ? (o.before === undefined ? 'aa' : o.before) : (o.after ?? 'aa')),
      open: async (/** @type {string} */ dir, /** @type {string} */ scratch) => (t.opened.push(`${dir} ${scratch}`), o.said === undefined ? { version: FIX, entries: 3 } : o.said),
      remove: (/** @type {string} */ scratch) => void t.removed.push(scratch),
    };
    return t;
  };
  const input = { dir: NEW_DIR, scratch: SCRATCH, version: FIX, entries: 3 };
  const ok = io();
  assert.deepEqual(await proveOnCopy(input, ok.io), { ok: true });
  assert.deepEqual([ok.opened, ok.removed], [[`${NEW_DIR} ${SCRATCH}`], [SCRATCH]], 'the build opened the copy, never another file, and the copy is thrown away');
  for (const [name, o, reason] of /** @type {[string, any, string][]} */ ([
    ['the open changed the copy', { after: 'cc' }, 'book_would_be_changed'],
    ['another version answered', { said: { version: LATER, entries: 3 } }, `copy_opened_by: ${LATER}`],
    ['it did not read the journal the copy holds', { said: { version: FIX, entries: 2 } }, 'entries_read: 2 of 3'],
    ['it did not open the copy', { said: null }, 'new_build_did_not_open_the_copy'],
    ['the copy cannot be read', { before: null }, 'copy_unreadable'],
  ])) {
    const t = io(o);
    assert.deepEqual(await proveOnCopy(input, t.io), { ok: false, reason }, name);
    assert.deepEqual(t.removed, [SCRATCH], `${name}: the copy is thrown away whatever the answer`);
  }
});

test('finding 2: the quiet moment is asked again right before the old TILL stops; somebody who began to work during the fetch makes the run wait, with the fetched folder kept', async () => {
  const c = computer();
  c.status();
  c.ms += 60 * 60_000;
  // Somebody begins to work while npm fetches.
  c.fetch = async (/** @type {string} */ version) => {
    c.ms += 4 * 60_000;
    c.lastRequest = new Date(c.ms).toISOString();
    c.disk[NEW_DIR] = { version, bookGeneration: GEN };
    return { dir: NEW_DIR };
  };
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did.includes('hand over')], [false], 'the old TILL is not stopped under somebody who works');
  assert.deepEqual([c.state.run.phase, c.state.run.newDir, c.steps().at(-1)], ['waiting', NEW_DIR, 'waiting_for_quiet']);
  // To the screens that is `planned` again, with the new time: none of the five states was added.
  assert.deepEqual(c.status(), { state: 'planned', plannedAt: new Date(Date.parse(c.lastRequest) + 10 * 60_000).toISOString() });

  // Still not quiet at the next tick; and a job that runs is not quiet either.
  c.did.length = 0;
  c.ms += 5 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.equal(c.did.includes('hand over'), false);
  c.ms += 6 * 60_000;
  c.job = true;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did.includes('hand over'), c.state.run.phase], [false, 'waiting'], 'quiet by the clock, but a job runs');
  c.job = false;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did.filter((/** @type {string} */ d) => !d.startsWith('read ')), ['hand over'], 'the kept folder is used: no second backup, no second fetch');
  assert.equal(c.did.filter((/** @type {string} */ d) => d === `read ${NEW_DIR}`).length >= 1, true, 'and it is read from disk again before it is used');
  assert.equal(c.steps().filter((/** @type {string} */ s) => s === 'waiting_for_quiet').length, 1);
});

test('finding 2: a job that starts during the fetch holds the switch back too, and a person\'s own run waits for the job too, but for no quiet moment', async () => {
  const c = computer();
  c.status();
  c.ms += 60 * 60_000;
  c.fetch = async (/** @type {string} */ version) => ((c.job = true), (c.disk[NEW_DIR] = { version, bookGeneration: GEN }), { dir: NEW_DIR });
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did.includes('hand over'), c.state.run.phase], [false, 'waiting']);
  // «Jetzt» on the run that waits: a bank fetch writes on its own, so the switch waits for it whoever asked. It reads
  // `running` from the click on, and it needs no quiet moment any more.
  assert.equal(c.start().state, 'running');
  await c.installer.idle();
  assert.deepEqual([c.did.includes('hand over'), c.status().state], [false, 'running']);
  c.job = false;
  c.lastRequest = new Date(c.ms).toISOString();
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did.at(-1), c.state.run.trigger, c.steps().includes('started_by_person')], ['hand over', 'person', true]);

  // The same for a run a person started.
  const d = computer();
  d.job = true;
  d.lastRequest = T0;
  d.start();
  await d.installer.idle();
  assert.deepEqual([d.did.includes('hand over'), d.steps().at(-1), d.status().state], [false, 'waiting_for_job', 'running']);
  d.job = false;
  d.installer.tick();
  await d.installer.idle();
  assert.equal(d.did.at(-1), 'hand over');

  // «Abbrechen» of a run that waits: over, the old TILL runs on, and it does not plan itself again.
  const e = computer();
  e.status();
  e.ms += 60 * 60_000;
  e.fetch = async (/** @type {string} */ version) => ((e.job = true), (e.disk[NEW_DIR] = { version, bookGeneration: GEN }), { dir: NEW_DIR });
  e.installer.tick();
  await e.installer.idle();
  assert.deepEqual(e.cancel(), { state: 'none', plannedAt: null });
  e.job = false;
  e.installer.tick();
  await e.installer.idle();
  assert.deepEqual([e.state.run.phase, e.did.includes('hand over'), e.status().state], ['cancelled', false, 'none']);
});

test('finding 3: off in one company holds for the computer: another company that says quiet plans nothing and no tick installs', async () => {
  // The host cannot read the companies here, so what each company's screen said is the computer's decision.
  const c = computer();
  c.choices = null;
  const ask = (/** @type {string} */ ws, /** @type {string} */ mode, minutes = 10) => c.installer.port.status({ version: FIX, mode, quietMinutes: minutes, now: new Date(c.ms).toISOString(), workspaceId: ws });
  assert.equal(ask('ws1', 'quiet').state, 'planned');
  assert.deepEqual(ask('ws2', 'off'), { state: 'none', plannedAt: null });
  // The last asker does not win: company 1 asks again, with quiet.
  assert.deepEqual(ask('ws1', 'quiet'), { state: 'none', plannedAt: null }, 'one company on off stops what installs by itself');
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did, c.state.run, c.state.nextStart], [[], null, null]);
  // Company 2 turns it on again: the plan is back, with the longest quiet minutes of the two.
  c.lastRequest = new Date(c.ms).toISOString();
  ask('ws2', 'quiet', 30);
  assert.deepEqual(ask('ws1', 'quiet'), { state: 'planned', plannedAt: new Date(c.ms + 30 * 60_000).toISOString() });
  c.ms += 20 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did, [], 'ten minutes are over, the thirty of the stricter company are not');
  // A person's «Jetzt installieren» still runs, whatever the companies chose.
  ask('ws2', 'off');
  assert.equal(c.start().state, 'running');
  await c.installer.idle();
  assert.equal(c.did.at(-1), 'hand over');
});

test('finding 3: next_start in one company beats quiet in another: never by a tick, only at the next start', async () => {
  const c = computer();
  c.choices = null;
  const ask = (/** @type {string} */ ws, /** @type {string} */ mode) => c.installer.port.status({ version: FIX, mode, quietMinutes: 10, now: new Date(c.ms).toISOString(), workspaceId: ws });
  ask('ws2', 'next_start');
  assert.deepEqual(ask('ws1', 'quiet'), { state: 'planned', plannedAt: null }, 'planned for the next start, so no time');
  c.ms += 60 * 60_000;
  c.installer.tick();
  assert.equal(c.state.nextStart, null, 'settings that cannot be read are no yes, not even for the note');
  c.choices = { mode: 'next_start', quietMinutes: 10, answerSeconds: 90 };
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did, c.state.nextStart], [[], { version: FIX, workspaceId: 'ws1' }]);

  // The same when the host reads the companies: its decision counts, not what the asking company's screen said.
  const d = computer();
  d.choices = { mode: 'off', quietMinutes: 10, answerSeconds: 90 };
  assert.deepEqual(d.status('quiet'), { state: 'none', plannedAt: null });
  d.ms += 60 * 60_000;
  d.installer.tick();
  await d.installer.idle();
  assert.deepEqual(d.did, []);

  assert.deepEqual(strictestChoices([]), null);
  assert.deepEqual(strictestChoices([{ mode: 'quiet', quietMinutes: 10, answerSeconds: 90 }, { mode: 'next_start', quietMinutes: 5, answerSeconds: 120 }]), { mode: 'next_start', quietMinutes: 10, answerSeconds: 120 });
  assert.deepEqual(strictestChoices([{ mode: 'next_start', quietMinutes: 10, answerSeconds: 90 }, { mode: 'off', quietMinutes: 5, answerSeconds: 30 }, { mode: 'quiet', quietMinutes: 45, answerSeconds: 60 }]), { mode: 'off', quietMinutes: 45, answerSeconds: 90 });
});

test('finding 3: a run that began by itself is called off when a company says off before the switch', async () => {
  const c = computer();
  c.status();
  c.ms += 60 * 60_000;
  c.fetch = async (/** @type {string} */ version) => ((c.choices = { ...c.choices, mode: 'off' }), (c.disk[NEW_DIR] = { version, bookGeneration: GEN }), { dir: NEW_DIR });
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.did.includes('hand over'), c.state.run.phase, c.steps().at(-1)], [false, 'cancelled', 'called_off']);
  assert.equal(c.status('quiet').state, 'none', 'not a failure and not planned: the setting reads off');
});

test('finding 4: the repair is asked about a second time right before the switch: a warning taken back during the fetch installs nothing', async () => {
  const c = computer();
  c.fetch = async (/** @type {string} */ version) => {
    // The publisher took the warning back while npm fetched.
    c.facts = { ...c.facts, cache: cacheOf({}) };
    c.disk[NEW_DIR] = { version, bookGeneration: GEN };
    return { dir: NEW_DIR };
  };
  c.start();
  await c.installer.idle();
  assert.deepEqual([c.state.run.phase, c.state.run.reason, c.did.includes('hand over'), c.did.includes('hand over')], ['failed', 'no_longer: no_warning', false, false]);
});

test('finding 6: next_start waits for a job that runs right after the start (the scheduler\'s bank catch-up), and asks the computer, not one company', async () => {
  const c = computer();
  c.choices = { ...c.choices, mode: 'next_start' };
  c.status('next_start');
  c.installer.tick();
  assert.deepEqual(c.state.nextStart, { version: FIX, workspaceId: 'ws1' });
  const next = c.restartedAs(OLD);
  // The start's own bank fetch is running by the time the folder is fetched.
  c.fetch = async (/** @type {string} */ version) => ((c.job = true), (c.disk[NEW_DIR] = { version, bookGeneration: GEN }), { dir: NEW_DIR });
  next.atStart();
  await next.idle();
  assert.deepEqual([c.did.includes('hand over'), c.state.run.phase, c.state.run.trigger], [false, 'waiting', 'next_start']);
  assert.deepEqual(next.port.status({ version: FIX, mode: 'next_start', quietMinutes: 10, now: T0 }), { state: 'planned', plannedAt: null });
  c.job = false;
  // Somebody works: for next_start that does not matter (TILL was just started for it), only the job did.
  c.lastRequest = new Date(c.ms).toISOString();
  next.tick();
  await next.idle();
  assert.equal(c.did.at(-1), 'hand over');
});

test('finding 6: done is said only while the repair is what runs; the old version started again by hand is planned again', async () => {
  const c = computer({ kind: 'global' });
  c.start();
  await c.installer.idle();
  const fresh = c.switched();
  fresh.commandMoved(false);
  assert.equal(c.steps().at(-1), 'command_not_moved');
  assert.equal(fresh.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: T0 }).state, 'done');
  // The person starts TILL by the `till` command, which still is the old version.
  const old = c.restartedAs(OLD);
  old.atStart();
  assert.equal(old.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: new Date(c.ms).toISOString(), workspaceId: 'ws1' }).state, 'planned', 'the truth: the repair does not run');
  c.did.length = 0;
  c.ms += 60 * 60_000;
  old.tick();
  await old.idle();
  assert.equal(c.did.at(-1), 'hand over', 'and it installs again');
});

test('finding 6: TILL closed during the fetch (Ctrl-C) is no failure: the version is not given up', async () => {
  const c = computer();
  /** @type {(e: Error) => void} */
  let reject = () => undefined;
  c.fetch = (_version, signal) => new Promise((_resolve, no) => {
    reject = no;
    signal.addEventListener('abort', () => no(new Error('The operation was aborted')));
  });
  c.status();
  c.start();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.state.run.phase, 'fetching');
  c.installer.interrupt();
  assert.deepEqual([c.state.run.phase, c.state.run.reason, c.steps().at(-1)], ['interrupted', null, 'interrupted_before_switch'], 'written at once: the process may be gone a moment later');
  await c.installer.idle();
  assert.deepEqual([c.state.run.phase, c.did.includes('hand over')], ['interrupted', false]);
  // The next start: the same repair is planned again and installs.
  const next = c.restartedAs(OLD);
  c.fetch = async (/** @type {string} */ version) => ((c.disk[NEW_DIR] = { version, bookGeneration: GEN }), { dir: NEW_DIR });
  next.atStart();
  assert.equal(next.port.status({ version: FIX, mode: 'quiet', quietMinutes: 10, now: new Date(c.ms).toISOString(), workspaceId: 'ws1' }).state, 'planned');
  assert.equal(next.port.start({ version: FIX, actor: 'person:mia', now: T0 }).state, 'running');
  await next.idle();
  assert.equal(c.did.at(-1), 'hand over');

  // Ctrl-C in the terminal reaches npm before it reaches TILL: npm ending by that signal is no failed fetch either.
  const d = computer();
  d.fetch = async () => {
    throw Object.assign(new Error('npm was stopped (SIGINT)'), { code: 'interrupted' });
  };
  d.start();
  await d.installer.idle();
  assert.deepEqual([d.state.run.phase, d.status().state], ['interrupted', 'planned']);
  // A fetch that really failed still fails the version.
  const e = computer();
  e.fetch = async () => {
    throw new Error('npm ended with 1');
  };
  e.start();
  await e.installer.idle();
  assert.deepEqual([e.state.run.phase, e.status().state], ['failed', 'unavailable']);
  void reject;
});

test('finding 6: a plan ends when the computer says off (the setting, or the update check or the warnings turned off), and does not come back by itself', async () => {
  const c = computer();
  assert.equal(c.status().state, 'planned');
  // The host reads `off`: that is what it answers when a company turned the check or the warnings off.
  c.choices = { ...c.choices, mode: 'off' };
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did, []);
  // Turned on again, but no screen asked since: the old plan is gone, so nothing installs behind the person's back.
  c.choices = { ...c.choices, mode: 'quiet' };
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual(c.did, [], 'the plan ended');
  assert.equal(c.status().state, 'planned', 'a screen that asks plans it anew');
});

test('round 2: a half-done fetch of a TILL that is gone is over, even when the next TILL has the same pid; what it left is swept', async () => {
  const c = computer();
  c.fetch = () => new Promise(() => {});
  c.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(c.state.run.phase === 'backup' || c.state.run.phase === 'fetching' || c.state.run.phase === 'fetch', true, c.state.run.phase);
  c.restartedAs(OLD).atStart();
  assert.deepEqual([c.state.run.phase, c.swept], ['interrupted', 1]);
});

test('npm is asked again at the switch, and its silence waits: an unasked run keeps what it fetched and asks again after a quarter of an hour', async () => {
  const c = computer();
  c.status();
  c.ms += 60 * 60_000;
  const fetched = c.fetch;
  c.fetch = async (/** @type {string} */ v, /** @type {AbortSignal} */ s) => ((c.npmSays = { ok: false, reason: 'no_answer' }), fetched(v, s));
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.state.run.phase, c.steps().at(-1), c.asked.length, c.handed], ['waiting', 'waiting_for_npm', 2, null]);
  c.ms += 14 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.equal(c.asked.length, 2, 'not every half minute');
  c.ms += 60_000;
  c.npmSays = { ok: true, integrity: 'sha512-aa' };
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.asked.length, c.did.at(-1), c.did.filter((d) => d.startsWith('fetch')).length], [3, 'hand over', 1]);
});

test('npm silent before the start: a planned run begins again later, never as a failure, and next_start is kept for the start after', async () => {
  const c = computer();
  c.npmSays = { ok: false, reason: 'no_answer' };
  c.status();
  c.ms += 60 * 60_000;
  c.installer.tick();
  await c.installer.idle();
  assert.deepEqual([c.state.run.phase, c.did, c.status().state], ['interrupted', [], 'planned']);
  c.installer.tick();
  await c.installer.idle();
  assert.equal(c.asked.length, 1);
  c.ms += 15 * 60_000;
  c.npmSays = { ok: true, integrity: 'sha512-aa' };
  c.installer.tick();
  await c.installer.idle();
  assert.equal(c.did.at(-1), 'hand over');

  const d = computer();
  d.choices = { ...d.choices, mode: 'next_start' };
  d.state.nextStart = { version: FIX, workspaceId: 'ws1' };
  d.npmSays = { ok: false, reason: 'no_answer' };
  d.restartedAs(OLD).atStart();
  await d.installer.idle();
  assert.deepEqual([d.did, d.state.nextStart], [[], { version: FIX, workspaceId: 'ws1' }]);
  d.npmSays = { ok: true, integrity: 'sha512-aa' };
  d.restartedAs(OLD).atStart();
  await d.installer.idle();
  assert.equal(d.did.at(-1), 'hand over');
});

test('the questions after npm answered: somebody who begins to work, or turns it off, while npm is asked is heard', async () => {
  for (const [what, act, phase] of /** @type {[string, (c: any) => void, string][]} */ ([
    ['a request', (c) => void (c.lastRequest = new Date(c.ms).toISOString()), 'waiting'],
    ['off', (c) => void (c.choices = { ...c.choices, mode: 'off' }), 'cancelled'],
    ['a job', (c) => void (c.job = true), 'waiting'],
    ['settings that cannot be read', (c) => void (c.choices = null), 'waiting'],
  ])) {
    const c = computer();
    c.status();
    c.ms += 60 * 60_000;
    c.ports.askNpm = async () => {
      c.asked.push('x');
      if (c.asked.length === 2) act(c);
      return c.npmSays;
    };
    c.installer.tick();
    await c.installer.idle();
    assert.deepEqual([c.state.run.phase, c.handed], [phase, null], what);
  }
});

test('a computer that stays offline asks ever more rarely, so its audit log is not filled: a day of ticks makes few attempts', async () => {
  const c = computer();
  c.npmSays = { ok: false, reason: 'no_answer' };
  c.status();
  c.ms += 60 * 60_000;
  for (let tick = 0; tick < 24 * 12; tick += 1) {
    c.installer.tick();
    await c.installer.idle();
    c.ms += 5 * 60_000;
  }
  // After 0, 15, 45, 105, 225, 465 and 825 minutes, then every six hours.
  assert.equal(c.asked.length, 8);
  assert.equal(c.audits.length, 16);
});

test('«Abbrechen» and a stop while npm answers yes at the last question: nothing is handed over', async () => {
  for (const [what, act, phase] of /** @type {[string, (c: any) => void, string][]} */ ([
    ['cancel', (c) => void c.cancel(), 'cancelled'],
    ['stop', (c) => c.installer.interrupt(), 'interrupted'],
  ])) {
    const c = computer();
    c.ports.askNpm = async () => {
      c.asked.push('x');
      if (c.asked.length === 2) act(c);
      return c.npmSays;
    };
    c.start();
    await c.installer.idle();
    assert.deepEqual([c.asked.length, c.state.run.phase, c.handed], [2, phase, null], what);
  }
});

test('a run that waits for a quiet moment asks npm only when the moment is there', async () => {
  const c = computer();
  c.status();
  c.ms += 60 * 60_000;
  const fetched = c.fetch;
  c.fetch = async (/** @type {string} */ v, /** @type {AbortSignal} */ s) => ((c.lastRequest = new Date(c.ms).toISOString()), fetched(v, s));
  for (let n = 0; n < 10; n += 1) {
    c.installer.tick();
    await c.installer.idle();
    c.ms += 30_000;
  }
  assert.deepEqual([c.state.run.phase, c.asked.length], ['waiting', 1]);
});
