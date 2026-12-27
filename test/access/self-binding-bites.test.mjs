/**
 * The one Selbstbindungs-Riegel, unit 2 (`docs/ux/verwaltung-build-plan.md`, «Der eine Selbstbindungs-Riegel», §5):
 * the bite tests 1 to 12, 7b, 7c and 7d END TO END. Every refusal is driven through BOTH doors, the MCP tool call
 * (`callTool`) and the REST twin (`handleRest`), with the verbs' own names and payloads, so a door that skipped
 * `applyAccessChange` fails here. Each test title names the escape it closes.
 *
 * Every person except the local `studio` owner is a served member (`member:<user_id>`), so "who" is a person and
 * never a transport. Fixtures are synthetic (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { withAccessGate } from '../../dist/core/access/accessGate.js';
import { judgeAccessChange } from '../../dist/core/access/accessWrite.js';
import { NOT_AUTOMATABLE } from '../../dist/core/automation/denylist.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { makeContext } from '../../dist/core/context.js';
import { BUILTIN_ROLE_DEFAULTS } from '../../dist/core/access/capabilities.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace, AT } from '../api/support.mjs';

// --- The two doors ---------------------------------------------------------------------------------------------

const viaMcp = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const viaRest = (deps, verb, input) => handleRest(verb, input, deps).body;

/** The call is refused with `error` on the MCP door AND on the REST twin; `check` reads each answer. */
function refusedOnBoth(deps, verb, input, error, check) {
  for (const [door, r] of [['mcp', viaMcp(deps, verb, input)], ['rest', viaRest(deps, verb, input)]]) {
    assert.equal(r.ok, false, `${verb} via ${door} passed: ${JSON.stringify(r)}`);
    assert.equal(r.error, error, `${verb} via ${door}: ${JSON.stringify(r)}`);
    check?.(r, door);
  }
}

/** The call passes on the door named (a passing write is not repeated on the other door). */
function passes(deps, verb, input, door = 'mcp') {
  const r = door === 'mcp' ? viaMcp(deps, verb, input) : viaRest(deps, verb, input);
  assert.equal(r.ok, true, `${verb} via ${door}: ${JSON.stringify(r)}`);
  return r;
}

// --- Books and people ------------------------------------------------------------------------------------------

const as = (deps, who) => (who === 'studio' ? { ...deps, actor: 'studio' } : { ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });

let keys = 0;
const key = (p) => `${p}-${++keys}`;

/** Invite `email` as `role` from `by` (default the studio owner) and accept it served. */
function seat(deps, workspaceId, email, role, extra = {}, by = 'studio') {
  const inv = passes(as(deps, by), 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv'), ...extra });
  const id = resolveServedActor(deps.store, email);
  passes({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token });
  const after = resolveServedActor(deps.store, email);
  return { memberId: inv.memberId, userId: inv.userId, actor: after.actor, subject: after.subject, email };
}

/** A provisioned book: studio and agent owners, a role `mgr` (manage_members + read_members), one viewer. */
function book(name = 'Muster AG') {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const role = passes(as(deps, 'studio'), 'define_role', { workspaceId, name: 'Manager', capabilities: ['manage_members', 'read_members'], idempotencyKey: key('role') });
  seat(deps, workspaceId, 'leser@muster.example', 'viewer');
  return { deps, workspaceId, mgr: role.roleId };
}

function set(deps, workspaceId, settingKey, value) {
  passes(as(deps, 'studio'), 'settings_set', { workspaceId, key: settingKey, value, idempotencyKey: key('set') });
}

const memberRow = (deps, memberId) => deps.store.db.prepare('SELECT role, expires_on, suspended_at FROM workspace_member WHERE id = ?').get(memberId);
const studioMemberId = (deps, workspaceId) =>
  deps.store.db.prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'studio'").get(workspaceId).id;

// --- 1. The twin role ------------------------------------------------------------------------------------------

test('bite 1 (escape: a twin of her own role without its block): define, self-assign and invite are refused', () => {
  const { deps, workspaceId, mgr } = book();
  set(deps, workspaceId, 'access.action_rights', 'on');
  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  // The block sits on revoke_member so M can still reach the invite door (a block on invite_member would stop (c)
  // at the action-rights door before the judge ever saw it).
  passes(as(deps, 'studio'), 'set_role_action_rights', { workspaceId, roleId: mgr, blocked: ['revoke_member'], idempotencyKey: key('blk') });
  const m = seat(deps, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  const asM = as(deps, m);
  // (a) the twin of mgr without the block.
  refusedOnBoth(asM, 'define_role', { workspaceId, name: 'Zwilling', capabilities: ['manage_members', 'read_members'], idempotencyKey: 'twin-a' }, 'grant_exceeds_own_rights', (r) =>
    assert.deepEqual(r.blocks, ['revoke_member']),
  );
  // (b) an owner-made twin; M assigns it to herself.
  const twin = passes(as(deps, 'studio'), 'define_role', { workspaceId, name: 'Zwilling', capabilities: ['manage_members', 'read_members'], idempotencyKey: key('twin') });
  refusedOnBoth(asM, 'set_role', { workspaceId, memberId: m.memberId, role: twin.roleId }, 'self_bound');
  // (c) she invites a stranger into the twin.
  refusedOnBoth(asM, 'invite_member', { workspaceId, email: 'x@muster.example', role: twin.roleId, expiresOn: '2999-06-30', idempotencyKey: 'twin-c' }, 'grant_exceeds_own_rights', (r) =>
    assert.deepEqual(r.blocks, ['revoke_member']),
  );
  assert.equal(memberRow(deps, m.memberId).role, mgr);
});

// --- 2. The second identity ------------------------------------------------------------------------------------

test('bite 2 (escape: a second identity outlives her last day): open-ended and later invites, a stale accept, a cleared date and her own address are refused', () => {
  const { deps, workspaceId, mgr } = book();
  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  const m = seat(deps, workspaceId, 'm@muster.example', mgr, { expiresOn: '2026-12-31' });
  const asM = as(deps, m);
  // (a) no last day, then one after hers.
  refusedOnBoth(asM, 'invite_member', { workspaceId, email: 'm2@muster.example', role: mgr, idempotencyKey: 'b2-a1' }, 'grant_exceeds_own_rights', (r) => assert.equal(r.lastDay, '2026-12-31'));
  refusedOnBoth(asM, 'invite_member', { workspaceId, email: 'm2@muster.example', role: mgr, expiresOn: '2027-01-15', idempotencyKey: 'b2-a2' }, 'grant_exceeds_own_rights');
  // (b) within her last day, accepted after the owner paused her: the invite has outgrown its inviter.
  const inv = passes(asM, 'invite_member', { workspaceId, email: 'm2@muster.example', role: mgr, expiresOn: '2026-12-31', idempotencyKey: 'b2-b' });
  passes(as(deps, 'studio'), 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: true, idempotencyKey: key('pause') });
  const id = resolveServedActor(deps.store, 'm2@muster.example');
  refusedOnBoth({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }, 'invite_outgrown');
  passes(as(deps, 'studio'), 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: false, idempotencyKey: key('lift') });
  // (c) m2 (her second identity, with its own last day) clears a last day M set on someone she invited. (M's own last
  // day was set by the owner, so clearing it meets the owner's bound first: bite 7.)
  const k = seat(deps, workspaceId, 'k@muster.example', mgr, { expiresOn: '2026-12-31' }, m);
  const m2 = seat(deps, workspaceId, 'm.zwei@muster.example', mgr, { expiresOn: '2026-12-31' });
  refusedOnBoth(as(deps, m2), 'set_member_expiry', { workspaceId, memberId: k.memberId, expiresOn: null }, 'grant_exceeds_own_rights', (r) => assert.equal(r.lastDay, '2026-12-31'));
  refusedOnBoth(as(deps, m2), 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null }, 'owner_only');
  // (d) M invites her own address.
  // Her own address is her own seat: refused before the judge (already_member), the judge's clause 1 behind it.
  refusedOnBoth(asM, 'invite_member', { workspaceId, email: 'M@muster.example', role: mgr, expiresOn: '2026-12-31', idempotencyKey: 'b2-d' }, 'already_member');
  assert.equal(memberRow(deps, m.memberId).expires_on, '2026-12-31');
});

