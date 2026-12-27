// @ts-nocheck
// Lohn L2 (Q00 "Backups and copies", r7 critic M3, check (f) landscape legs): an environment copy carries the shadow
// payroll file only at the level `raw` and only for a copier with `hr.payroll` and `hr.sensitive`, snapshotted from the
// REAL source book and staged beside the REAL target book; after every copy, reset and delete the orphan census holds
// (every shadow file in the data root names a workspace of the book beside it, no staging file remains).
//
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders; the canary is guard-support's invented person.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { shadowTableNames } from '../../dist/core/payroll/inhouse/schema.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { CANARY } from './guard-support.mjs';

let keys = 0;
const key = (p) => `land-${p}-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-land-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const mainDb = join(dir, 'main', 'till.db');
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  const call = (verb, input) => getAction(verb).run(deps, { workspaceId: wa, ...input });
  must(call('settings_set', { key: 'environments.masked_copies', value: 'on', idempotencyKey: key('mc') }), 'masked copies on');
  must(call('payroll_wagetype_set', { number: '1000', name: CANARY.name, idempotencyKey: key('wt') }), 'shadow write');
  t.after(() => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  const envDb = (name) => join(deps.supportDir, 'environments', name, 'till.db');
  return { dir, mainDb, deps, wa, call, envDb };
}

/** The orphan census: every shadow file beside `dbPath` names a workspace of that book; no staging or building one. */
function orphanCensus(dbPath) {
  const folder = dirname(dbPath);
  if (!existsSync(folder)) return;
  const names = readdirSync(folder).filter((f) => f.includes('payroll-shadow'));
  assert.ok(!names.some((f) => f.includes('.staging') || f.includes('.building.')), `no staging or building shadow file: ${names}`);
  const ids = existsSync(dbPath) ? workspaceIds(dbPath) : [];
  for (const f of names) {
    assert.ok(f.startsWith(`${basename(dbPath)}.payroll-shadow.`), `${f} sits beside its book`);
    const ws = f.slice(`${basename(dbPath)}.payroll-shadow.`.length).split('.')[0];
    assert.ok(ids.includes(ws), `${f} names a workspace of the book beside it`);
  }
}

function workspaceIds(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT id FROM workspace').all().map((r) => r.id);
  } finally {
    db.close();
  }
}

const shadowFilesIn = (dbPath) => (existsSync(dirname(dbPath)) ? readdirSync(dirname(dbPath)).filter((f) => f.includes('payroll-shadow')) : []);

function canaryIn(path) {
  return readFileSync(path).includes(Buffer.from(CANARY.name));
}

function makeTarget(w, name) {
  must(w.call('env_create', { name, policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key(`env-${name}`) }), `env ${name}`);
}

// --- The positive raw-copy leg (mutants 17, 18) and the mandate refresh (mutant 19) -------------------------------------

test('L2 check (f) raw copy: env_copy of W-A at raw by a seat with both rights carries the shadow, re-minted, into the target file of the new workspace; a refresh leaves only the new copy', (t) => {
  const w = world(t);
  makeTarget(w, 'dst');
  const copy = (k) => must(w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key(k) }), 'raw copy');
  const dst = w.envDb('dst');
  const idsBefore = workspaceIds(dst);
  const first = copy('c1');
  assert.equal(first.shadowCarried, true, JSON.stringify(first).slice(0, 400));
  const ws1 = workspaceIds(dst).filter((id) => !idsBefore.includes(id))[0];
  assert.ok(ws1 !== undefined, 'the copy minted a workspace');
  const path1 = shadowPathOf(dst, ws1);
  assert.ok(existsSync(path1), 'the new workspace has its shadow file beside the target book');
  const db = new Database(path1, { readonly: true });
  try {
    for (const table of [...shadowTableNames(), 'payroll_shadow_audit']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id <> ?`).get(ws1).n, 0, `${table} carries the new id only`);
    }
    assert.equal(db.prepare("SELECT name FROM payroll_shadow_wagetypes WHERE number = '1000' ORDER BY rowid DESC LIMIT 1").get().name, CANARY.name);
  } finally {
    db.close();
  }
  orphanCensus(dst);
  orphanCensus(w.mainDb);

  // The mandate refresh: the first copy's workspace and its shadow file go, the new id has its file.
  const second = copy('c2');
  assert.equal(second.shadowCarried, true);
  const ws2 = workspaceIds(dst).filter((id) => !idsBefore.includes(id))[0];
  assert.ok(!workspaceIds(dst).includes(ws1), 'the first copy is gone');
  assert.notEqual(ws2, ws1);
  assert.ok(!existsSync(path1), "the prior copy's shadow file is gone");
  assert.ok(existsSync(shadowPathOf(dst, ws2)));
  orphanCensus(dst);
});

