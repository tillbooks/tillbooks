// @ts-nocheck
// Non-author code critic of payroll slice L2, round 2 (the build at 10f947b3eb): what R-L55, R-L59 and the new
// tidying promise, on the paths the other tests do not take. Each test states the promised behaviour, so a red test is a finding.
// SYNTHETIC BY CONSTRUCTION: invented books in per-test temp folders.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { handleRest } from '../../dist/api/rest.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { CAPABILITIES } from '../../dist/core/access/capabilities.js';
import { backupBeforeUpgrade } from '../../dist/core/store/pre-upgrade-backup.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { shadowPathOf, shadowTidy, verifyShadowAudit } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

let keys = 0;
const key = () => `crite-${++keys}`;
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600)), r);

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-crite-'));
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

/** Every removal of this one file fails, as on a folder without write permission. */
const stuck = (t, path) => {
  const state = { on: true, tries: 0 };
  patch(t, 'rmSync', (real, p, o) => {
    if (String(p) === path) {
      state.tries += 1;
      if (state.on) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    }
    return real(p, o);
  });
  return state;
};

test('critic 34: a replayed abandon tries again to remove the payroll file it left and says so while it stays, as a replayed discard does', (t) => {
  const { bookPath, store, wa, on } = world(t);
  const call = on(wa);
  const planId = must(call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch' })).planId;
  const sandbox = must(call('migration_create_testmandant', { planId })).workspaceId;
  assert.notEqual(sandbox, undefined);
  must(on(sandbox)('payroll_wagetype_set', { number: '1000', name: 'Lohn Probe' }));
  const file = shadowPathOf(bookPath, sandbox);
  const s = stuck(t, file);
  const same = { planId, confirmed: true, idempotencyKey: 'abandon-1' };
  const first = must(call('migration_abandon_plan', same));
  const again = must(call('migration_abandon_plan', same));
  s.on = false;
  const freed = must(call('migration_abandon_plan', same));
  t.diagnostic(JSON.stringify({ first, again, freed, left: existsSync(file) }));
  assert.equal(store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(sandbox), undefined);
  assert.match(JSON.stringify(first), /shadow_not_removed/);
  assert.match(JSON.stringify(again), /shadow_not_removed/, 'the replay is silent about the file that still lies there');
  assert.equal(existsSync(file), false, 'the same call again takes the file once it can be removed');
});

test('critic 35: a discard by a seat without hr.sensitive names no payroll file (R-L55: such a seat is told nothing of it)', (t) => {
  const w = world(t);
  const ws = must(getAction('create_demo_workspace').run(w.deps, { idempotencyKey: key() })).workspaceId;
  const call = w.on(ws);
  must(call('payroll_wagetype_set', { number: '1000', name: 'Lohn Demo' }));
  must(call('invite_member', { email: 'k.b@muster.example', role: 'viewer' }));
  const roleId = must(call('define_role', { name: 'OhneSensibel', capabilities: CAPABILITIES.map((c) => c.id).filter((c) => c !== 'hr.sensitive') })).roleId;
  fixtureDb(w.store).prepare("UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'studio')").run(roleId, ws);
  stuck(t, shadowPathOf(w.bookPath, ws));
  const res = call('discard_demo_workspace', { confirmed: true });
  t.diagnostic(JSON.stringify(res));
  must(res);
  assert.doesNotMatch(JSON.stringify(res), /shadow/);
});

test('critic 36: a misspelt payroll verb keeps no value in the trace however its arguments are wrapped (R-L59)', (t) => {
  const { store, wa, deps } = world(t);
  const agent = { ...deps, actor: 'agent' };
  const args = { workspaceId: wa, number: '1000', name: 'Lohn Kanarienvogel', idempotencyKey: 'x' };
  const shapes = {
    object: { name: 'payroll_wagetypeset', args },
    text: { name: 'payroll_wagetypeset', args: JSON.stringify(args) },
    flat: { ...args, name: 'payroll_wagetypeset', title: 'Lohn Kanarienvogel' },
    params: { name: 'payroll_wagetypeset', params: args },
    tool: { tool: 'payroll_wagetypeset', args },
  };
  const leaks = [];
  for (const [label, input] of Object.entries(shapes)) {
    const before = store.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM agent_call').get().n;
    const res = handleRest('call_tool', { workspaceId: wa, ...input }, agent).body;
    const rows = store.db.prepare('SELECT args_json FROM agent_call WHERE rowid > ?').all(before);
    if (rows.some((r) => r.args_json.includes('Kanarienvogel'))) leaks.push(`${label}: ${res.error}`);
  }
  assert.deepEqual(leaks, []);
});

test('critic 37: opening the book lands the waiting file of a workspace it holds, leaves a running restore and every finished file alone, and clears a stale one', (t) => {
  const { bookPath, store, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const own = shadowPathOf(bookPath, wa);
  const bytes = fs.readFileSync(own);
  const foreign = shadowPathOf(bookPath, 'ws_unbekannt');
  const running = `${shadowPathOf(bookPath, 'ws_laufend')}.staging`;
  const stale = `${shadowPathOf(bookPath, 'ws_alt')}.staging`;
  fs.writeFileSync(`${own}.staging`, 'eine andere Datei');
  for (const f of [foreign, running, stale]) fs.writeFileSync(f, bytes);
  const old = new Date(Date.now() - 7 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
  shadowTidy(store, 6 * 3600 * 1000);
  assert.deepEqual([own, foreign, running, stale].map((f) => existsSync(f)), [true, true, true, false]);
  assert.equal(must(on(wa)('list_payroll_wagetypes', { number: '1000' })).wagetypes[0].name, 'Lohn A', 'a finished file is never overwritten by a waiting one');
});

test('critic 38: a file restored from a restored file keeps rows and chain, and each replay knows its own bundle', (t) => {
  const { wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const one = must(on(wa)('create_backup'));
  const first = { source: one.artifactRef, newWorkspaceName: 'Kopie 1', confirmed: true, idempotencyKey: 'r-1' };
  const a = must(on(wa)('restore_backup', first));
  must(on(a.workspaceId)('payroll_wagetype_set', { number: '1000', name: 'Lohn A neu' }));
  const two = must(on(a.workspaceId)('create_backup'));
  const b = must(on(a.workspaceId)('restore_backup', { source: two.artifactRef, newWorkspaceName: 'Kopie 2', confirmed: true, idempotencyKey: 'r-2' }));
  assert.deepEqual([a.shadowCarried, b.shadowCarried], [true, true]);
  assert.equal(must(on(b.workspaceId)('list_payroll_wagetypes', { number: '1000' })).wagetypes[0].name, 'Lohn A neu');
  assert.equal(must(on(wa)('restore_backup', first)).shadowCarried, true, 'the replay after the person went on working in the copy');
  must(on(b.workspaceId)('payroll_wagetype_set', { number: '1000', name: 'Lohn B' }));
});

test('critic 39: a payroll file another process holds makes the backup answer the retryable store_busy, never a backup without it', (t) => {
  const { bookPath, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const other = new Database(shadowPathOf(bookPath, wa));
  t.after(() => other.close());
  other.pragma('locking_mode = EXCLUSIVE');
  other.exec('BEGIN EXCLUSIVE');
  const held = on(wa)('create_backup');
  assert.deepEqual([held.ok, held.error], [false, 'store_busy'], JSON.stringify(held).slice(0, 300));
  other.exec('ROLLBACK');
  other.close();
  assert.equal(must(on(wa)('create_backup')).warnings, undefined);
});

test('critic 40: abandoning a plan whose sandbox went productive keeps that workspace AND its payroll file', (t) => {
  const { bookPath, store, wa, on } = world(t);
  const call = on(wa);
  const planId = must(call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch' })).planId;
  const sandbox = must(call('migration_create_testmandant', { planId })).workspaceId;
  must(on(sandbox)('payroll_wagetype_set', { number: '1000', name: 'Lohn Produktiv' }));
  fixtureDb(store).prepare("UPDATE workspace SET kind = 'live' WHERE id = ?").run(sandbox);
  const res = must(call('migration_abandon_plan', { planId, confirmed: true }));
  t.diagnostic(JSON.stringify(res));
  assert.notEqual(store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(sandbox), undefined);
  assert.equal(existsSync(shadowPathOf(bookPath, sandbox)), true);
});

test('critic 41: a restore that left out a payroll file it could not take over says so, the replay too', (t) => {
  const { bookPath, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const db = new Database(shadowPathOf(bookPath, wa));
  db.exec('DROP TRIGGER payroll_shadow_audit_no_update');
  db.prepare("UPDATE payroll_shadow_audit SET actor = 'x' WHERE rowid = 1").run();
  db.close();
  const made = must(on(wa)('create_backup'));
  t.diagnostic(JSON.stringify(made.warnings ?? 'no warning at the backup'));
  const same = { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'r-1' };
  for (const res of [must(on(wa)('restore_backup', same)), must(on(wa)('restore_backup', same))]) {
    assert.deepEqual([res.shadowCarried, res.warnings?.[0]?.code], [false, 'shadow_not_carried']);
  }
});

test('critic 42: a backup leaves out a payroll file whose audit chain is broken and warns shadow_not_carried (Q00, the one rule)', (t) => {
  const { bookPath, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const db = new Database(shadowPathOf(bookPath, wa));
  db.exec('DROP TRIGGER payroll_shadow_audit_no_update');
  db.prepare("UPDATE payroll_shadow_audit SET actor = 'x' WHERE rowid = 1").run();
  db.close();
  const made = must(on(wa)('create_backup'));
  t.diagnostic(JSON.stringify(made).slice(0, 500));
  assert.match(JSON.stringify(made.warnings ?? []), /shadow_not_carried/);
});

test('critic 43: a restore by a seat without hr.sensitive brings no payroll file and tells nothing of the one in the bundle', (t) => {
  const w = world(t);
  const call = w.on(w.wa);
  must(call('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  must(call('invite_member', { email: 'k.b@muster.example', role: 'viewer' }));
  const roleId = must(call('define_role', { name: 'OhneSensibel', capabilities: CAPABILITIES.map((c) => c.id).filter((c) => c !== 'hr.sensitive') })).roleId;
  const made = must(call('create_backup'));
  assert.equal(existsSync(join(made.artifactRef, 'payroll-shadow.sqlite')), true);
  fixtureDb(w.store).prepare("UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'studio')").run(roleId, w.wa);
  const same = { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'r-1' };
  for (const res of [must(call('restore_backup', same)), must(call('restore_backup', same))]) {
    assert.equal(existsSync(shadowPathOf(w.bookPath, res.workspaceId)), false);
    assert.doesNotMatch(JSON.stringify(res), /shadow/);
  }
});

test('critic 44: no answer of a discard or an abandon, first or replayed, shows what TILL remembers of the payroll file; another caller replaying the key is told nothing', (t) => {
  const w = world(t);
  const call = w.on(w.wa);
  const plan = () => {
    const planId = must(call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch' })).planId;
    const sandbox = must(call('migration_create_testmandant', { planId })).workspaceId;
    must(w.on(sandbox)('payroll_wagetype_set', { number: '1000', name: 'Lohn Probe' }));
    return { planId, sandbox };
  };
  const [a, b] = [plan(), plan()];
  const demo = must(getAction('create_demo_workspace').run(w.deps, { idempotencyKey: key() })).workspaceId;
  must(w.on(demo)('payroll_wagetype_set', { number: '1000', name: 'Lohn Demo' }));
  const files = [a.sandbox, b.sandbox, demo].map((ws) => shadowPathOf(w.bookPath, ws));
  patch(t, 'rmSync', (real, p, o) => {
    if (files.includes(String(p))) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    return real(p, o);
  });
  const acts = [
    ['migration_abandon_plan', { workspaceId: w.wa, planId: a.planId, confirmed: true, idempotencyKey: 'x-1' }],
    ['discard_testmandant', { workspaceId: w.wa, planId: b.planId, confirmed: true, idempotencyKey: 'x-2' }],
    ['discard_demo_workspace', { workspaceId: demo, confirmed: true, idempotencyKey: 'x-3' }],
  ];
  for (const [verb, input] of acts) {
    for (const round of [1, 2]) {
      const res = must(getAction(verb).run(w.deps, input));
      assert.doesNotMatch(JSON.stringify(res), /shadowOf|toldTo/, `${verb} ${round}`);
      assert.match(JSON.stringify(res), /shadow_not_removed/, `${verb} ${round}`);
    }
    const other = getAction(verb).run({ ...w.deps, actor: 'k.b@muster.example' }, input);
    assert.doesNotMatch(JSON.stringify(other), /shadow|toldTo/, `${verb}, another caller`);
  }
});

test('critic 45: a well-formed call_tool of an ordinary verb keeps its arguments in the trace (agent oversight does not lose them)', (t) => {
  const { store, wa, deps } = world(t);
  handleRest('call_tool', { workspaceId: wa, name: 'list_contacts', args: { workspaceId: wa, query: 'Muster Suchwort' }, idempotencyKey: 'c-1' }, { ...deps, actor: 'agent' });
  handleRest('explain_permission', { workspaceId: wa, verb: 'create_contact', input: { workspaceId: wa, name: 'Muster Kontakt' } }, { ...deps, actor: 'agent' });
  const kept = store.db.prepare('SELECT args_json FROM agent_call').all().map((r) => r.args_json).join('\n');
  assert.match(kept, /Muster Suchwort/);
});

test('critic 46: the payroll verbs answer shadow_unreadable for a file SQLite cannot open, never an unexpected error', (t) => {
  const { bookPath, wa, on } = world(t);
  fs.mkdirSync(shadowPathOf(bookPath, wa));
  assert.equal(on(wa)('list_payroll_wagetypes').error, 'shadow_unreadable');
  assert.equal(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }).error, 'shadow_unreadable');
});

test('critic 47: the copy before an upgrade holds the bytes of a damaged payroll file as they lie, and names in its log one it cannot read', (t) => {
  const { dir, bookPath, store, wa } = world(t);
  const damaged = Buffer.from('kein Datenbankinhalt, kein Datenbankinhalt, kein Datenbankinhalt');
  fs.writeFileSync(shadowPathOf(bookPath, wa), damaged);
  fs.mkdirSync(shadowPathOf(bookPath, 'ws_zu'));
  const generation = store.db.pragma('user_version', { simple: true }) - 1;
  const raw = new Database(bookPath);
  raw.pragma(`user_version = ${generation}`);
  raw.close();
  const lines = [];
  const made = backupBeforeUpgrade(bookPath, generation, { backupDir: join(dir, 'pre'), env: {}, log: (l) => lines.push(l) });
  assert.equal(made.taken, true);
  const kept = fs.readdirSync(made.dir).filter((f) => f.includes('payroll-shadow'));
  assert.equal(kept.length, 1);
  assert.deepEqual(fs.readFileSync(join(made.dir, kept[0])), damaged);
  assert.match(lines.join('\n'), /ws_zu/);
});

test('critic 48: a change in the LAST row of the payroll audit chain is found too (no later row could betray it)', (t) => {
  const { bookPath, wa, on } = world(t);
  must(on(wa)('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  const db = new Database(shadowPathOf(bookPath, wa));
  t.after(() => db.close());
  assert.equal(verifyShadowAudit(db, wa).ok, true);
  db.exec('DROP TRIGGER payroll_shadow_audit_no_update');
  db.prepare("UPDATE payroll_shadow_audit SET actor = 'x' WHERE rowid = (SELECT MAX(rowid) FROM payroll_shadow_audit)").run();
  assert.equal(verifyShadowAudit(db, wa).ok, false);
});

test('critic 49: a raw copy by a seat with both rights names the old payroll file it could not remove', (t) => {
  const w = world(t);
  const prev = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = w.bookPath;
  t.after(() => (prev === undefined ? delete process.env.TILL_DB_PATH : (process.env.TILL_DB_PATH = prev)));
  const call = w.on(w.wa);
  must(call('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  must(call('env_create', { name: 'dst', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true }));
  const copy = () => must(call('env_copy', { source: 'main', target: 'dst', scope: `mandate:${w.wa}`, sanitize: 'raw', confirmed: true }));
  copy();
  const old = fs.readdirSync(join(w.deps.supportDir, 'environments', 'dst')).find((f) => f.includes('payroll-shadow'));
  patch(t, 'rmSync', (real, p, o) => {
    if (String(p).endsWith(old)) throw Object.assign(new Error('injected: EACCES'), { code: 'EACCES' });
    return real(p, o);
  });
  const res = copy();
  assert.equal(res.shadowCarried, true);
  assert.deepEqual(res.warnings?.map((x) => x.code), ['shadow_not_removed']);
});

test('critic 50: the host tidies when it opens the book (makeApiDeps clears the waiting file of an unknown workspace)', (t) => {
  const { bookPath, store } = world(t);
  store.close();
  const stale = `${shadowPathOf(bookPath, 'ws_alt')}.staging`;
  fs.writeFileSync(stale, 'x');
  const old = new Date(Date.now() - 7 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
  const opened = makeApiDeps(bookPath);
  t.after(() => opened.store.close());
  assert.equal(existsSync(stale), false);
});

test('critic 51: a Lohnausweis Ziffer given as a number is refused or stored as said, never stored as another text (3 is not "3.0")', (t) => {
  const { wa, on } = world(t);
  const res = on(wa)('payroll_wagetype_set', { number: '2200', laZiffer: 3 });
  const row = on(wa)('list_payroll_wagetypes', { number: '2200' }).wagetypes?.[0];
  t.diagnostic(JSON.stringify({ answered: res.wagetype?.laZiffer ?? res.error, stored: row?.laZiffer }));
  if (res.ok) assert.equal(row.laZiffer, '3');
  else assert.deepEqual([res.error, res.field], ['invalid_input', 'laZiffer']);
});

test('critic 52: a restore of a backup that left the payroll file out by the setting never says so too, and tells a seat without hr.sensitive nothing', (t) => {
  const w = world(t);
  const call = w.on(w.wa);
  must(call('payroll_wagetype_set', { number: '1000', name: 'Lohn A' }));
  must(call('settings_set', { key: 'payroll.shadow_in_backup', value: 'never' }));
  const made = must(call('create_backup'));
  const same = { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'r-1' };
  for (const res of [must(call('restore_backup', same)), must(call('restore_backup', same))]) {
    assert.deepEqual([res.shadowCarried, res.warnings?.map((x) => x.code)], [false, ['shadow_not_carried']]);
    assert.equal(existsSync(shadowPathOf(w.bookPath, res.workspaceId)), false);
  }
  must(call('invite_member', { email: 'k.b@muster.example', role: 'viewer' }));
  const roleId = must(call('define_role', { name: 'OhneSensibel', capabilities: CAPABILITIES.map((c) => c.id).filter((c) => c !== 'hr.sensitive') })).roleId;
  fixtureDb(w.store).prepare("UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'studio')").run(roleId, w.wa);
  for (const key2 of ['r-1', 'r-2']) assert.doesNotMatch(JSON.stringify(must(call('restore_backup', { ...same, idempotencyKey: key2 }))), /shadow/);
});

test('critic 53: a workspace that never had a payroll file is backed up and restored without a word about one', (t) => {
  const { wa, on } = world(t);
  const made = must(on(wa)('create_backup'));
  const same = { source: made.artifactRef, newWorkspaceName: 'Kopie', confirmed: true, idempotencyKey: 'r-1' };
  for (const res of [made, must(on(wa)('restore_backup', same)), must(on(wa)('restore_backup', same))]) assert.doesNotMatch(JSON.stringify(res), /shadow/);
});
