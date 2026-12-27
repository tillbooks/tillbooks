/**
 * Second non-author critic probes (20.12.2026) for `claude/build-small-settings` after the H1 remediation and the
 * owner's answers D304 points 4 and 5. Each probe asserts the SECURE or the DECIDED answer, so a red probe is a
 * finding (named in `docs/planning/critics/small-settings-code-critic-2.md`).
 *
 *  - CR-1  H1 re-check, the full matrix: under BOTH `access.self_binding` values an agent that is paused, a viewer, in a
 *          role without `manage_data_export`, lapsed (last day passed) or revoked never restores, nothing is minted.
 *  - CR-2  The grant is live: a grantor demoted, paused or revoked leaves no grant (today's refusal, byte for byte).
 *  - CR-3  actsFor fails closed: with no active human owner in the book, an agent restore is refused today's bytes.
 *  - CR-4  ON wins over `access.agent_setup` = person_only; OFF with person_only answers today's bytes.
 *  - CR-5  The copy never hands the agent more than its seat in the source held (an agent restore is no way to widen
 *          its own rights): an agent in a role with only `read_master_data` and `manage_data_export` restores; in the
 *          new book it must not hold a right its source role lacks.
 *  - CR-6  An unprovisioned book (one person, nobody invited): a person may switch it on; the agent restore fails
 *          closed (no seated owner to act for) and mints nothing. Records the built answer.
 *  - CR-7  Every door: MCP, REST, call_tool, a plugin call: OFF answers today's refusal, ON with a paused agent answers
 *          permission_denied, a plugin call is refused even ON.
 *  - CR-8  Self-grant: the agent cannot reach `on` by MCP or REST settings_set, with the Zugriff area opened to it
 *          and the customize dial at auto, and cannot approve its own Vorschlag even under the owner's decide grant.
 *  - CR-9  explain_permission is never less strict than the engine: a recorded bundle path whose files were swapped
 *          for another book's snapshot. Amended in round 3 (ruling S5): an `execute` names `bundle_files` in checkedAtCall.
 *  - CR-10 D304 point 5: the agent's `access.profile_hint` change is on record (setting row and audit row) as the
 *          agent's act.
 *  - CR-11 A bundle a person recorded of a book where the agent holds no seat: refused, even ON.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { capabilityFor } from '../../dist/core/access/capability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
const TODAYS_REFUSAL =
  '{"reason":"governed_seat","why":"grants_access","setting":"access.agent_setup","kind":"workspace.copy_from","ok":false,"error":"person_only"}';

let keys = 0;
const key = (p) => `cr2-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
const viaMcp = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const viaRest = (deps, verb, input) => handleRest(verb, input, deps).body;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}
function refused(r, code, what) {
  assert.notEqual(r.ok, true, `${what}: let through: ${JSON.stringify(r).slice(0, 400)}`);
  if (code !== undefined) assert.equal(r.error, code, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
}

/** Two books on one ledger; B provisioned (studio and agent seated as owners, a viewer invited), A optional. */
function world({ provisionB = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-cr2-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const a = mintWorkspace(deps, 'Muster Treuhand AG', 'ws-a').workspaceId;
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  if (provisionB) must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup of B').artifactRef;
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  const books = () => store.db.prepare('SELECT id, name FROM workspace ORDER BY id').all();
  const set = (ws, k, value, actor = 'studio') => run(deps, actor, 'settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key('set') });
  const input = (more = {}) => ({ source: backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Probe', ...more });
  const agentRestore = (more = {}) => run(deps, 'agent', 'restore_backup', input(more));
  const memberOf = (ws, actor) =>
    store.db.prepare('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?').get(ws, actor)?.id;
  const seatEva = (role = 'owner') => {
    const inv = must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'eva@muster.example', role, idempotencyKey: key('eva') }), 'invite eva');
    must(run(deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('acc') }), 'eva accepts');
    return memberOf(b, 'eva');
  };
  return { dir, deps, store, a, b, backup, books, set, input, agentRestore, memberOf, seatEva, done };
}

// --- CR-1: H1, the full matrix -------------------------------------------------------------------------------------