/**
 * Make the staging commit of `shadowStore.ts` fail for the target files `refuse(path)` names: the rename to the final
 * shadow name throws, every other rename runs. Restored after the test.
 */
function failShadowCommit(t, refuse) {
  const real = fs.renameSync;
  const refused = [];
  fs.renameSync = (from, to) => {
    if (/\.payroll-shadow\.[^/]+\.sqlite$/.test(String(to)) && String(from).endsWith('.staging') && refuse(String(to), refused.length)) {
      refused.push(String(to));
      throw Object.assign(new Error('injected: the rename of the staged shadow file fails'), { code: 'EIO' });
    }
    return real(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.renameSync = real;
    syncBuiltinESMExports();
  });
  return refused;
}

const wsOfShadow = (path) => /\.payroll-shadow\.([^.]+)\.sqlite$/.exec(path)[1];

// --- The failing-commit leg (mutant 21, r8 LOW e, R-L28) ---------------------------------------------------------------

test('L2 check (f) failing commit: a staging commit that fails after the swap answers success with shadowCarried false and shadow_not_carried naming the workspace; no staging file is left, and copying again carries it', (t) => {
  const w = world(t);
  makeTarget(w, 'dst');
  const dst = w.envDb('dst');
  let failing = true;
  const refused = failShadowCommit(t, () => failing);
  const copy = (k) => must(w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key(k) }), 'raw copy');
  const first = copy('fc1');
  assert.equal(refused.length, 1, 'the commit was tried once, after the swap');
  const ws1 = wsOfShadow(refused[0]);
  assert.ok(workspaceIds(dst).includes(ws1), 'the swapped book stands with the copied workspace');
  assert.equal(first.shadowCarried, false);
  assert.deepEqual(first.warnings, [{ code: 'shadow_not_carried', workspaceIds: [ws1] }]);
  assert.deepEqual(shadowFilesIn(dst), [], 'neither the file nor its staging copy is left');
  orphanCensus(dst);
  failing = false;
  const second = copy('fc2');
  assert.equal(second.shadowCarried, true);
  assert.ok(!('warnings' in second));
  assert.equal(shadowFilesIn(dst).length, 1);
  orphanCensus(dst);
});

test('L2 check (f) failing commit of one of two: an instance copy names only the workspace whose file did not land', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Zweite Lohn GmbH', 'ws-b').workspaceId;
  must(getAction('payroll_wagetype_set').run(w.deps, { workspaceId: wb, number: '1000', name: 'Lohn B', idempotencyKey: key('wtb') }), 'W-B shadow');
  makeTarget(w, 'dst');
  const dst = w.envDb('dst');
  const refused = failShadowCommit(t, (path, n) => n === 0 && shadowFilesIn(dst).some((f) => f.endsWith('.sqlite')));
  const res = must(w.call('env_copy', { source: 'main', target: 'dst', scope: 'instance', sanitize: 'raw', force: true, confirmed: true, idempotencyKey: key('two') }), 'instance copy');
  assert.equal(refused.length, 1);
  assert.equal(res.shadowCarried, false);
  assert.deepEqual(res.warnings, [{ code: 'shadow_not_carried', workspaceIds: [wsOfShadow(refused[0])] }]);
  const left = shadowFilesIn(dst);
  assert.equal(left.length, 1, `${left}`);
  assert.notEqual(left[0].includes(wsOfShadow(refused[0])), true, 'the other workspace keeps its file');
  orphanCensus(dst);
});

