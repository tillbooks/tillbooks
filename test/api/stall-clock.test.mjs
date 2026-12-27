// The stall clock (D361, src/api/stall-clock.ts): a command that computes without end is named in the log and, where
// something starts TILL again, the process is ended. Each case runs in a process of its own, with the clock's tick
// shortened from a second to 50 ms, so "4 busy seconds" are 200 ms here. On a full machine the clock counts
// fewer ticks as busy, by design, so a case that must be named computes until it was (`untilTold`), and a little longer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLOCK = pathToFileURL(join(ROOT, 'dist', 'api', 'stall-clock.js')).href;

/** Computes until the clock has written its line (the error output is a file here), at most 40 s, and 400 ms more. */
const UNTIL_TOLD = `
    const { fstatSync } = await import('node:fs');
    const untilTold = () => {
      let x = 0;
      const last = Date.now() + 40000;
      const spin = (go) => { while (go()) for (let i = 0; i < 1e5; i += 1) x += Math.sqrt(x + 1); };
      spin(() => fstatSync(2).size === 0 && Date.now() < last);
      const more = Date.now() + 400;
      spin(() => Date.now() < more);
      return x;
    };`;

/** A fresh process whose error output is a file, so the process itself can see that it was named. */
function spawnTold(code, env) {
  const file = join(mkdtempSync(join(tmpdir(), 'till-stall-')), 'stderr');
  const fd = openSync(file, 'w');
  try {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', stdio: ['ignore', 'pipe', fd], env: { ...process.env, TILL_SUPERVISED: '', TILL_STALL_BUSY_SHARE: '0.1', ...env }, timeout: 120000 });
    return { ...out, stderr: readFileSync(file, 'utf8') };
  } finally {
    closeSync(fd);
    rmSync(dirname(file), { recursive: true, force: true });
  }
}

/** Run `body` (the text of an async function body that has `underStallClock`, `busy` and `wait`) in a fresh process. */
function inProcess(body, env = {}) {
  const code = `
    const { underStallClock, startStallClock, LONG_BY_NATURE } = await import(${JSON.stringify(CLOCK)});
    // As a host does at start.
    startStallClock();
    const busy = (ms) => { const end = Date.now() + ms; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return x; };
    ${UNTIL_TOLD}
    const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const rule = (seconds, action = 'end_if_restarted') => () => ({ seconds, action });
    ${body}
    console.log('END');
  `;
  const out = spawnTold(code, { TILL_STALL_TICK_MS: '50', ...env });
  const lines = out.stderr.split('\n').filter((l) => l.includes('stalled_command')).map((l) => JSON.parse(l));
  return { status: out.status, signal: out.signal, stdout: out.stdout, lines };
}

test('a command that computes past the limit is named on the error output, once, and nothing else happens', () => {
  const out = inProcess(`underStallClock('list_contacts', rule(4), () => untilTold());`);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /END/, 'the process went on');
  assert.equal(out.lines.length, 1);
  assert.equal(out.lines[0].command, 'list_contacts');
  assert.equal(out.lines[0].action, 'logged only');
  assert.equal(out.lines[0].level, 'error');
});

test('where something starts TILL again, the process is ended', () => {
  for (const supervisor of ['app', 'container']) {
    const out = inProcess(`underStallClock('search_global', rule(4), () => busy(20000));`, { TILL_SUPERVISED: supervisor });
    assert.equal(out.signal, 'SIGKILL', supervisor);
    assert.doesNotMatch(out.stdout, /END/);
    assert.equal(out.lines.length, 1);
    assert.deepEqual([out.lines[0].command, out.lines[0].action], ['search_global', 'process ended']);
  }
});

test('with the action "log" the process is never ended, supervised or not', () => {
  const out = inProcess(`underStallClock('search_global', rule(4, 'log'), () => untilTold());`, { TILL_SUPERVISED: 'app' });
  assert.equal(out.status, 0);
  assert.equal(out.lines[0].action, 'logged only');
});