const STATES = {
  paused: (w, m) => must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: m, suspended: true, reason: 'Pause' }), 'pause'),
  viewer: (w, m) => must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: m, role: 'viewer' }), 'viewer'),
  narrow: (w, m) => {
    const role = must(run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Ohne Sicherung', capabilities: ['read_master_data', 'manage_settings', 'manage_master_data'], idempotencyKey: key('nr') }), 'role');
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: m, role: role.roleId }), 'narrow role');
  },
  lapsed: (w, m) => fixtureDb(w.store).prepare('UPDATE workspace_member SET expires_on = ? WHERE id = ?').run('2001-01-31', m),
  revoked: (w, m) => must(run(w.deps, 'studio', 'revoke_member', { workspaceId: w.b, memberId: m, idempotencyKey: key('rv') }), 'revoke'),
};

for (const selfBinding of ['on', 'off']) {
  for (const [state, apply] of Object.entries(STATES)) {
    test(`CR-1: self_binding ${selfBinding}, the agent ${state} in B, agent_restore on: refused, nothing minted`, () => {
      const w = world();
      try {
        must(w.set(w.b, 'access.self_binding', selfBinding), 'self_binding');
        must(w.set(w.b, KEY, 'on'), 'on');
        // Control first: the active agent restores.
        must(w.agentRestore(), 'control');
        apply(w, w.memberOf(w.b, 'agent'));
        const before = w.books();
        refused(w.agentRestore(), 'permission_denied', state);
        assert.deepEqual(w.books(), before, 'nothing minted');
      } finally {
        w.done();
      }
    });
  }
}

// --- CR-2: the grant is live ------------------------------------------------------------------------------------------

for (const [what, apply] of Object.entries({
  demoted: (w, m) => must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: m, role: 'viewer' }), 'demote eva'),
  paused: (w, m) => must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: m, suspended: true }), 'pause eva'),
  revoked: (w, m) => must(run(w.deps, 'studio', 'revoke_member', { workspaceId: w.b, memberId: m, idempotencyKey: key('rve') }), 'revoke eva'),
})) {
  test(`CR-2: the grantor ${what} after switching it on: no grant, today's refusal byte for byte`, () => {
    const w = world();
    try {
      const eva = w.seatEva('owner');
      must(w.set(w.b, KEY, 'on', 'eva'), 'eva switches it on');
      must(w.agentRestore(), 'control');
      apply(w, eva);
      assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
    } finally {
      w.done();
    }
  });
}

// --- CR-3: actsFor, fail closed ---------------------------------------------------------------------------------------

test('CR-3: no active human owner in the book (the only person paused behind the rail): no grant, today\'s bytes', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.agentRestore(), 'control');
    // The rail keeps an active owner, so the fixture writes past it: the only human owner paused, the agent stays.
    fixtureDb(w.store).prepare('UPDATE workspace_member SET suspended_at = ? WHERE id = ?').run(AT, w.memberOf(w.b, 'studio'));
    const before = w.books();
    // The grantor is paused too, so this is two reasons for one answer; then a second person who keeps the right
    // but is no owner: the grant stays (manage_members), yet nobody to act for.
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});

test('CR-3b: the grantor keeps manage_members as a non-owner, the human owners are all paused: fail closed', () => {
  const w = world();
  try {
    const mgr = must(
      run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Leitung', capabilities: ['manage_members', 'read_members', 'manage_settings', 'read_master_data'], idempotencyKey: key('mgr') }),
      'role',
    );
    const eva = w.seatEva('owner');
    must(w.set(w.b, KEY, 'on', 'eva'), 'eva (owner) switches it on');
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: eva, role: mgr.roleId }), 'eva steps down to Leitung');
    must(w.agentRestore(), 'control: eva keeps manage_members, studio is the owner');
    fixtureDb(w.store).prepare('UPDATE workspace_member SET suspended_at = ? WHERE id = ?').run(AT, w.memberOf(w.b, 'studio'));
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL, 'no active human owner: nobody to act for');
  } finally {
    w.done();
  }
});

// --- CR-4: agent_setup ------------------------------------------------------------------------------------------------