// --- 3. Clearing her own last day ------------------------------------------------------------------------------

test('bite 3 (escape: a manager clears her own last day or revokes herself; the agent drafts it for her)', () => {
  const { deps, workspaceId } = book();
  // A manager who may also approve the agent's Vorschläge.
  const role = passes(as(deps, 'studio'), 'define_role', { workspaceId, name: 'Leitung', capabilities: ['manage_members', 'read_members', 'manage_agent_dial'], idempotencyKey: key('lead') });
  const m = seat(deps, workspaceId, 'm@muster.example', role.roleId, { expiresOn: '2999-12-31' });
  const asM = as(deps, m);
  refusedOnBoth(asM, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null }, 'self_bound');
  refusedOnBoth(asM, 'revoke_member', { workspaceId, memberId: m.memberId }, 'self_bound');
  // (c) the agent drafts (a) through the transport, and M approves it: the approval replays as M, who is self_bound.
  const drafted = viaRest({ ...deps, actor: 'agent' }, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  refusedOnBoth(asM, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }, 'self_bound');
  // The agent seat reaching the writer directly (no dial in between) is refused person_only (step 2).
  assert.equal(getAction('set_member_expiry').run({ ...deps, actor: 'agent' }, { workspaceId, memberId: m.memberId, expiresOn: null }).error, 'person_only');
  assert.equal(memberRow(deps, m.memberId).expires_on, '2999-12-31');
  // With self_binding off: today's behaviour.
  set(deps, workspaceId, 'access.self_binding', 'off');
  passes(asM, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null }, 'rest');
});

// --- 4. Pausing an owner ---------------------------------------------------------------------------------------

test('bite 4 (escape: a manager pauses an owner, or the agent seat counts as the anchor)', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const studioId = studioMemberId(deps, workspaceId);
  refusedOnBoth(as(deps, m), 'set_member_suspended', { workspaceId, memberId: studioId, suspended: true }, 'owner_only');
  set(deps, workspaceId, 'access.self_binding', 'off');
  set(deps, workspaceId, 'access.anchor_requires_human', true);
  refusedOnBoth(as(deps, m), 'set_member_suspended', { workspaceId, memberId: studioId, suspended: true }, 'last_owner', (r) => assert.equal(r.humanAnchor, true));
  set(deps, workspaceId, 'access.anchor_requires_human', false);
  passes(as(deps, m), 'set_member_suspended', { workspaceId, memberId: studioId, suspended: true });
});

// --- 5. The agent seat as the only anchor ----------------------------------------------------------------------

