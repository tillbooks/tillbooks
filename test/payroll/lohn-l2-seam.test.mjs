// @ts-nocheck
// Lohn L2 (Q00 "The seam", "Backups and copies", check (f) of the in-house guard): the shadow payroll file travels with
// a backup, a restore and a delete only through the seam (`shadowStore.ts`), under `payroll.shadow_in_backup` and only
// for a seat with `hr.payroll` and `hr.sensitive`.
//
// Each test names the leg of check (f) and the mutant it holds: the backup leg under both values and for a seat
// without `hr.sensitive` (mutant 13), the restore leg, the restore failure leg (r7 LOW o, mutant 20), the delete leg
// (mutant 15) and the pre-upgrade copy (r7 LOW n).
//
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders; the canary is guard-support's invented person.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf, verifyShadowAudit, SHADOW_BUNDLE_NAME } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { shadowTableNames } from '../../dist/core/payroll/inhouse/schema.js';
import { backupBeforeUpgrade } from '../../dist/core/store/pre-upgrade-backup.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';
import { CANARY, importCensus, readSources, SEAM_CALLERS } from './guard-support.mjs';

let keys = 0;
const key = (p) => `seam-${p}-${++keys}`;

function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** A file-backed book with W-A, whose shadow holds the canary's name on wage type 1000. */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-seam-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const bookPath = join(dir, 'main', 'till.db');
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = bookPath;
  const store = new SqliteStore({ location: bookPath, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const wa = mintWorkspace(deps, 'Muster Lohn AG', 'ws-a').workspaceId;
  const as = (ws) => (verb, input) => getAction(verb).run(deps, { workspaceId: ws, ...input });
  must(as(wa)('payroll_wagetype_set', { number: '1000', name: CANARY.name, idempotencyKey: key('wt') }), 'shadow write');
  t.after(() => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, bookPath, store, deps, wa, as };
}

/**
 * Provision `ws` (while `studio` is its owner) and define two roles: `blind` holds the payroll right but not
 * `hr.sensitive`, `full` holds both. Returns `seat(roleId)`, which moves `studio` onto a role.
 */
function rolesOf(w, ws) {
  const { as, store } = w;
  must(as(ws)('invite_member', { email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const base = ['manage_data_export', 'read_members', 'manage_settings', 'hr.payroll'];
  const role = (name, caps) => must(as(ws)('define_role', { name, capabilities: caps, idempotencyKey: key('r') }), name).roleId;
  const blind = role('LohnOhneSensibel', base);
  const full = role('LohnMitSensibel', [...base, 'hr.sensitive']);
  const studioUser = store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  const seat = (roleId) => fixtureDb(store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, ws, studioUser);
  return { blind, full, seat };
}

const bundleFiles = (ref) => readdirSync(ref).sort();
const manifestOf = (ref) => JSON.parse(readFileSync(join(ref, 'manifest.json'), 'utf8'));

// --- Check (f), the backup leg (mutant 13) ----------------------------------------------------------------------------

test('L2 check (f) backup: the shadow is the named second file only for a seat with hr.payroll and hr.sensitive under with_payroll_right; never under never; list_backups says so only to that seat', (t) => {
  const w = world(t);
  const { as, wa } = w;
  const carried = must(as(wa)('create_backup', { idempotencyKey: key('b1') }), 'backup with the shadow');
  assert.deepEqual(bundleFiles(carried.artifactRef), ['FORMAT.md', SHADOW_BUNDLE_NAME, 'data.sqlite', 'manifest.json'].sort());
  assert.equal(manifestOf(carried.artifactRef).payrollShadow, 'carried');
  const inBundle = new Database(join(carried.artifactRef, SHADOW_BUNDLE_NAME), { readonly: true });
  try {
    assert.equal(inBundle.prepare("SELECT name FROM payroll_shadow_wagetypes WHERE number = '1000' ORDER BY rowid DESC LIMIT 1").get().name, CANARY.name);
  } finally {
    inBundle.close();
  }
  // The book file inside is the book alone: no shadow table in it.
  const book = new Database(join(carried.artifactRef, 'data.sqlite'), { readonly: true });
  try {
    assert.equal(book.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'payroll_shadow%'").get().n, 0);
  } finally {
    book.close();
  }

  must(as(wa)('settings_set', { key: 'payroll.shadow_in_backup', value: 'never', idempotencyKey: key('never') }), 'never');
  const never = must(as(wa)('create_backup', { idempotencyKey: key('b2') }), 'backup under never');
  assert.deepEqual(bundleFiles(never.artifactRef), ['FORMAT.md', 'data.sqlite', 'manifest.json']);
  assert.equal(manifestOf(never.artifactRef).payrollShadow, 'not_carried');
  must(as(wa)('settings_set', { key: 'payroll.shadow_in_backup', value: 'with_payroll_right', idempotencyKey: key('back') }), 'back');

  // A seat with the payroll right but without hr.sensitive: no second file, and nothing in the answer or the bundle.
  const roles = rolesOf(w, wa);
  roles.seat(roles.blind);
  const blind = must(as(wa)('create_backup', { idempotencyKey: key('b3') }), 'backup without hr.sensitive');
  assert.deepEqual(bundleFiles(blind.artifactRef), ['FORMAT.md', 'data.sqlite', 'manifest.json']);
  assert.ok(!JSON.stringify(blind).includes('payrollShadow') && !JSON.stringify(blind).includes('payroll-shadow'), 'the answer says nothing of it');
  assert.ok(!readFileSync(join(blind.artifactRef, 'manifest.json'), 'utf8').includes('payrollShadow'));
  const blindList = must(as(wa)('list_backups', {}), 'list without the rights');
  assert.ok(blindList.backups.every((b) => !('shadowCarried' in b)), 'no shadowCarried to a seat without both rights');

  roles.seat(roles.full);
  const list = must(as(wa)('list_backups', {}), 'list with both rights');
  const byId = Object.fromEntries(list.backups.map((b) => [b.backupId, b]));
  assert.equal(byId[carried.backupId].shadowCarried, true);
  assert.equal(byId[never.backupId].shadowCarried, false);
  assert.ok(!('shadowCarried' in byId[blind.backupId]), 'a backup that recorded nothing of the shadow omits the key');
});

test('L2 check (f) backup: a workspace with no shadow file backs up and lists byte for byte as today (no key, no file)', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Ohne Lohn GmbH', 'ws-b').workspaceId;
  const plain = must(w.as(wb)('create_backup', { idempotencyKey: key('plain') }), 'backup');
  assert.deepEqual(bundleFiles(plain.artifactRef), ['FORMAT.md', 'data.sqlite', 'manifest.json']);
  assert.ok(!('payrollShadow' in manifestOf(plain.artifactRef)));
  assert.ok(must(w.as(wb)('list_backups', {}), 'list').backups.every((b) => !('shadowCarried' in b)));
  assert.ok(!existsSync(shadowPathOf(w.bookPath, wb)), 'a backup creates no shadow file');
});

// --- Check (f), the restore leg ---------------------------------------------------------------------------------------

test('L2 check (f) restore: W-A restored as W-A2 gets its own shadow file, every row carrying W-A2, the chain verified and re-chained, W-A untouched', (t) => {
  const w = world(t);
  const { as, wa, bookPath } = w;
  const backup = must(as(wa)('create_backup', { idempotencyKey: key('rb') }), 'backup');
  const before = sha(shadowPathOf(bookPath, wa));
  const restored = must(as(wa)('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Muster Lohn AG Kopie', confirmed: true, idempotencyKey: key('rr') }), 'restore');
  const wa2 = restored.workspaceId;
  assert.notEqual(wa2, wa);
  assert.equal(restored.shadowCarried, true);
  const path2 = shadowPathOf(bookPath, wa2);
  assert.ok(existsSync(path2), 'W-A2 has its own shadow file');
  const db = new Database(path2, { readonly: true });
  try {
    for (const table of [...shadowTableNames(), 'payroll_shadow_audit']) {
      const foreign = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id <> ?`).get(wa2).n;
      assert.equal(foreign, 0, `${table} carries only W-A2`);
    }
    assert.equal(db.prepare("SELECT name FROM payroll_shadow_wagetypes WHERE number = '1000' ORDER BY rowid DESC LIMIT 1").get().name, CANARY.name);
    assert.equal(verifyShadowAudit(db, wa2).ok, true, 'the chain re-chained under W-A2');
  } finally {
    db.close();
  }
  assert.equal(sha(shadowPathOf(bookPath, wa)), before, "W-A's own file is byte-identical");
  const listed = must(as(wa2)('list_payroll_wagetypes', {}), 'W-A2 reads its shadow');
  assert.ok(!JSON.stringify(listed).includes('reference_missing'), 'reference_missing on none');
  assert.ok(!readdirSync(join(w.dir, 'main')).some((f) => f.endsWith('.staging')), 'no staging file');
});

test('L2 check (f) restore failure (r7 LOW o, mutant 20): a restore whose book transaction fails after the shadow was staged leaves no shadow file', (t) => {
  const w = world(t);
  const { as, wa, bookPath, store, deps } = w;
  const backup = must(as(wa)('create_backup', { idempotencyKey: key('fb') }), 'backup');
  const workspacesBefore = store.db.prepare('SELECT id FROM workspace ORDER BY id').all().map((r) => r.id);
  const filesBefore = readdirSync(join(w.dir, 'main')).sort();
  // The book transaction is made to fail at its very end, after the load staged the shadow.
  let staged = 0;
  const realRemember = store.rememberIdempotent.bind(store);
  store.rememberIdempotent = (ws, k, verb, fn) => realRemember(ws, k, verb, () => {
    fn();
    staged = readdirSync(join(w.dir, 'main')).filter((f) => f.includes('payroll-shadow') && !f.includes(wa)).length;
    throw new Error('injected: the book transaction fails after the load');
  });
  t.after(() => {
    store.rememberIdempotent = realRemember;
  });
  let answer;
  try {
    answer = getAction('restore_backup').run(deps, { workspaceId: wa, source: backup.artifactRef, newWorkspaceName: 'Nie da', confirmed: true, idempotencyKey: key('fail') });
  } catch (e) {
    answer = { ok: false, message: String(e) };
  }
  assert.notEqual(answer.ok, true, 'the restore did not succeed');
  assert.match(JSON.stringify(answer), /injected/, `the injected failure answered: ${JSON.stringify(answer)}`);
  assert.equal(staged, 1, 'the load had staged the shadow file (a staging name) when the book transaction failed');
  store.rememberIdempotent = realRemember;
  assert.deepEqual(store.db.prepare('SELECT id FROM workspace ORDER BY id').all().map((r) => r.id), workspacesBefore, 'no workspace minted');
  assert.deepEqual(readdirSync(join(w.dir, 'main')).sort(), filesBefore, 'no shadow file, no staging file for the would-be workspace');
  assert.equal(sha(shadowPathOf(bookPath, wa)).length, 64);
});

test('L2 check (f) restore, failing commit: the restored book stands and the answer says shadow_not_carried; no file is left', (t) => {
  const w = world(t);
  const { as, wa } = w;
  const backup = must(as(wa)('create_backup', { idempotencyKey: key('cb') }), 'backup');
  const filesBefore = readdirSync(join(w.dir, 'main')).filter((f) => f.includes('payroll-shadow')).sort();
  const real = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).endsWith('.staging')) throw Object.assign(new Error('injected'), { code: 'EIO' });
    return real(from, to);
  };
  syncBuiltinESMExports();
  let restored;
  try {
    restored = must(as(wa)('restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Ohne Probelohn', confirmed: true, idempotencyKey: key('cr') }), 'restore');
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(restored.shadowCarried, false);
  assert.deepEqual(restored.warnings, [{ code: 'shadow_not_carried', workspaceId: restored.workspaceId }]);
  assert.deepEqual(readdirSync(join(w.dir, 'main')).filter((f) => f.includes('payroll-shadow')).sort(), filesBefore);
});

// --- Check (f), the delete leg (mutant 15) ----------------------------------------------------------------------------

test('L2 check (f) delete: discarding a demo workspace with a shadow (hardDeleteWorkspace) leaves no shadow file', (t) => {
  const w = world(t);
  const demo = must(getAction('create_demo_workspace').run(w.deps, { idempotencyKey: key('demo') }), 'demo');
  const ws = demo.workspaceId;
  must(w.as(ws)('payroll_wagetype_set', { number: '1000', name: CANARY.name, idempotencyKey: key('dwt') }), 'shadow write in the demo');
  assert.ok(existsSync(shadowPathOf(w.bookPath, ws)));
  must(w.as(ws)('discard_demo_workspace', { confirmed: true, idempotencyKey: key('dd') }), 'discard');
  assert.ok(!readdirSync(join(w.dir, 'main')).some((f) => f.includes(ws)), 'no shadow file of the discarded workspace');
  assert.ok(existsSync(shadowPathOf(w.bookPath, w.wa)), "W-A's file stays");
});

// --- r7 LOW n: the pre-upgrade copy -----------------------------------------------------------------------------------

test('L2 backupBeforeUpgrade copies every shadow file beside the book into the same pre-upgrade folder', (t) => {
  const w = world(t);
  const wb = mintWorkspace(w.deps, 'Zweite Lohn GmbH', 'ws-b2').workspaceId;
  must(w.as(wb)('payroll_wagetype_set', { number: '1000', name: 'Monatslohn B', idempotencyKey: key('wtb') }), 'W-B shadow');
  w.store.db.pragma('wal_checkpoint(TRUNCATE)');
  // The book as an older TILL left it: one generation back (the copy is taken only of an older book).
  const generation = w.store.db.pragma('user_version', { simple: true }) - 1;
  w.store.close();
  const raw = new Database(w.bookPath);
  raw.pragma(`user_version = ${generation}`);
  raw.close();
  const backupDir = join(w.dir, 'pre');
  const out = backupBeforeUpgrade(w.bookPath, generation, { backupDir, env: { TILL_PRE_UPGRADE_BACKUP: 'required' }, log: () => {} });
  assert.equal(out.taken, true, JSON.stringify(out));
  const names = readdirSync(out.dir).sort();
  for (const ws of [w.wa, wb]) assert.ok(names.includes(`till.db.payroll-shadow.${ws}.sqlite`), `${ws}: ${names}`);
});

// --- Census (a) (4): the seam's named callers import only their seam functions ----------------------------------------

test('L2 census (a) (4): each named seam caller imports only its seam functions from shadowStore.ts, and the rule bites', () => {
  const sources = readSources();
  assert.deepEqual(importCensus(sources), []);
  for (const caller of Object.keys(SEAM_CALLERS)) {
    const narrowed = { ...SEAM_CALLERS, [caller]: [] };
    const problems = importCensus(sources, { seamCallers: narrowed });
    assert.ok(problems.some((p) => p.rule === 4 && p.file === caller), `${caller}: rule 4 bites`);
  }
});