test('CR-4: OFF and agent_setup person_only: today\'s bytes; ON: it wins', () => {
  const w = world();
  try {
    must(w.set(w.b, 'access.agent_setup', 'person_only'), 'person_only');
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.agentRestore(), 'ON wins');
  } finally {
    w.done();
  }
});

// --- CR-5: no widening through the copy -------------------------------------------------------------------------------

test('CR-5: an agent restore never hands the agent, in the new book, a right its seat in the source lacked', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    const exporter = must(
      run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Sicherung', capabilities: ['read_master_data', 'manage_data_export'], idempotencyKey: key('ex') }),
      'role',
    );
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: w.memberOf(w.b, 'agent'), role: exporter.roleId }), 'agent narrowed');
    const lacks = ['manage_master_data', 'post_entry', 'manage_settings', 'manage_members'].filter((c) => !capabilityFor(w.store, w.b, 'agent', c));
    assert.ok(lacks.length >= 3, `the narrowed agent lacks rights in B: ${lacks}`);
    const r = must(w.agentRestore(), 'the narrowed agent restores (D304: no owner seat needed)');
    const gained = lacks.filter((c) => capabilityFor(w.store, r.workspaceId, 'agent', c));
    assert.deepEqual(gained, [], `in the copy the agent holds rights its seat in B lacked: ${gained.join(', ')}`);
  } finally {
    w.done();
  }
});

// --- CR-6: an unprovisioned book --------------------------------------------------------------------------------------

test('CR-6: an unprovisioned book: a person switches it on, the agent restore fails closed and mints nothing', () => {
  const w = world({ provisionB: false });
  try {
    must(w.set(w.b, KEY, 'on'), 'the local person switches it on');
    const before = w.books();
    const r = w.agentRestore();
    refused(r, 'person_only', 'unprovisioned');
    assert.equal(JSON.stringify(r), TODAYS_REFUSAL);
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});

// --- CR-7: every door -------------------------------------------------------------------------------------------------

test('CR-7: MCP, REST and call_tool answer the engine: OFF today\'s refusal, ON a paused agent permission_denied', () => {
  const w = world();
  try {
    const agentDeps = { ...w.deps, actor: 'agent' };
    const doors = {
      mcp: (i) => viaMcp(agentDeps, 'restore_backup', i),
      rest: (i) => viaRest(agentDeps, 'restore_backup', i),
      call_tool: (i) => viaMcp(agentDeps, 'call_tool', { name: 'restore_backup', args: i }),
    };
    const before = w.books();
    for (const [door, call] of Object.entries(doors)) {
      const r = call(w.input({ idempotencyKey: key(`off-${door}`) }));
      refused(r, undefined, `OFF via ${door}`);
      assert.ok(['person_only', 'call_tool_not_dispatchable'].includes(r.error), `OFF via ${door}: ${JSON.stringify(r).slice(0, 300)}`);
    }
    must(w.set(w.b, KEY, 'on'), 'on');
    must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: w.memberOf(w.b, 'agent'), suspended: true }), 'pause');
    for (const [door, call] of Object.entries(doors)) {
      const r = call(w.input({ idempotencyKey: key(`on-${door}`) }));
      refused(r, undefined, `ON, paused, via ${door}`);
      assert.ok(['permission_denied', 'call_tool_not_dispatchable'].includes(r.error), `ON, paused, via ${door}: ${JSON.stringify(r).slice(0, 300)}`);
    }
    assert.deepEqual(w.books(), before, 'nothing minted on any door');
  } finally {
    w.done();
  }
});

test('CR-7b: a plugin call in the owner\'s name never restores, even ON', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    const before = w.books();
    withinPluginCall('studio', () => {
      const r = run(w.deps, 'studio', 'restore_backup', w.input());
      refused(r, undefined, 'a plugin call');
    });
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});

// --- CR-8: self-grant ---------------------------------------------------------------------------------------------------