test('the first command of a process is watched too, without a host that started the watcher', () => {
  const code = `const { underStallClock } = await import(${JSON.stringify(CLOCK)});
    ${UNTIL_TOLD}
    underStallClock('first_command', () => ({ seconds: 4, action: 'log' }), () => untilTold());`;
  // Started with a flag that reads loose code as a module: the watcher must not take the host's flags.
  const out = spawnTold(code, { TILL_STALL_TICK_MS: '50' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /"command":"first_command"/);
});

test('waiting is not stalling: a command parked for the bank is never counted', () => {
  const out = inProcess(`underStallClock('bank_sync', rule(4), () => wait(1500));`, { TILL_SUPERVISED: 'app' });
  assert.equal(out.status, 0);
  assert.deepEqual(out.lines, []);
});

test('not watched: 0 seconds, a command that is long by nature, and time between commands', () => {
  const out = inProcess(
    `underStallClock('list_contacts', rule(0), () => busy(700));
     for (const name of LONG_BY_NATURE.slice(0, 2)) underStallClock(name, rule(4), () => busy(500));
     busy(700);
     for (let i = 0; i < 40; i += 1) underStallClock('list_contacts', rule(4), () => busy(60));`,
    { TILL_SUPERVISED: 'app' },
  );
  assert.equal(out.status, 0, 'forty quick commands in a row are forty commands, not one long one');
  assert.deepEqual(out.lines, []);
});

test('a command inside a command runs under the outer one, and a rule that throws falls back to the default', () => {
  const out = inProcess(
    `let asked = 0;
     underStallClock('outer_verb', rule(6), () => { for (let i = 0; i < 5; i += 1) underStallClock('inner_verb', () => { asked += 1; return { seconds: 1, action: 'log' }; }, () => busy(60)); untilTold(); });
     if (asked !== 0) throw new Error('the inner rule was read');
     const r = underStallClock('list_contacts', () => { throw new Error('no settings'); }, () => 7);
     if (r !== 7) throw new Error('lost the answer');
     let thrown = false;
     try { underStallClock('list_contacts', rule(4), () => { throw new Error('refused'); }); } catch { thrown = true; }
     if (!thrown) throw new Error('swallowed an error');
     busy(600);`,
  );
  assert.equal(out.status, 0, out.stdout);
  assert.deepEqual(out.lines.map((l) => l.command), ['outer_verb'], 'named once, by the outer command; nothing after a command that threw');
});

test('every call through the door runs under the clock with the workspace settings, and leaves nothing running', async () => {
  const { fixture } = await import('./conformance-contract.mjs');
  const { handleRest } = await import('../../dist/api/rest.js');
  const { SETTINGS } = await import('../../dist/core/settings/registry.js');
  const seconds = SETTINGS.find((s) => s.key === 'server.stall_seconds');
  const action = SETTINGS.find((s) => s.key === 'server.stall_action');
  assert.deepEqual([seconds.default, seconds.schema.min, action.default, action.schema.values], [120, 0, 'end_if_restarted', ['end_if_restarted', 'log']]);
  const fx = fixture();
  const person = { ...fx.deps, actor: 'studio' };
  for (const value of [0, 5]) {
    assert.equal(handleRest('settings_set', { workspaceId: fx.workspaceId, key: 'server.stall_seconds', value, reason: 'Test', idempotencyKey: `stall-${value}` }, person).body.ok, true);
    assert.equal(handleRest('list_contacts', { workspaceId: fx.workspaceId }, person).body.ok, true);
  }
  assert.equal(handleRest('list_contacts', { workspaceId: 'ws_unknown' }, person).body.ok, false, 'an unknown workspace is refused as before, under the default clock');
  fx.deps.store.close();
});

/** A real verb made slow, sent through one of the two doors in a process of its own. `ms` is how long it computes. */
function throughDoor(door, { seconds, ms, tick = '20' }) {
  const code = `
    const { fixture } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'test', 'api', 'conformance-contract.mjs')).href)});
    const { handleRest, getAction } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'dist', 'api', 'rest.js')).href)});
    const gate = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'dist', 'api', 'agent-gate.js')).href)});
    const { stopStallClock } = await import(${JSON.stringify(CLOCK)});
    const fx = fixture();
    const person = { ...fx.deps, actor: 'studio' };
    const set = handleRest('settings_set', { workspaceId: fx.workspaceId, key: 'server.stall_seconds', value: ${seconds}, reason: 'Test', idempotencyKey: 'stall' }, person);
    if (!set.body.ok) throw new Error(JSON.stringify(set.body));
    const real = getAction('list_contacts');
    ${UNTIL_TOLD}
    const slow = { ...real, run: (deps, input) => { if (${ms === 'until told'}) untilTold(); const end = Date.now() + ${ms === 'until told' ? 0 : ms}; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return real.run(deps, input); } };
    const answer = ${door === 'await' ? 'await gate.runGovernedAsync' : 'gate.runGoverned'}(person, slow, { workspaceId: fx.workspaceId });
    console.log(answer.ok ? 'END' : JSON.stringify(answer));
    stopStallClock();
    fx.deps.store.close();
  `;
  const out = spawnTold(code, { TILL_STALL_TICK_MS: tick });
  const lines = out.stderr.split('\n').filter((l) => l.includes('stalled_command')).map((l) => JSON.parse(l));
  return { status: out.status, stdout: out.stdout, stderr: out.stderr, lines };
}

test('both doors are under the clock: the one that waits (the servers use it) and the one that cannot', () => {
  for (const door of ['await', 'plain']) {
    // The tick is 20 ms, so the 40 "seconds" of the setting are 0.8 s, and the verb computes until it is named.
    const out = throughDoor(door, { seconds: 40, ms: 'until told' });
    assert.equal(out.status, 0, `${door}: ${out.stderr}`);
    assert.match(out.stdout, /END/, door);
    assert.deepEqual(out.lines.map((l) => [l.command, l.action]), [['list_contacts', 'logged only']], `${door}: named once`);
  }
});

test('one company cannot set the clock to a second: 1 to 29 count as 30, and 0 still turns the watch off', () => {
  // 1 "second" would be one tick of 20 ms. The verb computes for 0.3 s, which is 15 ticks: under the floor of 30.
  const short = throughDoor('await', { seconds: 1, ms: 300 });
  assert.equal(short.status, 0, short.stderr);
  assert.deepEqual(short.lines, [], 'a command of 15 ticks is not stalled under a setting of 1');
  const long = throughDoor('await', { seconds: 1, ms: 'until told' });
  assert.deepEqual(long.lines.map((l) => [l.command, l.busySeconds >= 30]), [['list_contacts', true]], 'it is named once the floor is passed');
  const off = throughDoor('await', { seconds: 0, ms: 1500 });
  assert.deepEqual(off.lines, [], '0 is off');
});