// --- The instance-copy leg ----------------------------------------------------------------------------------------------

test('L2 check (f) instance copy: a target with two workspaces and their shadow files keeps only the files of the new workspaces, each with its own rows', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Zweite Lohn GmbH', 'ws-b').workspaceId;
  must(getAction('payroll_wagetype_set').run(w.deps, { workspaceId: wb, number: '1000', name: 'Lohn B', idempotencyKey: key('wtb') }), 'W-B shadow');
  makeTarget(w, 'dst');
  const dst = w.envDb('dst');
  const copy = (k) => must(w.call('env_copy', { source: 'main', target: 'dst', scope: 'instance', sanitize: 'raw', force: true, confirmed: true, idempotencyKey: key(k) }), 'instance copy');
  copy('i1');
  const firstFiles = shadowFilesIn(dst);
  assert.equal(firstFiles.length, 2);
  orphanCensus(dst);
  const again = copy('i2');
  assert.equal(again.shadowCarried, true);
  const secondFiles = shadowFilesIn(dst);
  assert.equal(secondFiles.length, 2);
  assert.ok(secondFiles.every((f) => !firstFiles.includes(f)), 'every file of the replaced workspaces is gone');
  orphanCensus(dst);
  const names = secondFiles.map((f) => {
    const db = new Database(join(dirname(dst), f), { readonly: true });
    try {
      const rows = db.prepare('SELECT DISTINCT workspace_id AS ws FROM payroll_shadow_wagetypes').all();
      assert.deepEqual(rows.map((r) => r.ws), [f.split('.payroll-shadow.')[1].split('.')[0]], 'one tenant per file');
      return db.prepare("SELECT name FROM payroll_shadow_wagetypes WHERE number = '1000' ORDER BY rowid DESC LIMIT 1").get().name;
    } finally {
      db.close();
    }
  });
  assert.deepEqual(names.sort(), [CANARY.name, 'Lohn B'].sort());
});

// --- The failure leg ------------------------------------------------------------------------------------------------------

test('L2 check (f) failure: a copy refused at the swap, after the restore staged the shadow, leaves the target\'s files as before and no staging file', (t) => {
  const w = world(t);
  makeTarget(w, 'dst');
  const dst = w.envDb('dst');
  must(w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key('ok') }), 'first copy');
  // Another process holds the target open: the copy is built, its shadow file staged, and only the swap refuses.
  const holder = new Database(dst);
  holder.pragma('journal_mode = WAL'); // as every open store has it
  const reading = holder.prepare('SELECT id FROM workspace').iterate();
  reading.next(); // an open read transaction
  t.after(() => {
    reading.return?.();
    holder.close();
  });
  const files = () => Object.fromEntries(readdirSync(dirname(dst)).filter((f) => !/-(wal|shm)$/.test(f)).sort().map((f) => [f, readFileSync(join(dirname(dst), f)).toString('base64')]));
  const before = files();
  let staged = 0;
  const real = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('.sqlite.staging')) staged += 1;
    return real(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.renameSync = real;
    syncBuiltinESMExports();
  });
  const res = w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key('swap') });
  assert.equal(res.error, 'copy_swap_refused', JSON.stringify(res).slice(0, 400));
  assert.equal(staged, 1, 'the restore had staged the shadow file when the swap refused');
  assert.deepEqual(files(), before, 'the target is as it was, its shadow file included');
});

// --- A killed copy ----------------------------------------------------------------------------------------------------------

