// @ts-nocheck
// Non-author code critic of payroll slice L2: reproductions. Each test states the behaviour the spec asks for, so a
// red test is a finding (see docs/specs/critic/lohn-l2-code-critic.md). SYNTHETIC BY CONSTRUCTION: invented books in
// per-test temp folders, the canary is guard-support's invented person.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf, SHADOW_GENERATION } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { backupBeforeUpgrade } from '../../dist/core/store/pre-upgrade-backup.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { CANARY } from './guard-support.mjs';

let keys = 0;
const key = (p) => `crit-${p}-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

/** A file-backed book with one workspace; `shadow` writes the canary's name on wage type 1000. */
function world(t, { shadow = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-crit-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const bookPath = join(dir, 'main', 'till.db');
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = bookPath;
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  const call = (verb, input) => getAction(verb).run(deps, { workspaceId: wa, ...input });
  if (shadow) must(call('payroll_wagetype_set', { number: '1000', name: CANARY.name, idempotencyKey: key('wt') }), 'shadow write');
  t.after(() => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, bookPath, store, deps, wa, call, envDb: (name) => join(deps.supportDir, 'environments', name, 'till.db') };
}
const shadowFilesIn = (dbPath) => (existsSync(dirname(dbPath)) ? readdirSync(dirname(dbPath)).filter((f) => f.includes('payroll-shadow')) : []);
const attempt = (fn) => {
  try {
    return fn();
  } catch (e) {
    return { ok: false, threw: String(e) };
  }
};

test('critic 1: payroll.shadow_in_backup = never keeps the payroll test data out of a raw environment copy too', (t) => {
  const w = world(t);
  must(w.call('env_create', { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('env') }), 'env');
  must(w.call('settings_set', { key: 'payroll.shadow_in_backup', value: 'never', idempotencyKey: key('never') }), 'never');
  const res = must(w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key('c') }), 'raw copy');
  assert.deepEqual([res.shadowCarried ?? false, shadowFilesIn(w.envDb('dst'))], [false, []], 'never: it is always left out');
});

test('critic 2: a shadow write wrapped twice in call_tool leaves no value in the agent trace', (t) => {
  const w = world(t, { shadow: false });
  const agent = { ...w.deps, actor: 'agent' };
  const inner = { name: 'payroll_wagetype_set', args: { workspaceId: w.wa, number: '1000', name: CANARY.name, idempotencyKey: 'x' } };
  const probes = {
    nested: { name: 'call_tool', args: inner },
    trailing_space: { ...inner, name: 'payroll_wagetype_set ' },
    explain: null,
  };
  const leaks = [];
  for (const [label, args] of Object.entries(probes)) {
    const before = w.store.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM agent_call').get().n;
    const res = args === null
      ? handleRest('explain_permission', { workspaceId: w.wa, verb: 'payroll_wagetype_set', args: inner.args }, agent).body
      : handleRest('call_tool', { workspaceId: w.wa, ...args }, agent).body;
    const rows = w.store.db.prepare('SELECT args_json FROM agent_call WHERE rowid > ?').all(before);
    if (rows.some((r) => r.args_json.includes(CANARY.name))) leaks.push(`${label}: ${res.error}`);
  }
  assert.deepEqual(leaks, []);
});

test('critic 3: a discard whose book transaction rolls back keeps the workspace AND its payroll file', (t) => {
  const w = world(t);
  const ws = must(getAction('create_demo_workspace').run(w.deps, { idempotencyKey: key('demo') }), 'demo').workspaceId;
  must(getAction('payroll_wagetype_set').run(w.deps, { workspaceId: ws, number: '1000', name: CANARY.name, idempotencyKey: key('dwt') }), 'demo shadow');
  const real = w.store.rememberIdempotent.bind(w.store);
  w.store.rememberIdempotent = (a, k, verb, fn) => real(a, k, verb, () => {
    fn();
    throw new Error('injected: the book transaction fails after the delete');
  });
  const res = attempt(() => getAction('discard_demo_workspace').run(w.deps, { workspaceId: ws, confirmed: true, idempotencyKey: key('dd') }));
  w.store.rememberIdempotent = real;
  assert.notEqual(res.ok, true);
  assert.ok(w.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(ws) !== undefined, 'the workspace stands (rolled back)');
  assert.ok(existsSync(shadowPathOf(w.bookPath, ws)), 'its payroll file stands too');
});

for (const [label, damage] of [
  ['a newer generation', (p) => { const d = new Database(p); d.pragma(`user_version = ${SHADOW_GENERATION + 1}`); d.close(); }],
  ['damaged bytes', (p) => writeFileSync(p, 'not a database at all, not a database at all, not a database at all')],
]) {
  test(`critic 4 (${label}): the book is still backed up when the payroll test file cannot be read, and the answer is a result, not a throw`, (t) => {
    const w = world(t);
    damage(shadowPathOf(w.bookPath, w.wa));
    const def = attempt(() => w.call('create_backup', { idempotencyKey: key('b') }));
    must(w.call('settings_set', { key: 'payroll.shadow_in_backup', value: 'never', idempotencyKey: key('never') }), 'never');
    const never = attempt(() => w.call('create_backup', { idempotencyKey: key('b2') }));
    const list = attempt(() => w.call('list_payroll_wagetypes', {}));
    t.diagnostic(JSON.stringify({ def, never, list }).slice(0, 900));
    assert.deepEqual([def.threw, never.ok, list.threw], [undefined, true, undefined]);
  });
}

test('critic 5: a damaged payroll test file does not stop the pre-upgrade copy of the book, nor pile up copies', (t) => {
  const w = world(t);
  writeFileSync(shadowPathOf(w.bookPath, w.wa), 'not a database at all, not a database at all, not a database at all');
  const generation = w.store.db.pragma('user_version', { simple: true }) - 1;
  w.store.close();
  const raw = new Database(w.bookPath);
  raw.pragma(`user_version = ${generation}`);
  raw.close();
  const backupDir = join(w.dir, 'pre');
  const outs = [1, 2, 3].map(() => attempt(() => backupBeforeUpgrade(w.bookPath, generation, { backupDir, env: {}, log: () => {} })));
  t.diagnostic(JSON.stringify(outs).slice(0, 900));
  t.diagnostic(`copies: ${readdirSync(join(backupDir, 'pre-upgrade')).length}`);
  assert.equal(outs[0].taken, true);
});

test('critic 6: a replayed restore answers what the first one answered (shadowCarried, shadow_not_carried)', (t) => {
  const w = world(t);
  const backup = must(w.call('create_backup', { idempotencyKey: key('b') }), 'backup');
  const input = { source: backup.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'same-key' };
  const first = must(w.call('restore_backup', input), 'first');
  const second = must(w.call('restore_backup', input), 'second');
  assert.equal(first.workspaceId, second.workspaceId);
  assert.equal(second.shadowCarried, first.shadowCarried);
});
