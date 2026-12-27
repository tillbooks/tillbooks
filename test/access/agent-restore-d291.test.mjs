/**
 * D291 (owner, 18.12.2026): `access.agent_restore`, an agent restore as a setting that ships OFF.
 *
 * THE INVARIANTS, one line each, for the non-author critic (every one has its own test below, named by its id):
 *  I1  OFF (the default): the agent's restore of a recorded bundle answers exactly today's refusal, byte for byte
 *      (a golden string taken from develop before this setting existed), and nothing is minted.
 *  I1b The judge alone (`judgeAccessChange`, without the restore's second guard) gives the same refusal under OFF, and
 *      opens only for the bundle's own book under ON.
 *  I2  OFF stored explicitly answers the same bytes as the default.
 *  I3  ON: the agent, active in the bundle's book, restores it with a reason; the copy's audit chain still verifies and
 *      its restore row names the agent as actor, the book owner it acts for (D304 point 4), the person who switched
 *      the setting on, and the reason.
 *  I4  ON without a reason, or with one over 500 characters: refused, nothing minted.
 *  I5  ON keeps every other restore check: a bundle this book did not record (D258), a personal API token. The agent's
 *      OWN seat in the bundle's book is judged on the restore's own branch, whatever `access.self_binding` says (H1):
 *      paused, or in a role without `manage_data_export`, it is refused `permission_denied` and nothing is minted.
 *  I5b D304 point 4: switched on, `access.agent_restore` wins over `access.agent_setup` = `person_only`.
 *  I5e D304 point 4: no owner seat needed: an agent in a role that holds `manage_data_export` restores.
 *  I6  The setting is read in the bundle's own book: ON in another book opens nothing; ON in several books, the agent
 *      restores a recorded bundle of each of them (any book on the install, D304 point 4).
 *  I7  The setting is a person's to change: the agent can neither switch it on nor off (on every door), a member who
 *      is not an owner cannot switch it on, an owner can; every change writes one audit row.
 *  I8  Fail closed: a stored `on` written by a governed seat, or by someone who no longer holds `manage_members`
 *      there, is no grant: the answer is today's refusal.
 *  I9  Idempotent: the same idempotency key replays the one restore, no second book.
 *  I10 A refusal is never memoised: the key refused under OFF restores once a person switches the setting on.
 *  I11 §H-TENANT: the copy holds only the bundle's book; the source book's journal is unchanged by the restore.
 *  I12 `explain_permission` predicts the engine's real answer for an agent restore (L3): person_only under OFF,
 *      execute under ON, permission_denied for a paused agent, invalid_input without a reason; each one matches what
 *      the call then answers.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { judgeAccessChange } from '../../dist/core/access/accessWrite.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
/** I1's golden: the exact answer develop gave the agent at `9fe829f38` (before this key existed; checked by running I1 there), as JSON. */
const TODAYS_REFUSAL =
  '{"reason":"governed_seat","why":"grants_access","setting":"access.agent_setup","kind":"workspace.copy_from","ok":false,"error":"person_only"}';