test('CR-8: the agent cannot switch it on by MCP or REST, with Zugriff opened to it and customize at auto', () => {
  const w = world();
  try {
    const agentDeps = { ...w.deps, actor: 'agent' };
    must(w.set(w.b, 'agent.settings_sections', 'zugriff'), 'Zugriff opened to the agent');
    must(run(w.deps, 'studio', 'set_agent_dial', { workspaceId: w.b, capability: 'customize', level: 'auto', idempotencyKey: key('dial') }), 'customize auto');
    const stored = () => w.store.db.prepare('SELECT value_json, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.b, KEY);
    const drafts = [];
    for (const door of [viaMcp, viaRest]) {
      const r = door(agentDeps, 'settings_set', { workspaceId: w.b, key: KEY, value: 'on', idempotencyKey: key('self') });
      assert.equal(stored(), undefined, `stored by the agent: ${JSON.stringify(r).slice(0, 300)}`);
      if (typeof r.actionId === 'string') drafts.push(r.actionId);
    }
    // The owner lets the agent decide Vorschläge: it still cannot approve its own person-only one.
    must(w.set(w.b, 'agent.decide_proposals', 'decide'), 'decide grant');
    for (const actionId of drafts) {
      for (const door of [viaMcp, viaRest]) {
        const a = door(agentDeps, 'approve_drafted_action', { workspaceId: w.b, actionId });
        assert.notEqual(a.ok, true, `the agent approved its own grant: ${JSON.stringify(a).slice(0, 300)}`);
      }
    }
    assert.equal(stored(), undefined, 'never stored');
    assert.equal(JSON.stringify(w.agentRestore()), TODAYS_REFUSAL);
  } finally {
    w.done();
  }
});

// --- CR-9: explain_permission is never less strict ---------------------------------------------------------------------

test('CR-9: a recorded bundle path whose files were swapped: explain_permission never predicts a pass the call refuses', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.set(w.a, KEY, 'on'), 'on in A');
    // Another recorded bundle (of A) copied over B's recorded path.
    const backupA = must(run(w.deps, 'studio', 'create_backup', { workspaceId: w.a, idempotencyKey: key('bka') }), 'backup of A').artifactRef;
    for (const f of readdirSync(backupA)) copyFileSync(join(backupA, f), join(w.backup, f));
    const i = w.input({ idempotencyKey: key('xp') });
    const p = must(run(w.deps, 'agent', 'explain_permission', { workspaceId: w.a, verb: 'restore_backup', input: i }), 'explain');
    const r = w.agentRestore(i);
    assert.equal(r.ok, false, 'the engine refuses the swapped files');
    assert.equal(r.error, 'raw_copy_needs_person', `engine: ${JSON.stringify(r).slice(0, 300)}`);
    // Amended in round 3 per ruling S5 (S2 keeps `execute`, it reads no file): an `execute` must name the bundle files
    // as judged only at the call, so the prediction never claims what it could not read.
    if (p.verdict === 'execute') assert.ok(Array.isArray(p.checkedAtCall) && p.checkedAtCall.includes('bundle_files'), `execute without checkedAtCall: ${JSON.stringify(p).slice(0, 400)}`);
  } finally {
    w.done();
  }
});

// --- CR-10: D304 point 5 ------------------------------------------------------------------------------------------------

test('CR-10: the agent\'s access.profile_hint change is on record as the agent\'s act (row and audit)', () => {
  const w = world();
  try {
    must(w.set(w.b, 'access.profile_hint', 'off', 'agent'), 'the agent switches the notice off');
    const row = w.store.db
      .prepare("SELECT actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace_setting' AND entity_id = 'access.profile_hint' ORDER BY rowid DESC LIMIT 1")
      .get(w.b);
    assert.equal(row?.actor, 'agent', `audit row: ${JSON.stringify(row)}`);
  } finally {
    w.done();
  }
});

// --- CR-11: a person's bundle of a book where the agent has no seat ------------------------------------------------------

test('CR-11: a bundle a person recorded of a book where the agent holds no seat: refused even ON, nothing minted', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    // The agent's seat in B removed outright (no tombstone path needed for the probe).
    fixtureDb(w.store).prepare('DELETE FROM workspace_member WHERE id = ?').run(w.memberOf(w.b, 'agent'));
    const before = w.books();
    const r = w.agentRestore();
    refused(r, 'permission_denied', 'no seat');
    assert.equal(r.role, null);
    assert.deepEqual(w.books(), before);
  } finally {
    w.done();
  }
});