test('bite 5 (escape: the one human owner strands the book on the agent seat)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  seat(deps, workspaceId, 'leser@muster.example', 'viewer');
  set(deps, workspaceId, 'access.anchor_requires_human', true);
  const studioId = studioMemberId(deps, workspaceId);
  const asO = as(deps, 'studio');
  for (const [verb, input] of [
    ['set_role', { workspaceId, memberId: studioId, role: 'bookkeeper' }],
    ['set_member_suspended', { workspaceId, memberId: studioId, suspended: true }],
    ['set_member_expiry', { workspaceId, memberId: studioId, expiresOn: '2999-01-01' }],
    ['revoke_member', { workspaceId, memberId: studioId }],
  ]) {
    refusedOnBoth(asO, verb, input, 'last_owner', (r) => assert.equal(r.humanAnchor, true));
  }
  // (e) the default: today's count, the agent anchors.
  set(deps, workspaceId, 'access.anchor_requires_human', false);
  passes(asO, 'set_member_expiry', { workspaceId, memberId: studioId, expiresOn: '2999-01-01' });
});

// --- 6. own_role with every setting off ------------------------------------------------------------------------

test('bite 6 (escape: none, D172: with every key off a manager may change her own role\'s blocks; with self_binding on she may not)', () => {
  const { deps, workspaceId, mgr } = book();
  set(deps, workspaceId, 'access.self_binding', 'off');
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  passes(as(deps, 'studio'), 'set_role_action_rights', { workspaceId, roleId: mgr, blocked: ['revoke_member'], idempotencyKey: key('blk') });
  passes(as(deps, m), 'set_role_action_rights', { workspaceId, roleId: mgr, blocked: [], idempotencyKey: key('own') });
  set(deps, workspaceId, 'access.self_binding', 'on');
  refusedOnBoth(as(deps, m), 'set_role_action_rights', { workspaceId, roleId: mgr, blocked: ['revoke_member'], idempotencyKey: 'b6-on' }, 'self_bound');
});

// --- 7. A second identity undoes an owner ----------------------------------------------------------------------

function sevenBook() {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const m2 = seat(deps, workspaceId, 'm.zwei@muster.example', mgr);
  return { deps, workspaceId, mgr, m, m2, asO: as(deps, 'studio'), asM2: as(deps, m2) };
}

test('bite 7 (escape: a second identity undoes an owner\'s demote, last day, pause and revoke)', () => {
  const { deps, workspaceId, mgr, m, asO, asM2 } = sevenBook();
  const ownerBound = (r) => assert.equal(r.boundBy, 'studio');
  passes(asO, 'set_role', { workspaceId, memberId: m.memberId, role: 'viewer' });
  refusedOnBoth(asM2, 'set_role', { workspaceId, memberId: m.memberId, role: mgr }, 'owner_only', (r) => { ownerBound(r); assert.equal(r.dimension, 'role_cap'); });
  passes(asO, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2026-12-31' });
  refusedOnBoth(asM2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null }, 'owner_only', (r) => { ownerBound(r); assert.equal(r.dimension, 'last_day'); });
  passes(asO, 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: true });
  refusedOnBoth(asM2, 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: false }, 'owner_only', (r) => { ownerBound(r); assert.equal(r.dimension, 'paused'); });
  passes(asO, 'revoke_member', { workspaceId, memberId: m.memberId });
  refusedOnBoth(asM2, 'invite_member', { workspaceId, email: m.email, role: mgr, idempotencyKey: 'b7-iv' }, 'owner_only', (r) => assert.equal(r.dimension, 'revocation'));
  // With self_binding off, today's behaviour: the re-invite passes.
  set(deps, workspaceId, 'access.self_binding', 'off');
  passes(asM2, 'invite_member', { workspaceId, email: m.email, role: mgr, idempotencyKey: key('b7-off') }, 'rest');
});

test('bite 7b (escape: narrow first, then raise past the owner\'s bound)', () => {
  const { deps, workspaceId, mgr, m, asO, asM2 } = sevenBook();
  passes(asO, 'set_role', { workspaceId, memberId: m.memberId, role: 'bookkeeper' });
  passes(asO, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2026-12-31' });
  passes(asO, 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: true });
  // (i) role: narrow passes, the raise past the bound fails, back to the bound passes.
  passes(asM2, 'set_role', { workspaceId, memberId: m.memberId, role: 'viewer' });
  refusedOnBoth(asM2, 'set_role', { workspaceId, memberId: m.memberId, role: mgr }, 'owner_only', (r) => assert.equal(r.dimension, 'role_cap'));
  passes(asM2, 'set_role', { workspaceId, memberId: m.memberId, role: 'bookkeeper' }, 'rest');
  // (ii) last day.
  passes(asM2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2026-12-15' });
  refusedOnBoth(asM2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null }, 'owner_only', (r) => assert.equal(r.dimension, 'last_day'));
  refusedOnBoth(asM2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2027-01-15' }, 'owner_only', (r) => assert.equal(r.dimension, 'last_day'));
  passes(asM2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2026-12-31' }, 'rest');
  // (iii) pause.
  refusedOnBoth(asM2, 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: false }, 'owner_only', (r) => assert.equal(r.dimension, 'paused'));
  // (iv) m2 revokes M, then invites her back with no last day: the bound is keyed by person and survived.
  passes(asM2, 'revoke_member', { workspaceId, memberId: m.memberId });
  refusedOnBoth(asM2, 'invite_member', { workspaceId, email: m.email, role: mgr, idempotencyKey: 'b7b-iv' }, 'owner_only');
  // (v) m2 widens a role a bounded person holds.
  const k = seat(deps, workspaceId, 'k@muster.example', 'bookkeeper');
  passes(asO, 'set_role', { workspaceId, memberId: k.memberId, role: 'viewer' });
  passes(asO, 'set_role', { workspaceId, memberId: k.memberId, role: 'bookkeeper' });
  const widened = [...new Set([...BUILTIN_ROLE_DEFAULTS.get('bookkeeper'), 'manage_members'])];
  refusedOnBoth(asM2, 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: widened, idempotencyKey: 'b7b-v' }, 'owner_only', (r) => assert.equal(r.dimension, 'role_cap'));
  // The bound table refuses a write with only the access gate open.
  assert.throws(
    () => withAccessGate(deps.store, 'access_change', () => deps.store.db.prepare("UPDATE member_owner_bound SET bound = 'owner' WHERE workspace_id = ?").run(workspaceId)),
    /owner_bound_gate_closed/,
  );
});