test('L2 sweep: a staging shadow file a killed copy left is removed by the next copy once it is old; a fresh one of a running process stays', (t) => {
  const w = world(t);
  makeTarget(w, 'dst');
  const plant = (ws, name) => {
    const p = join(dirname(w.mainDb), name(ws));
    writeFileSync(p, 'staged wages');
    return p;
  };
  const staging = (ws) => `till.db.payroll-shadow.${ws}.sqlite.staging`;
  const temp = (ws) => `.till.db.payroll-shadow.${ws}.sqlite.staging.4242.abcdef012345.tmp`;
  const old = [plant('ws_dead1', staging), plant('ws_dead2', temp)];
  const fresh = [plant('ws_run1', staging), plant('ws_run2', temp)];
  const longAgo = new Date(Date.now() - 7 * 3_600_000);
  for (const p of old) utimesSync(p, longAgo, longAgo);
  must(w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key('sweep') }), 'copy');
  for (const p of old) assert.ok(!existsSync(p), `${basename(p)} is swept`);
  for (const p of fresh) assert.ok(existsSync(p), `${basename(p)} stays`);
});

// --- The masked-copy leg (mutant 16) -------------------------------------------------------------------------------------

test('L2 check (f) masked copy: env_copy at pseudonymize carries no shadow, answers no shadowCarried, and no canary reaches the target', (t) => {
  const w = world(t);
  makeTarget(w, 'dst');
  const masked = must(w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'pseudonymize', confirmed: true, idempotencyKey: key('m') }), 'masked copy');
  assert.ok(!('shadowCarried' in masked) && !('warnings' in masked), 'the answer is today\'s');
  const dst = w.envDb('dst');
  assert.deepEqual(shadowFilesIn(dst), [], 'no shadow file in the target');
  for (const f of readdirSync(dirname(dst))) assert.ok(!canaryIn(join(dirname(dst), f)), `no canary in ${f}`);
  orphanCensus(dst);
});

// --- The stale-target leg, env_reset and env_delete (mutant 19) --------------------------------------------------------

test('L2 check (f) env_reset, stale target, env_delete: a reset keeps only the rebuilt book\'s files; a target re-copied without a shadow keeps none; a synthetic reset and a delete leave no orphan', (t) => {
  const w = world(t);
  must(w.call('env_create', { name: 'cp', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 50, confirmed: true, idempotencyKey: key('cp') }), 'copy env');
  const cp = w.envDb('cp');
  const first = shadowFilesIn(cp);
  assert.equal(first.length, 1, `the raw copy environment carries W-A's shadow: ${first}`);
  orphanCensus(cp);

  // env_reset of the raw copy environment: the rebuilt book's workspace has its file, the old one is gone.
  must(w.call('env_reset', { name: 'cp', confirmed: true, idempotencyKey: key('reset') }), 'reset');
  const afterReset = shadowFilesIn(cp);
  assert.equal(afterReset.length, 1, `${afterReset}`);
  assert.notDeepEqual(afterReset, first, 'the old workspace\'s file was replaced by the rebuilt one\'s');
  orphanCensus(cp);

  // A stale target: re-copied at a masked level, the old workspace and its file are replaced and no file is left.
  must(w.call('env_copy', { source: 'main', target: 'cp', scope: 'instance', sanitize: 'pseudonymize', force: true, confirmed: true, idempotencyKey: key('stale') }), 'stale re-copy');
  assert.deepEqual(shadowFilesIn(cp), [], 'the stale target keeps no shadow file');
  orphanCensus(cp);

  // A synthetic environment's reset (`swapOrRefuse`) and a delete (`envDelete`) sweep an orphan shadow file too.
  makeTarget(w, 'syn');
  const syn = w.envDb('syn');
  const ghost = (dbPath) => writeFileSync(`${dbPath}.payroll-shadow.ws_ghost.sqlite`, 'orphan');
  ghost(syn);
  must(w.call('env_reset', { name: 'syn', confirmed: true, idempotencyKey: key('syn-reset') }), 'synthetic reset');
  assert.deepEqual(shadowFilesIn(syn), [], 'the synthetic reset swept the orphan');
  orphanCensus(syn);
  ghost(cp);
  must(w.call('env_delete', { name: 'cp', force: true, confirmed: true, idempotencyKey: key('del') }), 'delete');
  assert.deepEqual(shadowFilesIn(cp), [], 'a deleted environment leaves no shadow file');
});