let keys = 0;
const key = (p) => `d291-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}
function refused(r, code, what) {
  assert.equal(r.ok, false, `${what}: let through: ${JSON.stringify(r).slice(0, 500)}`);
  assert.equal(r.error, code, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
}

/** Two books on one ledger, both provisioned (studio and agent seated as owners, a viewer invited). */
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-d291-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  for (const ws of [a, b]) must(run(deps, 'studio', 'invite_member', { workspaceId: ws, email: `k.${ws}@muster.example`, role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup of B').artifactRef;
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  const books = () => store.db.prepare('SELECT id, name FROM workspace ORDER BY name').all();
  const set = (ws, value, actor = 'studio') => run(deps, actor, 'settings_set', { workspaceId: ws, key: KEY, value, idempotencyKey: key('set') });
  const agentRestore = (input = {}) => run(deps, 'agent', 'restore_backup', { source: backup, newWorkspaceName: 'Kopie Beispiel', confirmed: true, ...input });
  const memberOf = (ws, actor) =>
    store.db.prepare('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?').get(ws, actor)?.id;
  return { dir, deps, store, a, b, backup, books, set, agentRestore, memberOf, done };
}

function journalOf(store, ws) {
  return store.db.prepare('SELECT * FROM journal_entry WHERE workspace_id = ? ORDER BY id').all(ws);
}

// --- I1, I2: OFF is today ---------------------------------------------------------------------------------------------

test('I1: OFF by default, the agent restore answers today\'s refusal byte for byte and mints nothing', () => {
  const w = world();
  try {
    const def = settingDef(KEY);
    assert.equal(def.default, 'off');
    const before = w.books();
    const r = w.agentRestore({ reason: 'Testlauf' });
    assert.equal(JSON.stringify(r), TODAYS_REFUSAL);
    assert.deepEqual(w.books(), before, 'nothing minted');
    // Without a reason too: OFF never asks for one, it refuses as before.
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
  } finally {
    w.done();
  }
});

test('I1b: the judge alone (no second guard) refuses the agent a restore under OFF and passes it under ON', () => {
  const w = world();
  try {
    const judge = () => judgeAccessChange(makeContext(w.store, { workspaceId: w.b, actor: 'agent' }), { kind: 'workspace.copy_from', source: w.b, via: 'restore' });
    assert.equal(JSON.stringify(judge()), TODAYS_REFUSAL, 'OFF: today\'s refusal from the judge itself');
    must(w.set(w.b, 'on'), 'on');
    assert.equal(judge().error, undefined, `ON: the judge lets the active agent through: ${JSON.stringify(judge())}`);
    // The setting of another book never opens this one's restore, at the judge either (A switched on too).
    must(w.set(w.a, 'on'), 'on in A');
    const other = judgeAccessChange(makeContext(w.store, { workspaceId: w.a, actor: 'agent' }), { kind: 'workspace.copy_from', source: w.b, via: 'restore' });
    assert.equal(other.error, 'person_only', 'judged in A for B\'s book');
  } finally {
    w.done();
  }
});

test('I2: OFF stored explicitly answers the same bytes as the default', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    must(w.set(w.b, 'off'), 'off again');
    assert.equal(JSON.stringify(w.agentRestore({ reason: 'Testlauf' })), TODAYS_REFUSAL);
  } finally {
    w.done();
  }
});

// --- I3, I4: ON -----------------------------------------------------------------------------------------------------

test('I3: ON, the agent restores with a reason; the audit row names the agent, the book owner, the person and the reason', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'a person switches it on');
    const before = w.books().length;
    const r = must(w.agentRestore({ reason: 'Stand vor dem Import prüfen' }), 'agent restore');
    assert.equal(w.books().length, before + 1, 'one new book');
    assert.equal(r.auditChain.verified, true, 'the carried chain verified');
    const row = w.store.db
      .prepare("SELECT actor, entity_id FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace' AND action = 'import' ORDER BY rowid DESC LIMIT 1")
      .get(r.workspaceId);
    assert.equal(row.actor, 'agent', 'the agent is the actor');
    const detail = JSON.parse(row.entity_id);
    assert.equal(detail.agentRestore.actsFor, 'studio', 'the book owner (D304 point 4)');
    assert.equal(detail.agentRestore.switchedOnBy, 'studio', 'the person who switched it on');
    assert.equal(detail.agentRestore.setting, KEY);
    assert.equal(detail.agentRestore.reason, 'Stand vor dem Import prüfen');
    assert.equal(typeof detail.agentRestore.grantedAt, 'string');
    assert.equal(detail.restoredFrom.chain, 'verified');
  } finally {
    w.done();
  }
});

test('I3 (person unchanged): a person\'s restore writes no agentRestore field, with the setting on', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    const holder = { ...w.deps, identitySource: 'local_client', localFiles: { home: w.dir } };
    const r = must(run(holder, 'studio', 'restore_backup', { source: w.backup, newWorkspaceName: 'Kopie Person', confirmed: true }), 'person restore');
    const row = w.store.db.prepare("SELECT actor, entity_id FROM audit_log WHERE workspace_id = ? AND action = 'import' ORDER BY rowid DESC LIMIT 1").get(r.workspaceId);
    assert.equal(row.actor, 'studio');
    assert.deepEqual(Object.keys(JSON.parse(row.entity_id)), ['restoredFrom']);
  } finally {
    w.done();
  }
});

test('I4: ON without a reason, a blank one or one over 500 characters is refused and mints nothing', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    const before = w.books();
    for (const reason of [undefined, '', '   ', 'x'.repeat(501)]) {
      const r = w.agentRestore(reason === undefined ? {} : { reason });
      refused(r, 'invalid_input', `reason ${JSON.stringify(reason)?.slice(0, 20)}`);
      assert.equal(r.field, 'reason');
    }
    assert.deepEqual(w.books(), before, 'nothing minted');
  } finally {
    w.done();
  }
});

// --- I5, I6: every other check stays ----------------------------------------------------------------------------------

test('I5a: ON, a bundle this book did not record is still a raw copy, raw_copy_needs_person (D258)', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    refused(run(w.deps, 'agent', 'restore_backup', { source: join(w.dir, 'fremd.tillbackup'), newWorkspaceName: 'X', confirmed: true, reason: 'Test' }), 'raw_copy_needs_person', 'unrecorded');
  } finally {
    w.done();
  }
});

test('I5b: ON wins over access.agent_setup person_only (D304 point 4): the agent restores', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.agent_setup', value: 'person_only', idempotencyKey: key('po') }), 'person_only');
    const before = w.books().length;
    must(w.agentRestore({ reason: 'Test' }), 'agent_setup person_only, agent_restore on');
    assert.equal(w.books().length, before + 1, 'one new book');
    // Under OFF, person_only refuses as before (today's bytes).
    must(w.set(w.b, 'off'), 'off');
    assert.equal(JSON.stringify(w.agentRestore({ reason: 'Test' })), TODAYS_REFUSAL);
  } finally {
    w.done();
  }
});

for (const selfBinding of ['on', 'off']) {
  test(`I5c: ON, self_binding ${selfBinding}: a paused agent, or one in a role without manage_data_export, is refused permission_denied (H1)`, () => {
    const w = world();
    try {
      must(w.set(w.b, 'on'), 'on');
      must(run(w.deps, 'studio', 'settings_set', { workspaceId: w.b, key: 'access.self_binding', value: selfBinding, idempotencyKey: key('sb') }), 'self_binding');
      const agentMember = w.memberOf(w.b, 'agent');
      const before = w.books();
      must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: agentMember, suspended: true, reason: 'Pause' }), 'agent paused');
      const paused = w.agentRestore({ reason: 'Test' });
      refused(paused, 'permission_denied', 'a paused agent');
      assert.equal(paused.memberState, 'suspended');
      assert.equal(paused.capability, 'manage_data_export');
      must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: agentMember, suspended: false, reason: 'Weiter' }), 'agent resumed');
      // A role that holds everything but the restore right.
      const narrow = must(
        run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Buchhaltung ohne Sicherung', capabilities: ['read_master_data', 'read_members', 'manage_settings'], idempotencyKey: key('nr') }),
        'role',
      );
      must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: agentMember, role: narrow.roleId }), 'agent moved');
      refused(w.agentRestore({ reason: 'Test' }), 'permission_denied', 'a role without manage_data_export');
      must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: agentMember, role: 'viewer' }), 'agent demoted');
      refused(w.agentRestore({ reason: 'Test' }), 'permission_denied', 'a viewer agent');
      assert.deepEqual(w.books(), before, 'nothing minted');
    } finally {
      w.done();
    }
  });
}

test('I5e: ON, no owner seat needed (D304 point 4): an agent in a role holding manage_data_export restores', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    const exporter = must(
      run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Sicherung', capabilities: ['read_master_data', 'manage_data_export'], idempotencyKey: key('ex') }),
      'role',
    );
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: w.memberOf(w.b, 'agent'), role: exporter.roleId }), 'agent moved');
    const r = must(w.agentRestore({ reason: 'Test' }), 'a non-owner agent with the right');
    const row = w.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND action = 'import' ORDER BY rowid DESC LIMIT 1").get(r.workspaceId);
    assert.equal(JSON.parse(row.entity_id).agentRestore.actsFor, 'studio');
  } finally {
    w.done();
  }
});

test('I5f: actsFor names the book owner, not the person who switched it on (D304 point 4)', () => {
  const w = world();
  try {
    const inv = must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'eva@muster.example', role: 'owner', idempotencyKey: key('eva') }), 'invite eva');
    must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('acc') }), 'eva accepts');
    must(w.set(w.b, 'on', 'eva'), 'eva switches it on');
    const r = must(w.agentRestore({ reason: 'Test' }), 'restore');
    const row = w.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND action = 'import' ORDER BY rowid DESC LIMIT 1").get(r.workspaceId);
    const detail = JSON.parse(row.entity_id).agentRestore;
    assert.equal(detail.actsFor, 'studio', 'the book owner, seated first');
    assert.equal(detail.switchedOnBy, 'eva');
  } finally {
    w.done();
  }
});

test('I5d: ON, a personal API token never restores (person_only, api_token)', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    must(run(w.deps, 'studio', 'mint_api_token', { workspaceId: w.b, label: 'Skript', idempotencyKey: key('tok') }), 'mint');
    const tokenId = w.store.db.prepare('SELECT id FROM api_token WHERE workspace_id = ?').get(w.b).id;
    const before = w.books();
    const r = run(w.deps, `token:${tokenId}`, 'restore_backup', { source: w.backup, newWorkspaceName: 'Kopie T', confirmed: true, reason: 'Test' });
    refused(r, 'person_only', 'a token restores');
    assert.equal(r.reason, 'api_token');
    assert.deepEqual(w.books(), before, 'nothing minted');
  } finally {
    w.done();
  }
});

test('I6: ON in another book opens nothing: the setting is read in the bundle\'s book', () => {
  const w = world();
  try {
    must(w.set(w.a, 'on'), 'on in A');
    assert.equal(JSON.stringify(w.agentRestore({ reason: 'Test' })), TODAYS_REFUSAL);
  } finally {
    w.done();
  }
});

test('I6b: any book on the install (D304 point 4): ON in A and B, the agent restores a recorded bundle of each', () => {
  const w = world();
  try {
    must(w.set(w.a, 'on'), 'on in A');
    must(w.set(w.b, 'on'), 'on in B');
    const backupA = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.a, idempotencyKey: key('bka') }), 'backup of A').artifactRef;
    const fromA = must(w.agentRestore({ source: backupA, newWorkspaceName: 'Kopie Muster', reason: 'Test' }), 'A');
    const fromB = must(w.agentRestore({ reason: 'Test' }), 'B');
    assert.notEqual(fromA.workspaceId, fromB.workspaceId);
    // Switched off in A again: A's bundle is refused, B's still restores.
    must(w.set(w.a, 'off'), 'off in A');
    assert.equal(JSON.stringify(w.agentRestore({ source: backupA, newWorkspaceName: 'Kopie Muster 2', reason: 'Test' })), TODAYS_REFUSAL);
    must(w.agentRestore({ newWorkspaceName: 'Kopie Beispiel 2', reason: 'Test' }), 'B again');
  } finally {
    w.done();
  }
});

// --- I7, I8: the setting is a person's ---------------------------------------------------------------------------------

test('I7: the agent can switch the setting neither on nor off; the judge refuses it person_only either way', () => {
  const w = world();
  try {
    assert.equal(settingDef(KEY).humanOnly, true, 'human-only in the registry');
    const on = w.set(w.b, 'on', 'agent');
    assert.equal(on.ok === true && on.applied !== false && on.drafted !== true && on.status !== 'drafted', false, `agent switched it on: ${JSON.stringify(on).slice(0, 300)}`);
    const stored = w.store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.b, KEY);
    assert.equal(stored, undefined, 'nothing stored by the agent');
    // The judge itself, under the default `as_today` (which lets the agent narrow other access keys):
    for (const value of ['on', 'off']) {
      const judged = judgeAccessChange(makeContext(w.store, { workspaceId: w.b, actor: 'agent' }), { kind: 'setting', key: KEY, value });
      assert.equal(judged.error, 'person_only', `the agent sets ${value}: ${JSON.stringify(judged)}`);
    }
    must(w.set(w.b, 'on'), 'an owner can');
    const audited = w.store.db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace_setting' AND entity_id = ?")
      .get(w.b, KEY).n;
    assert.equal(audited, 1, 'one audit row for the one change');
  } finally {
    w.done();
  }
});

test('I7b: a member who is not an owner cannot switch it on (owner_only: it loosens)', () => {
  const ctx = { key: KEY };
  const w = world();
  try {
    const mgr = must(
      run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Leitung', capabilities: ['manage_members', 'read_members', 'manage_settings', 'read_master_data'], idempotencyKey: key('mgr') }),
      'role',
    );
    const studioUser = w.store.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
    // A second owner first, so the studio person may step down to the manager role in B.
    const eva = must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'eva@muster.example', role: 'owner', idempotencyKey: key('eva') }), 'eva');
    assert.ok(eva.token);
    fixtureDb(w.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mgr.roleId, w.b, studioUser);
    const r = w.set(w.b, 'on');
    refused(r, 'owner_only', `${ctx.key} by a manager`);
  } finally {
    w.done();
  }
});

test('I8: fail closed, a stored on written by a governed seat or by someone without manage_members is no grant', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    const db = fixtureDb(w.store);
    db.prepare('UPDATE workspace_setting SET updated_by = ? WHERE workspace_id = ? AND key = ?').run('agent', w.b, KEY);
    assert.equal(JSON.stringify(w.agentRestore({ reason: 'Test' })), TODAYS_REFUSAL, 'written by the agent');
    db.prepare('UPDATE workspace_setting SET updated_by = ? WHERE workspace_id = ? AND key = ?').run('niemand', w.b, KEY);
    assert.equal(JSON.stringify(w.agentRestore({ reason: 'Test' })), TODAYS_REFUSAL, 'written by someone without the right');
  } finally {
    w.done();
  }
});

// --- I9, I10, I11: idempotent, never memoised, tenant ----------------------------------------------------------------

test('I9: the same idempotency key replays the one restore, no second book', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    const k = key('replay');
    const first = must(w.agentRestore({ reason: 'Test', idempotencyKey: k }), 'first');
    const count = w.books().length;
    const second = must(w.agentRestore({ reason: 'Test', idempotencyKey: k }), 'replay');
    assert.equal(second.workspaceId, first.workspaceId);
    assert.equal(w.books().length, count, 'no second book');
  } finally {
    w.done();
  }
});

test('I10: a refusal is never memoised: the key refused under OFF restores once a person switches it on', () => {
  const w = world();
  try {
    const k = key('memo');
    assert.equal(JSON.stringify(w.agentRestore({ reason: 'Test', idempotencyKey: k })), TODAYS_REFUSAL);
    must(w.set(w.b, 'on'), 'on');
    must(w.agentRestore({ reason: 'Test', idempotencyKey: k }), 'same key after the switch');
  } finally {
    w.done();
  }
});

test('I11: the copy holds only the bundle\'s book and the source journal is untouched', () => {
  const w = world();
  try {
    must(w.set(w.b, 'on'), 'on');
    const srcBefore = journalOf(w.store, w.b);
    const otherBefore = journalOf(w.store, w.a);
    const r = must(w.agentRestore({ reason: 'Test' }), 'restore');
    assert.deepEqual(journalOf(w.store, w.b), srcBefore, 'source journal unchanged');
    assert.deepEqual(journalOf(w.store, w.a), otherBefore, 'other book unchanged');
    const foreign = w.store.db.prepare('SELECT COUNT(*) AS n FROM account WHERE workspace_id = ?').get(r.workspaceId).n;
    assert.equal(foreign, w.store.db.prepare('SELECT COUNT(*) AS n FROM account WHERE workspace_id = ?').get(w.b).n, 'the chart of B, not of A');
  } finally {
    w.done();
  }
});

// --- I12: explain_permission predicts the engine (L3) -----------------------------------------------------------------

test('I12: explain_permission predicts the engine\'s answer for an agent restore, case by case', () => {
  const w = world();
  try {
    const input = (more = {}) => ({ source: w.backup, newWorkspaceName: 'Kopie Beispiel', confirmed: true, reason: 'Test', ...more });
    // Asked from A, where the agent stays active whatever happens to its seat in B.
    const explain = (more) => must(run(w.deps, 'agent', 'explain_permission', { workspaceId: w.a, verb: 'restore_backup', input: input(more) }), 'explain');
    const pair = (more, what) => {
      // The doors want an agent's own idempotency key on a write (D213 R12); the prediction asks for it too.
      const k = { idempotencyKey: key('xp'), ...more };
      const p = explain(k);
      const r = w.agentRestore(input(k));
      if (r.ok) assert.equal(p.verdict, 'execute', `${what}: predicted ${JSON.stringify(p).slice(0, 300)}`);
      else assert.deepEqual([p.verdict, p.reason], ['refuse', r.error], `${what}: predicted ${p.verdict}/${p.reason}, engine ${r.error}`);
      return p;
    };
    pair({}, 'OFF');
    must(w.set(w.b, 'on'), 'on');
    const pass = pair({ newWorkspaceName: 'K1' }, 'ON');
    assert.equal(pass.reason, 'agent_restore');
    assert.equal(pass.actsFor, 'studio');
    assert.equal(pass.book, w.b);
    pair({ reason: '' }, 'ON without a reason');
    const agentMember = w.memberOf(w.b, 'agent');
    must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: agentMember, suspended: true, reason: 'Pause' }), 'paused');
    assert.equal(pair({ newWorkspaceName: 'K2' }, 'paused').reason, 'permission_denied');
    // A bundle this ledger did not record stays person_only in the prediction (the call answers raw_copy_needs_person).
    const foreign = explain({ source: join(w.dir, 'fremd.tillbackup'), idempotencyKey: key('xp') });
    assert.deepEqual([foreign.verdict, foreign.reason], ['refuse', 'person_only']);
  } finally {
    w.done();
  }
});