test('bite 7c (escape: a demoted owner is raised back by a manager or her own second identity)', () => {
  const { deps, workspaceId, mgr } = book();
  const o1 = seat(deps, workspaceId, 'o1@muster.example', 'owner');
  const o2 = seat(deps, workspaceId, 'o2@muster.example', 'owner');
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const m2 = seat(deps, workspaceId, 'o1.zweit@muster.example', mgr);
  passes(as(deps, o2), 'set_role', { workspaceId, memberId: o1.memberId, role: 'viewer' });
  passes(as(deps, o2), 'set_member_expiry', { workspaceId, memberId: o1.memberId, expiresOn: '2999-12-31' });
  passes(as(deps, o2), 'set_member_suspended', { workspaceId, memberId: o1.memberId, suspended: true });
  for (const who of [m, m2]) {
    refusedOnBoth(as(deps, who), 'set_role', { workspaceId, memberId: o1.memberId, role: mgr }, 'owner_only', (r) => assert.equal(r.boundBy, o2.actor));
    refusedOnBoth(as(deps, who), 'set_member_expiry', { workspaceId, memberId: o1.memberId, expiresOn: null }, 'owner_only', (r) => assert.equal(r.dimension, 'last_day'));
    refusedOnBoth(as(deps, who), 'set_member_suspended', { workspaceId, memberId: o1.memberId, suspended: false }, 'owner_only', (r) => assert.equal(r.dimension, 'paused'));
  }
});

test('bite 7d (escape: a manager restores a role the owner narrowed, or unblocks it)', () => {
  const { deps, workspaceId, mgr } = book();
  set(deps, workspaceId, 'access.action_rights', 'on');
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  seat(deps, workspaceId, 'k@muster.example', 'bookkeeper');
  const full = [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')];
  const narrowed = full.filter((c) => c !== 'post');
  passes(as(deps, 'studio'), 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: narrowed, idempotencyKey: key('narrow') });
  refusedOnBoth(as(deps, m), 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: full, idempotencyKey: 'b7d-r' }, 'owner_only', (r) => assert.equal(r.dimension, 'role'));
  passes(as(deps, 'studio'), 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: ['release_payment_batch'], idempotencyKey: key('blk') });
  refusedOnBoth(as(deps, m), 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: [], idempotencyKey: 'b7d-u' }, 'owner_only', (r) => assert.equal(r.dimension, 'role'));
  passes(as(deps, m), 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: narrowed.slice(0, -1), idempotencyKey: key('further') });
  passes(as(deps, m), 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: narrowed, idempotencyKey: key('back') }, 'rest');
});

// --- 8. Raw writes (the database half lives in self-binding.test.mjs; here: through a verb door) -----------------

test('bite 8 (escape: a raw write past the judge): the access tables refuse a write with the gate closed', () => {
  const { deps, workspaceId } = book();
  assert.throws(() => deps.store.db.prepare("UPDATE workspace_member SET role = 'owner' WHERE workspace_id = ?").run(workspaceId), /access_gate_closed/);
  assert.throws(
    () => deps.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'access.self_binding', '\"off\"', 'x', 'x')").run(workspaceId),
    /access_gate_closed/,
  );
});

// --- 9. Rule, retry, plugin ------------------------------------------------------------------------------------

test('bite 9 (escape: a stored rule, its retry or a plugin acts on access in an owner\'s name)', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  // A rule stored past the save-time denylist (an old row), naming set_member_expiry, created by the owner.
  const created = passes(as(deps, 'studio'), 'create_automation_rule', {
    workspaceId,
    name: 'alte Regel',
    trigger: { event: 'contact.created' },
    action: { tool: 'contacts_tag', inputTemplate: { contactId: 'x', segments: ['a'] } },
    idempotencyKey: key('rule'),
  });
  deps.store.db
    .prepare('UPDATE automation_rule SET action_tool = ?, action_input = ? WHERE workspace_id = ? AND id = ?')
    .run('set_member_expiry', JSON.stringify({ memberId: m.memberId, expiresOn: null }), workspaceId, created.rule.ruleId);
  // The fire-time denylist stops the rule first (action_not_automatable). The scope behind it (`withinAutomationFire`)
  // is the layer that holds when a denylist entry is missing, so the rule and retry legs run with the entry taken out
  // and must still be refused, now `person_only` by the judge (critic V: these legs used to stop at the denylist).
  const denied = NOT_AUTOMATABLE.has('set_member_expiry');
  NOT_AUTOMATABLE.delete('set_member_expiry');
  try {
    passes(as(deps, 'studio'), 'create_contact', { workspaceId, partyRole: 'customer', name: 'Auslöser AG', idempotencyKey: key('c') });
    const run = deps.store.db.prepare("SELECT id, status, error_code FROM automation_run WHERE workspace_id = ? AND action_tool = 'set_member_expiry'").get(workspaceId);
    assert.equal(run.status, 'failed');
    assert.equal(run.error_code, 'person_only', 'the rule reached the judge inside withinAutomationFire');
    // The retry of a stuck row.
    for (const door of [viaMcp, viaRest]) {
      deps.store.db.prepare("UPDATE automation_run SET status = 'running', error_code = NULL WHERE id = ?").run(run.id);
      const r = door(as(deps, 'studio'), 'retry_automation_run', { workspaceId, runId: run.id });
      const settled = deps.store.db.prepare('SELECT error_code FROM automation_run WHERE id = ?').get(run.id);
      assert.ok(r.error === 'person_only' || settled.error_code === 'person_only', `the retry reached the judge: ${JSON.stringify(r)} ${JSON.stringify(settled)}`);
    }
  } finally {
    if (denied) NOT_AUTOMATABLE.add('set_member_expiry');
  }
  assert.equal(NOT_AUTOMATABLE.has('set_member_expiry'), denied, 'the denylist is restored');
  // A plugin calling in the owner's name.
  // Through a door the dial turns it into a Vorschlag (the plugin is a governed seat); reaching the writer directly
  // inside the plugin scope it is refused person_only, although the owner in person would pass.
  withinPluginCall('studio', () => {
    for (const door of [viaMcp, viaRest]) {
      const r = door(as(deps, 'studio'), 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null });
      assert.equal(r.drafted, true, JSON.stringify(r));
    }
    const direct = getAction('set_member_expiry').run(as(deps, 'studio'), { workspaceId, memberId: m.memberId, expiresOn: null });
    assert.equal(direct.error, 'person_only', JSON.stringify(direct));
  });
  assert.equal(memberRow(deps, m.memberId).expires_on, '2999-12-31');
  // The owner in person passes.
  passes(as(deps, 'studio'), 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: null });
});

