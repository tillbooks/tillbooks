// @ts-nocheck
// Non-author code critic of payroll slice L2, round 2 (the build at 0e365e3169): what R-L55 promises, on the paths its
// own tests do not take. Each test states the promised behaviour, so a red test is a finding.
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { backupBeforeUpgrade } from '../../dist/core/store/pre-upgrade-backup.js';
import { CAPABILITIES } from '../../dist/core/access/capabilities.js';
import { shadowTraceArgs } from '../../dist/core/agent/trace.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { recordPromotion } from './promotions-support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = () => `critd-${++keys}`;
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600)), r);

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-critd-'));
  const bookPath = join(dir, 'till.db');
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const on = (ws) => (verb, input = {}) => getAction(verb).run(deps, { workspaceId: ws, idempotencyKey: key(), ...input });
  return { dir, bookPath, store, deps, wa, on };
}
function patch(t, name, fake) {
  const real = fs[name];
  const back = () => {
    fs[name] = real;
    syncBuiltinESMExports();
  };
  fs[name] = (...a) => fake(real, ...a);
  syncBuiltinESMExports();
  t.after(back);
  return back;
}

test('critic 24: a payroll test file whose audit chain is broken is left out of the backup by name, or the BOOK restores without it', (t) => {
  const { bookPath, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const db = new Database(shadowPathOf(bookPath, wa));
  db.exec('DROP TRIGGER payroll_shadow_audit_no_update');
  db.prepare("UPDATE payroll_shadow_audit SET actor = 'x' WHERE rowid = 1").run();
  db.close();
  const made = must(on(wa)('create_backup'));
  const back = on(wa)('restore_backup', { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true });
  t.diagnostic(JSON.stringify({ backupWarnings: made.warnings, back }).slice(0, 500));
  assert.equal(back.ok, true, 'the book always wins: a test file never blocks it (R-L55)');
});

test('critic 25: a discard whose payroll file could not be removed says so in its answer', (t) => {
  const { bookPath, wa, on, deps } = world(t);
  const ws = must(getAction('create_demo_workspace').run(deps, { idempotencyKey: key() })).workspaceId;
  must(on(ws)('payroll_wagetype_set', { number: '1000', name: 'Lohn Demo' }));
  patch(t, 'rmSync', (real, p, o) => {
    if (String(p) === shadowPathOf(bookPath, ws)) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    return real(p, o);
  });
  const res = must(on(ws)('discard_demo_workspace', { confirmed: true }));
  t.diagnostic(JSON.stringify(res));
  void wa;
  assert.match(JSON.stringify(res), /shadow_not_removed/);
});

test('critic 26: a payroll file SQLite cannot open (no read permission; here a folder under its name) stops neither the backup nor the upgrade of the book', (t) => {
  const { dir, bookPath, store, wa, on } = world(t);
  mkdirSync(shadowPathOf(bookPath, wa));
  const res = on(wa)('create_backup');
  let upgrade = 'ok';
  const generation = store.db.pragma('user_version', { simple: true }) - 1;
  const raw = new Database(bookPath);
  raw.pragma(`user_version = ${generation}`);
  raw.close();
  try {
    backupBeforeUpgrade(bookPath, generation, { backupDir: join(dir, 'pre'), env: {}, log: () => {} });
  } catch (e) {
    upgrade = String(e).slice(0, 400);
  }
  t.diagnostic(JSON.stringify({ res, upgrade }).slice(0, 900));
  assert.deepEqual([res.ok, upgrade], [true, 'ok']);
});

test('critic 27: a replayed restore whose payroll file did not land does not say it did, after the person entered a first row of their own', (t) => {
  const { wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const made = must(on(wa)('create_backup'));
  const input = { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'critd-r' };
  const back = patch(t, 'renameSync', (real, from, to) => {
    if (String(from).endsWith('.sqlite.staging')) throw Object.assign(new Error('injected: EIO'), { code: 'EIO' });
    return real(from, to);
  });
  const first = must(on(wa)('restore_backup', input));
  back();
  assert.equal(first.shadowCarried, false);
  assert.equal(must(on(wa)('restore_backup', input)).shadowCarried, false);
  must(on(first.workspaceId)('payroll_wagetype_set', { number: '1100', name: 'Neu' }));
  assert.equal(must(on(wa)('restore_backup', input)).shadowCarried, false);
});

test('critic 28: a call of a verb that does not exist, one letter beside a payroll verb, keeps no value in the trace', () => {
  for (const name of ['payroll_wagetypeset', 'payroll-wagetype-set', 'payroll_wagetypes_set']) {
    const kept = shadowTraceArgs('call_tool', JSON.stringify({ name, args: { name: 'Lohn Muster', number: '1000' } }));
    assert.ok(kept !== undefined && !kept.includes('Lohn Muster'), name);
  }
});

test('critic 29: a discard deletes no payroll file of a standing workspace, live or staged, and no file at all when it rolls back', (t) => {
  const { bookPath, wa, on, deps, store } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const ws = must(getAction('create_demo_workspace').run(deps, { idempotencyKey: key() })).workspaceId;
  must(on(ws)('payroll_wagetype_set', { number: '1000', name: 'Lohn Demo' }));
  fs.writeFileSync(`${shadowPathOf(bookPath, 'ws_running')}.staging`, 'a restore of another process');
  assert.throws(() =>
    store.tx(() => {
      must(on(ws)('discard_demo_workspace', { confirmed: true }));
      throw new Error('the outer act fails');
    }),
  );
  assert.ok(existsSync(shadowPathOf(bookPath, ws)));
  must(on(ws)('discard_demo_workspace', { confirmed: true }));
  assert.deepEqual([existsSync(shadowPathOf(bookPath, ws)), existsSync(shadowPathOf(bookPath, wa)), existsSync(`${shadowPathOf(bookPath, 'ws_running')}.staging`)], [false, true, true]);
});

test('critic 30: a raw copy by a seat without hr.sensitive carries no payroll file and tells nothing of one, not even of an old one it could not remove', (t) => {
  const w = world(t);
  const prev = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = w.bookPath;
  t.after(() => (prev === undefined ? delete process.env.TILL_DB_PATH : (process.env.TILL_DB_PATH = prev)));
  const call = w.on(w.wa);
  must(call('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  must(call('env_create', { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }));
  const copy = () => call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true });
  must(copy());
  const folder = join(w.deps.supportDir, 'environments', 'dst');
  const files = () => fs.readdirSync(folder).filter((f) => f.includes('payroll-shadow'));
  const old = files();
  assert.equal(old.length, 1);
  must(call('invite_member', { email: 'k.b@muster.example', role: 'viewer' }));
  const roleId = must(call('define_role', { name: 'OhneSensibel', capabilities: CAPABILITIES.map((c) => c.id).filter((c) => c !== 'hr.sensitive') })).roleId;
  fixtureDb(w.store).prepare("UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'studio')").run(roleId, w.wa);
  patch(t, 'rmSync', (real, p, o) => {
    if (String(p).endsWith(old[0])) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    return real(p, o);
  });
  const res = copy();
  t.diagnostic(JSON.stringify({ res, files: files() }).slice(0, 900));
  must(res);
  assert.deepEqual(files(), old, 'nothing new came along');
  assert.doesNotMatch(JSON.stringify(res), /shadow/);
});

test('critic 31: in the live realm a change of one wage type opens the next version of its own workspace, never of another (§H-TENANT)', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Zweite Lohn GmbH', 'ws-b').workspaceId;
  for (const ws of [w.wa, wb]) {
    w.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(ws);
    recordPromotion(w.store.db, ws);
  }
  must(w.on(w.wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A', uvg: false }));
  must(w.on(w.wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A neu' }));
  must(w.on(wb)('payroll_wagetype_set', { number: '1000', name: 'Lohn B' }));
  const b = must(w.on(wb)('list_payroll_wagetypes', { number: '1000' })).wagetypes[0];
  assert.deepEqual([b.name, b.version, b.flags.uvg], ['Lohn B', 2, true]);
});

test('critic 32: a raw copy of a book whose payroll file is damaged lands and names the workspace the file did not come along for', (t) => {
  const w = world(t);
  const prev = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = w.bookPath;
  t.after(() => (prev === undefined ? delete process.env.TILL_DB_PATH : (process.env.TILL_DB_PATH = prev)));
  const call = w.on(w.wa);
  must(call('env_create', { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }));
  fs.writeFileSync(shadowPathOf(w.bookPath, w.wa), 'kein Datenbankinhalt, kein Datenbankinhalt, kein Datenbankinhalt');
  const res = must(call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true }));
  assert.equal(res.shadowCarried, false);
  assert.equal(res.warnings[0].code, 'shadow_not_carried');
});

test('critic 33: a restore whose staged payroll file a reader landed a moment earlier says it came along', (t) => {
  const { wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const made = must(on(wa)('create_backup'));
  let landed = 0;
  patch(t, 'renameSync', (real, from, to) => {
    if (String(from).endsWith('.sqlite.staging') && landed++ === 0) real(from, to);
    return real(from, to);
  });
  const res = must(on(wa)('restore_backup', { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true }));
  assert.equal(landed, 1);
  assert.deepEqual([res.shadowCarried, res.warnings], [true, undefined]);
  assert.equal(must(on(res.workspaceId)('list_payroll_wagetypes', { number: '1000' })).wagetypes[0].name, 'Lohn A');
});
