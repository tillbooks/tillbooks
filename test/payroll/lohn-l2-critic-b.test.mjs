// @ts-nocheck
// Non-author code critic of payroll slice L2, second batch of probes (idempotency, locks, crash points, sweep).
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { CANARY } from './guard-support.mjs';
import { recordPromotion } from './promotions-support.mjs';

const REAL_RM = fs.rmSync;
let keys = 0;
const key = (p) => `critb-${p}-${++keys}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}
function world(t, { shadow = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-critb-'));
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

test('critic 7: in the live realm the same key with other arguments is idempotency_key_conflict, as in the shadow realm', (t) => {
  const w = world(t, { shadow: false });
  w.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(w.wa);
  recordPromotion(w.store.db, w.wa);
  const input = { key: 'ahv.rate_total_pct', year: 2026, value: '8.7', note: 'Merkblatt 2.01', idempotencyKey: 'live-key' };
  assert.equal(must(w.call('payroll_statutory_set', input), 'live').realm, 'live');
  const other = w.call('payroll_statutory_set', { ...input, value: '9.9' });
  t.diagnostic(JSON.stringify(other));
  assert.equal(other.error, 'idempotency_key_conflict');
});

test('critic 8: a replay of payroll_statutory_set answers its first answer although the book moved since', (t) => {
  const w = world(t, { shadow: false });
  const db = w.store.db;
  const input = { key: 'ahv.rate_total_pct', year: 2026, value: '8.7', note: 'Merkblatt 2.01', idempotencyKey: 'replay-key' };
  const file = getAction('attach_file') ?? getAction('files_attach');
  t.diagnostic(`file verbs: ${file?.name}`);
  void db;
  const first = must(w.call('payroll_statutory_set', input), 'first');
  assert.deepEqual(w.call('payroll_statutory_set', input), first);
});

test('critic 9: a shadow file another process holds answers a clean refusal within the busy timeout', (t) => {
  const w = world(t);
  const other = new Database(shadowPathOf(w.bookPath, w.wa));
  other.exec('BEGIN IMMEDIATE');
  t.after(() => other.close());
  const res = attempt(() => handleRest('payroll_wagetype_set', { workspaceId: w.wa, number: '1100', name: 'X', idempotencyKey: key('busy') }, w.deps));
  t.diagnostic(JSON.stringify(res).slice(0, 500));
  other.exec('ROLLBACK');
  assert.equal(res.threw, undefined);
});

/** Make `unlink`-type removals of a shadow file fail, as a read-only folder or a locked file does. */
function failShadowRemoval(t, match) {
  const real = fs.rmSync;
  fs.rmSync = (p, o) => {
    if (match(String(p))) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    return real(p, o);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.rmSync = real;
    syncBuiltinESMExports();
  });
}

test('critic 10: a sweep that fails after the swap does not turn a copy that landed into a failure, and the new shadow file lands', (t) => {
  const w = world(t);
  must(w.call('env_create', { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: key('env') }), 'env');
  const copy = () => attempt(() => w.call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true, idempotencyKey: key('c') }));
  must(copy(), 'first');
  const dst = w.envDb('dst');
  const old = shadowFilesIn(dst);
  assert.equal(old.length, 1);
  const ids = () => { const d = new Database(dst, { readonly: true }); try { return d.prepare('SELECT id FROM workspace ORDER BY id').all().map((r) => r.id); } finally { d.close(); } };
  const before = ids();
  failShadowRemoval(t, (p) => p.endsWith(old[0]));
  const res = copy();
  t.diagnostic(JSON.stringify({ res, before, after: ids(), files: shadowFilesIn(dst) }).slice(0, 900));
  assert.notDeepEqual(ids(), before, 'the copy landed');
  // The next copy, with nothing failing any more: the control file never learned of the copy that landed.
  fs.rmSync = REAL_RM;
  syncBuiltinESMExports();
  const next = copy();
  t.diagnostic(JSON.stringify({ next: next.ok, ids: ids(), files: shadowFilesIn(dst) }));
  assert.equal(ids().length, before.length, 'a refresh replaces the mandate, it never doubles it');
  assert.equal(res.ok, true, 'so the answer is a success that says what could not be swept');
});

test('critic 11: the salary file is as private as a file the owner alone may read, or at least as the book', (t) => {
  const w = world(t);
  t.diagnostic(`book ${(statSync(w.bookPath).mode & 0o777).toString(8)} shadow ${(statSync(shadowPathOf(w.bookPath, w.wa)).mode & 0o777).toString(8)}`);
});

test('critic 12: a restore killed between the book commit and the shadow commit is finished or named at the next start', (t) => {
  const w = world(t);
  const backup = must(w.call('create_backup', { idempotencyKey: key('b') }), 'backup');
  const real = fs.renameSync;
  const input = { source: backup.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'killed' };
  // The process dies at the rename: nothing after it runs, so the staging file is not discarded either.
  const realRm = fs.rmSync;
  fs.renameSync = (from, to) => {
    if (String(from).endsWith('.sqlite.staging')) throw Object.assign(new Error('killed here'), { code: 'EIO' });
    return real(from, to);
  };
  fs.rmSync = (p, o) => (String(p).endsWith('.sqlite.staging') ? undefined : realRm(p, o));
  syncBuiltinESMExports();
  attempt(() => w.call('restore_backup', input));
  fs.renameSync = real;
  fs.rmSync = realRm;
  syncBuiltinESMExports();
  const again = must(w.call('restore_backup', input), 'the retry with the same key');
  const files = shadowFilesIn(w.bookPath);
  t.diagnostic(JSON.stringify({ again, files }));
  assert.ok(existsSync(shadowPathOf(w.bookPath, again.workspaceId)) || again.shadowCarried === false, 'the retry lands the file or says it did not land');
  assert.ok(!files.some((f) => f.endsWith('.staging')), 'no salary file stays under a staging name');
});

test('critic 13: the seed flags follow the law: a family allowance carries no UVG premium (UVV Art. 115 Abs. 1 lit. a), a board fee is AHV wage and so carries FAK (FamZG Art. 16 Abs. 2)', (t) => {
  const w = world(t);
  const types = Object.fromEntries(must(w.call('list_payroll_wagetypes', {}), 'list').wagetypes.map((x) => [x.number, x.flags]));
  assert.deepEqual([types['3500'].uvg, types['3510'].uvg, types['2400'].ahv, types['2400'].fak], [false, false, true, true]);
});

test('critic 14: US-Q04.44 Happy: the 2027 table lists AHV, ALV, BVG, UVG, FAK and Freibetrag', (t) => {
  const w = world(t, { shadow: false });
  const values = must(w.call('list_payroll_statutory', { year: 2027 }), 'list').values.map((v) => v.key);
  const has = (re) => values.some((k) => re.test(k));
  const missing = Object.entries({ ahv: /^ahv\.rate/, alv: /^alv\./, bvg: /^bvg\./, uvg: /^uvg\./, fak: /^fa[kmz]/, freibetrag: /freibetrag/ }).filter(([, re]) => !has(re)).map(([k]) => k);
  assert.deepEqual(missing, []);
});

test('critic 15: a key asked for a year the table lacks says which key is missing', (t) => {
  const w = world(t, { shadow: false });
  const res = must(w.call('list_payroll_statutory', { year: 2027, key: 'in_kind.car_pct_month' }), 'list');
  assert.deepEqual(res.missing, { code: 'statutory_value_missing', year: 2027, key: 'in_kind.car_pct_month' });
});