// --- 10. Copying the book --------------------------------------------------------------------------------------

test('bite 10 (escape: a manager copies the whole book out: env copy, copy env, Testmandant, restore)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-bite10-'));
  try {
    const { deps: base, workspaceId } = book();
    const deps = { ...base, backupDir: join(dir, 'backups') };
    const copier = passes(as(deps, 'studio'), 'define_role', {
      workspaceId,
      name: 'Kopierer',
      capabilities: ['manage_members', 'read_members', 'landscape.manage', 'landscape.retain_secrets', 'manage_import', 'manage_data_export'],
      idempotencyKey: key('copier'),
    });
    // The landscape is host-scoped (a served member never reaches it), so the copier is a LOCAL member: a second
    // person on this computer, bound by accepting locally.
    const inv = passes(as(deps, 'studio'), 'invite_member', { workspaceId, email: 'kopierer@muster.example', role: copier.roleId, idempotencyKey: key('kop') });
    const asM0 = { ...deps, actor: 'kopierer' };
    passes(asM0, 'accept_invite', { token: inv.token });
    // Clause 5 re-cut: the copier judges the books it reads from the SOURCE ledger, so `main` must be this book's own
    // file (a byte image of the session's store) and the landscape a temp one, never the machine's default paths.
    const mainFile = join(dir, 'main.db');
    writeFileSync(mainFile, deps.store.db.serialize());
    const prevDb = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = mainFile;
    t.after(() => {
      if (prevDb === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = prevDb;
    });
    const asM = { ...asM0, supportDir: join(dir, 'support') };
    refusedOnBoth(asM, 'env_copy', { workspaceId, source: 'main', target: 'test', sanitize: 'pseudonymize' }, 'owner_only', (r) => assert.equal(r.source, workspaceId));
    refusedOnBoth(asM, 'env_create', { workspaceId, name: 'kopie', policy: 'copy', source: 'main', tierRank: 50, sanitize: 'pseudonymize' }, 'owner_only'); // the copier judges (re-cut: no verb-level fail-fast before input checks)
    const plan = passes(as(deps, 'studio'), 'migration_create_plan', { workspaceId, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: key('plan') });
    refusedOnBoth(asM, 'migration_create_testmandant', { workspaceId, planId: plan.planId, idempotencyKey: 'b10-t' }, 'owner_only');
    const bkp = passes(as(deps, 'studio'), 'create_backup', { workspaceId, idempotencyKey: key('bk') });
    refusedOnBoth(asM, 'restore_backup', { source: bkp.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true }, 'owner_only');
    // (e) a backup from another install: its book is not here, so nothing names an owner to ask (today).
    const other = new SqliteStore({ clock: fixedClock(AT) });
    const g = sequenceIdGen();
    const od = { store: other, clock: fixedClock(AT), ids: { next: (p) => `x${g.next(p)}` }, actor: 'studio', backupDir: join(dir, 'other') };
    const ows = getAction('create_workspace').run(od, { name: 'Fremd AG', idempotencyKey: 'ows' });
    const obkp = getAction('create_backup').run(od, { workspaceId: ows.workspaceId, idempotencyKey: 'obk' });
    assert.equal(obkp.ok, true, JSON.stringify(obkp));
    const foreign = viaMcp(as(deps, 'studio'), 'restore_backup', { source: obkp.artifactRef, newWorkspaceName: 'Fremd Kopie AG', confirmed: true });
    assert.notEqual(foreign.error, 'owner_only', JSON.stringify(foreign));
    // The owner passes the judge on all of them (the landscape itself may still answer its own refusals).
    for (const [verb, input] of [
      ['env_copy', { workspaceId, source: 'main', target: 'test', sanitize: 'pseudonymize' }],
      ['migration_create_testmandant', { workspaceId, planId: plan.planId, idempotencyKey: key('t') }],
      ['restore_backup', { source: bkp.artifactRef, newWorkspaceName: 'Eigene Kopie AG', confirmed: true }],
    ]) {
      const r = viaMcp(as(deps, 'studio'), verb, input);
      assert.notEqual(r.error, 'owner_only', `${verb}: ${JSON.stringify(r)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 11. Accept judged in the right book, no rebind ------------------------------------------------------------

test('bite 11 (escape: an accept judged in the wrong book, or a rebind of a bound identity)', () => {
  const { deps, workspaceId: a, mgr } = book();
  const { workspaceId: b } = mintWorkspace(deps, 'Zweite AG', 'ws-b');
  const m = seat(deps, a, 'm@muster.example', mgr);
  seat(deps, b, 'm@muster.example', 'owner');
  const inv = passes(as(deps, m), 'invite_member', { workspaceId: a, email: 'x@muster.example', role: 'viewer', idempotencyKey: key('x') });
  passes(as(deps, 'studio'), 'set_member_suspended', { workspaceId: a, memberId: m.memberId, suspended: true });
  const x = resolveServedActor(deps.store, 'x@muster.example');
  // The session sits in B (where M is owner); the accept is judged in the invite's book, A.
  refusedOnBoth({ ...deps, actor: x.actor, subject: x.subject, identitySource: x.identitySource }, 'accept_invite', { token: inv.token, workspaceId: b }, 'invite_outgrown');
  // (b) a user row already bound to another actor is never rebound.
  const inv2 = passes(as(deps, 'studio'), 'invite_member', { workspaceId: a, email: 'y@muster.example', role: 'viewer', idempotencyKey: key('y') });
  withAccessGate(deps.store, 'test_fixture', () => deps.store.db.prepare("UPDATE user SET actor_id = 'alice' WHERE email = 'y@muster.example'").run());
  refusedOnBoth({ ...deps, actor: 'mallory' }, 'accept_invite', { token: inv2.token }, 'actor_rebind');
  assert.equal(deps.store.db.prepare("SELECT actor_id FROM user WHERE email = 'y@muster.example'").get().actor_id, 'alice');
});

// --- 12. Served identity on an unprovisioned book --------------------------------------------------------------

test('bite 12 (escape: a served caller writes access on an unprovisioned book)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const served = { ...deps, actor: 'member:nobody', subject: 'nobody@muster.example', identitySource: 'served_subject' };
  // A guard test (plan §5, 12): the capability gate refuses first today (permission_denied, no role); the judge's step 1
  // answers not_a_member behind it (self-binding.test.mjs, "steps 1 and 3").
  refusedOnBoth(served, 'invite_member', { workspaceId, email: 'p@muster.example', role: 'viewer', idempotencyKey: 'b12' }, 'permission_denied');
  refusedOnBoth(served, 'define_role', { workspaceId, name: 'R', capabilities: ['read_books'], idempotencyKey: 'b12-r' }, 'permission_denied');
  // The local file holder passes (today).
  passes(as(deps, 'studio'), 'invite_member', { workspaceId, email: 'p@muster.example', role: 'viewer', idempotencyKey: key('b12') });
});

// --- Security review (18.12.2026): a governed seat on an unprovisioned book ---------------------------------------

test('bite 13 (escape: a governed seat writes access on an UNPROVISIONED book, where step 1 passed every local caller)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const agent = { ...deps, actor: 'agent' };
  // Nothing is seated yet: the agent's direct writes are refused person_only before step 1, for every change kind.
  // set_role at the judge: the verb finds no member to change on a book with none (member_not_found, before the judge),
  // so the escape is the judge's own answer for the change, which the old order passed as branch 'unprovisioned'.
  const judged = judgeAccessChange(makeContext(deps.store, { workspaceId, actor: 'agent', ids: deps.ids, clock: deps.clock }), { kind: 'member.role', memberId: 'member_x', role: 'owner' });
  assert.equal(judged.error, 'person_only', JSON.stringify(judged));
  // An invite grants, so it is a person's under either value of access.agent_setup (D278: defining a role is today's
  // behaviour under the default and is proven in the agent_setup tests below).
  const r = getAction('invite_member').run(agent, { workspaceId, email: 'p@muster.example', role: 'owner', idempotencyKey: 'b13-i' });
  assert.equal(r.error, 'person_only', JSON.stringify(r));
  assert.equal(r.why, 'grants_access', JSON.stringify(r));
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ?').get(workspaceId).n, 0, 'nothing seated');
  // The file holder in person still provisions the book (today, D50), which seats the D13 actors.
  passes(as(deps, 'studio'), 'invite_member', { workspaceId, email: 'p@muster.example', role: 'viewer', idempotencyKey: key('b13') });
});

// --- Critic V (18.12.2026): three guards no suite killed -------------------------------------------------------------

test('bite 14 (escape: a manager revokes the OWNER\'s API token): refused owner_only under self_binding', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const minted = passes(as(deps, 'studio'), 'mint_api_token', { workspaceId, label: 'Owner laptop', idempotencyKey: key('tok') });
  const tokenId = minted.tokenId ?? minted.token?.id ?? minted.id;
  assert.ok(typeof tokenId === 'string', JSON.stringify(minted));
  refusedOnBoth(as(deps, m), 'revoke_api_token', { tokenId, workspaceId }, 'owner_only', (r) => assert.equal(r.reason, 'target_is_owner'));
  assert.equal(deps.store.db.prepare('SELECT revoked_at FROM api_token WHERE workspace_id = ? AND id = ?').get(workspaceId, tokenId).revoked_at, null);
  // Her own token she may revoke (the guard is about the owner's, not every token).
  const own = passes(as(deps, m), 'mint_api_token', { workspaceId, label: 'M laptop', idempotencyKey: key('mt') });
  passes(as(deps, m), 'revoke_api_token', { tokenId: own.tokenId ?? own.token?.id ?? own.id, workspaceId });
});

test('bite 15 (escape: a governed identity accepts an owner\'s invite): a kind=agent accepter is refused person_only', () => {
  const { deps, workspaceId } = book();
  const inv = passes(as(deps, 'studio'), 'invite_member', { workspaceId, email: 'bot@muster.example', role: 'viewer', idempotencyKey: key('bot') });
  const id = resolveServedActor(deps.store, 'bot@muster.example');
  fixtureDb(deps.store).prepare("UPDATE user SET kind = 'agent', actor_id = ? WHERE email = 'bot@muster.example'").run(id.actor);
  refusedOnBoth({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }, 'person_only');
  assert.equal(deps.store.db.prepare('SELECT accepted_at FROM invite WHERE workspace_id = ? AND token = ?').get(workspaceId, inv.token).accepted_at, null);
});

test('bite 16 (escape: an owner-role invite a non-owner made while self_binding was off is accepted once it is on)', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  set(deps, workspaceId, 'access.self_binding', 'off');
  const inv = passes(as(deps, m), 'invite_member', { workspaceId, email: 'neu@muster.example', role: 'owner', idempotencyKey: key('own') });
  set(deps, workspaceId, 'access.self_binding', 'on');
  const id = resolveServedActor(deps.store, 'neu@muster.example');
  refusedOnBoth({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }, 'owner_only', (r) =>
    assert.equal(r.reason, 'grants_owner'),
  );
});

// --- D278 «no prison» (critic V): access.agent_setup -----------------------------------------------------------------

const AGENT_SETUP = 'access.agent_setup';
const agentOf = (deps) => ({ ...deps, actor: 'agent' });
/** The agent seat reaching the writer itself (a door at dial ask would draft the call before the judge sees it). */
function agentRuns(deps, verb, input) {
  const r = getAction(verb).run(agentOf(deps), input);
  assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
  assert.notEqual(r.drafted, true, `${verb} was drafted, not run: ${JSON.stringify(r)}`);
  return r;
}
function agentRefused(deps, verb, input, why) {
  const r = getAction(verb).run(agentOf(deps), input);
  assert.equal(r.error, 'person_only', `${verb}: ${JSON.stringify(r)}`);
  assert.equal(r.why, why, `${verb}: ${JSON.stringify(r)}`);
  assert.equal(r.setting, AGENT_SETUP, JSON.stringify(r));
}

test('agent_setup as_today (default): the agent seat defines a role, narrows a member and a role, pauses, revokes, and creates a Testmandant on a fresh book', () => {
  const deps = freshDeps();
  const { workspaceId: fresh } = mintWorkspace(deps, 'Frisch AG', 'ws-fresh');
  assert.equal(getAction('settings_get').run(as(deps, 'studio'), { workspaceId: fresh, key: AGENT_SETUP }).setting.value, 'as_today');
  // A fresh book: the agent defines a role and creates a Testmandant (today's behaviour), never an invite.
  agentRuns(deps, 'define_role', { workspaceId: fresh, name: 'Leser plus', capabilities: ['read_books'], idempotencyKey: key('ad') });
  const plan = passes(as(deps, 'studio'), 'migration_create_plan', { workspaceId: fresh, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: key('pl') });
  agentRuns(deps, 'migration_create_testmandant', { workspaceId: fresh, planId: plan.planId, idempotencyKey: key('tm') });
  // A provisioned book: the agent seat is an owner seat (D13), so its narrowing acts pass.
  const { deps: d2, workspaceId, mgr } = book();
  const m = seat(d2, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  agentRuns(d2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2998-12-31' });
  const smaller = passes(as(d2, 'studio'), 'define_role', { workspaceId, name: 'Nur lesen', capabilities: ['read_members'], idempotencyKey: key('sm') });
  agentRuns(d2, 'set_role', { workspaceId, memberId: m.memberId, role: smaller.roleId });
  agentRuns(d2, 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: true });
  const narrowed = [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')].filter((c) => c !== 'post');
  agentRuns(d2, 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: narrowed, idempotencyKey: key('nb') });
  agentRuns(d2, 'revoke_member', { workspaceId, memberId: m.memberId });
  assert.equal(memberRow(d2, m.memberId), undefined, 'the agent revoked the member');
  // Granting, widening and loosening stay a person's: the refusal names why and the setting.
  const n = seat(d2, workspaceId, 'n@muster.example', 'viewer', { expiresOn: '2999-12-31' });
  agentRefused(d2, 'invite_member', { workspaceId, email: 'neu@muster.example', role: 'viewer', idempotencyKey: 'as-inv' }, 'grants_access');
  agentRefused(d2, 'set_role', { workspaceId, memberId: n.memberId, role: 'bookkeeper' }, 'grants_access');
  agentRefused(d2, 'set_member_expiry', { workspaceId, memberId: n.memberId, expiresOn: null }, 'grants_access');
  passes(as(d2, 'studio'), 'set_member_suspended', { workspaceId, memberId: n.memberId, suspended: true });
  agentRefused(d2, 'set_member_suspended', { workspaceId, memberId: n.memberId, suspended: false }, 'grants_access');
  agentRefused(d2, 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')], idempotencyKey: 'as-wide' }, 'grants_access');
  assert.equal(memberRow(d2, n.memberId).expires_on, '2999-12-31');
  const loosen = getAction('settings_set').run(agentOf(d2), { workspaceId, key: 'access.self_binding', value: 'off', idempotencyKey: 'as-loose' });
  assert.equal(loosen.ok === true && loosen.drafted !== true, false, JSON.stringify(loosen));
  // The setting itself is a person's.
  const flip = getAction('settings_set').run(agentOf(d2), { workspaceId, key: AGENT_SETUP, value: 'person_only', idempotencyKey: 'as-self' });
  assert.equal(flip.ok === true && flip.drafted !== true, false, JSON.stringify(flip));
  assert.equal(getAction('settings_get').run(as(d2, 'studio'), { workspaceId, key: AGENT_SETUP }).setting.value, 'as_today');
});

test('agent_setup person_only (the team, gruppe and grossbetrieb profiles): every access change of the agent seat is a person\'s, the refusal names the setting', () => {
  const deps = freshDeps();
  const { workspaceId: fresh } = mintWorkspace(deps, 'Frisch AG', 'ws-fresh');
  set(deps, fresh, AGENT_SETUP, 'person_only');
  const plan = passes(as(deps, 'studio'), 'migration_create_plan', { workspaceId: fresh, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: key('pl') });
  agentRefused(deps, 'define_role', { workspaceId: fresh, name: 'Leser plus', capabilities: ['read_books'], idempotencyKey: 'po-d' }, 'agent_setup');
  agentRefused(deps, 'migration_create_testmandant', { workspaceId: fresh, planId: plan.planId, idempotencyKey: 'po-t' }, 'agent_setup');
  const { deps: d2, workspaceId, mgr } = book();
  set(d2, workspaceId, AGENT_SETUP, 'person_only');
  const m = seat(d2, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  agentRefused(d2, 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2998-12-31' }, 'agent_setup');
  agentRefused(d2, 'set_member_suspended', { workspaceId, memberId: m.memberId, suspended: true }, 'agent_setup');
  agentRefused(d2, 'revoke_member', { workspaceId, memberId: m.memberId }, 'agent_setup');
  agentRefused(d2, 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')].filter((c) => c !== 'post'), idempotencyKey: 'po-n' }, 'agent_setup');
  assert.equal(memberRow(d2, m.memberId).expires_on, '2999-12-31');
  // A manager (not an owner) may not loosen it back: only an owner loosens an access rule.
  const mgrSeat = seat(d2, workspaceId, 'leitung@muster.example', mgr);
  refusedOnBoth(as(d2, mgrSeat), 'settings_set', { workspaceId, key: AGENT_SETUP, value: 'as_today', idempotencyKey: 'po-loose' }, 'owner_only');
  // The owner in person may.
  set(d2, workspaceId, AGENT_SETUP, 'as_today');
});

test('bite 17 (escape: the agent seat removes the human owner under access.agent_setup): refused under both values', () => {
  for (const value of ['as_today', 'person_only']) {
    const { deps, workspaceId } = book();
    set(deps, workspaceId, AGENT_SETUP, value);
    const studioMember = deps.store.db
      .prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'studio'")
      .get(workspaceId).id;
    for (const [verb, input] of [
      ['revoke_member', { workspaceId, memberId: studioMember }],
      ['set_member_suspended', { workspaceId, memberId: studioMember, suspended: true }],
      ['set_member_expiry', { workspaceId, memberId: studioMember, expiresOn: '2027-01-01' }],
      ['set_role', { workspaceId, memberId: studioMember, role: 'viewer' }],
    ]) {
      const r = getAction(verb).run(agentOf(deps), input);
      assert.equal(r.error, 'person_only', `${value} ${verb}: ${JSON.stringify(r)}`);
      assert.equal(r.why, 'target_is_owner', `${value} ${verb}: ${JSON.stringify(r)}`);
    }
    assert.deepEqual(memberRow(deps, studioMember), { role: 'owner', expires_on: null, suspended_at: null }, `${value}: the human owner is untouched`);
  }
});

test('bite 18 (escape: an agent act recorded as the owner\'s word): a manager undoes the agent\'s narrowing, never the owner\'s', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const byAgent = seat(deps, workspaceId, 'a@muster.example', 'viewer');
  const byOwner = seat(deps, workspaceId, 'o@muster.example', 'viewer');
  agentRuns(deps, 'set_member_expiry', { workspaceId, memberId: byAgent.memberId, expiresOn: '2998-12-31' });
  passes(as(deps, 'studio'), 'set_member_expiry', { workspaceId, memberId: byOwner.memberId, expiresOn: '2998-12-31' });
  const bounds = (userId) => deps.store.db.prepare('SELECT COUNT(*) AS n FROM member_owner_bound WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId).n;
  assert.equal(bounds(byAgent.userId), 0, 'the agent wrote no owner bound');
  assert.equal(bounds(byOwner.userId), 1, 'the owner did');
  passes(as(deps, m), 'set_member_expiry', { workspaceId, memberId: byAgent.memberId, expiresOn: null });
  refusedOnBoth(as(deps, m), 'set_member_expiry', { workspaceId, memberId: byOwner.memberId, expiresOn: null }, 'owner_only');
  // An agent's revoke leaves a non-owner's tombstone, so the manager may invite the person back.
  agentRuns(deps, 'revoke_member', { workspaceId, memberId: byAgent.memberId });
  const tomb = deps.store.db.prepare('SELECT revoked_by_was_owner AS o FROM member_revocation WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC').get(workspaceId, byAgent.userId);
  assert.equal(tomb.o, 0);
  passes(as(deps, m), 'invite_member', { workspaceId, email: 'a@muster.example', role: 'viewer', idempotencyKey: key('back') });
});
