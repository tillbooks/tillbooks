/**
 * D278 / D281, the Verwaltung build (branch claude/build-verwaltung-1712): the five slices of
 * `docs/ux/verwaltung-build-plan.md`, driven through the SAME `action.run` the transports call.
 *
 *  V1 pause and last day (US-M01.13, US-A24.39): a paused or lapsed member holds nothing, her token with her; the last
 *     active owner can be neither; lifting restores.
 *  V2 explain (US-A24.43): what a member may do and from where, and the reverse lookup; «zuletzt aktiv».
 *  V3 the grant ceiling (US-A24.19): off by default; own_rights stops a manager handing out more than she holds.
 *  V4 the segregation pairs (US-A24.54): off by default; warn names, refuse refuses; owner never conflicts.
 *  V5 action blocks (D281 layer 2): off by default; on, a role's block refuses the action at the one door.
 *
 * And the D278 acceptance that binds them all: a book that switched nothing behaves as before.
 * Dates are compared with the wall clock (as API tokens are), so "past" is 2020 and "future" is 2999.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

// Verwaltung unit 2: the local agent seat is governed and never writes access on a provisioned book (person_only); the
// local owner here is the studio seat, the file holder in person.
const localOwnerDeps = () => ({ ...freshDeps(), actor: 'studio' });

const call = (deps, name, input) => getAction(name).run(deps, input);
const studio = (deps) => ({ ...deps, actor: 'studio' });

function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** A provisioned book (studio and agent seated as owners) with ANNA accepted as `role`. */
function bookWith(role = 'bookkeeper', extra = {}) {
  const deps = localOwnerDeps();
  const { workspaceId } = mintWorkspace(deps);
  const inv = call(deps, 'invite_member', { workspaceId, email: 'anna@muster.example', role, idempotencyKey: 'inv-anna', ...extra });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const acc = call(served(deps, 'anna@muster.example'), 'accept_invite', { token: inv.token });
  assert.equal(acc.ok, true, JSON.stringify(acc));
  return { deps, workspaceId, anna: () => served(deps, 'anna@muster.example'), annaId: inv.memberId };
}

function set(deps, workspaceId, key, value) {
  const r = call(studio(deps), 'settings_set', { workspaceId, key, value, idempotencyKey: `set-${key}-${String(value)}` });
  assert.equal(r.ok, true, `${key}: ${JSON.stringify(r)}`);
}

// --- V1 ----------------------------------------------------------------------------------------------------------

test('V1: a paused member holds nothing from her next call, whoami says paused, and lifting restores her role', () => {
  const { deps, workspaceId, anna, annaId } = bookWith('bookkeeper');
  assert.equal(call(anna(), 'list_journal', { workspaceId }).ok, true, 'before: she reads the journal');

  const paused = call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true, reason: 'längere Abwesenheit' });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  const read = call(anna(), 'list_journal', { workspaceId });
  assert.equal(read.ok, false);
  assert.equal(read.error, 'permission_denied');
  assert.equal(read.memberState, 'suspended');
  const me = call(anna(), 'whoami', { workspaceId });
  assert.equal(me.suspended, true);
  assert.deepEqual(me.capabilities, []);
  const row = call(deps, 'list_members', { workspaceId }).members.find((m) => m.memberId === annaId);
  assert.equal(row.status, 'suspended');
  assert.equal(row.suspendReason, 'längere Abwesenheit');
  assert.equal(row.role, 'bookkeeper', 'the role stays');

  const again = call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true });
  assert.equal(again.changed, false, 'absolute: the same state writes nothing');

  assert.equal(call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: false }).ok, true);
  assert.equal(call(anna(), 'list_journal', { workspaceId }).ok, true, 'lifted: she reads again');
  const audited = deps.store.db
    .prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action IN ('suspend', 'unsuspend') ORDER BY rowid")
    .all(workspaceId, annaId)
    .map((r) => r.action);
  assert.deepEqual(audited, ['suspend', 'unsuspend']);
});

test('V1: the reason is never required (D287 point 6)', () => {
  const { deps, workspaceId, annaId } = bookWith('bookkeeper');
  const r = call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('V1: a paused member cannot mint, and a token she minted stops with her', () => {
  const { deps, workspaceId, anna, annaId } = bookWith('bookkeeper');
  const minted = call(anna(), 'mint_api_token', { workspaceId, label: 'Skript', idempotencyKey: 'tok-1' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const tokenSeat = { ...deps, actor: `token:${minted.id}` };
  assert.equal(call(tokenSeat, 'list_journal', { workspaceId }).ok, true);
  call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true });
  assert.equal(call(tokenSeat, 'list_journal', { workspaceId }).error, 'permission_denied');
  assert.equal(call(anna(), 'mint_api_token', { workspaceId, label: 'Zweites', idempotencyKey: 'tok-2' }).error, 'not_a_member');
});

test('V1: the last active owner can be neither paused nor dated; with a second owner she can', () => {
  const deps = localOwnerDeps();
  const { workspaceId } = mintWorkspace(deps);
  call(deps, 'invite_member', { workspaceId, email: 'x@muster.example', role: 'viewer', idempotencyKey: 'prov' });
  const owners = call(deps, 'list_members', { workspaceId }).members.filter((m) => m.role === 'owner');
  assert.equal(owners.length, 2, 'studio and agent seated as owners (D50)');
  // The caller is the Studio seat (the agent seat never writes access, person_only); the agent's seat is paused first.
  const first = owners.find((m) => m.actorId === 'agent');
  const second = owners.find((m) => m.actorId === 'studio');
  assert.equal(call(deps, 'set_member_suspended', { workspaceId, memberId: first.memberId, suspended: true }).ok, true);
  const last = call(deps, 'set_member_suspended', { workspaceId, memberId: second.memberId, suspended: true });
  assert.equal(last.error, 'last_owner', 'the paused one no longer counts as an active owner');
  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: second.memberId, expiresOn: '2999-12-31' }).error, 'last_owner');
  assert.equal(call(deps, 'revoke_member', { workspaceId, memberId: second.memberId }).error, 'last_owner');
  assert.equal(call(deps, 'set_role', { workspaceId, memberId: second.memberId, role: 'viewer' }).error, 'last_owner');
});

test('V1: a membership past its last day holds nothing; a later day restores it; null is open-ended', () => {
  const { deps, workspaceId, anna, annaId } = bookWith('viewer', { expiresOn: '2999-12-31' });
  let row = call(deps, 'list_members', { workspaceId }).members.find((m) => m.memberId === annaId);
  assert.equal(row.expiresOn, '2999-12-31');
  assert.equal(row.status, 'active');
  assert.equal(call(anna(), 'list_journal', { workspaceId }).ok, true);

  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: annaId, expiresOn: '2020-03-31' }).ok, true);
  const read = call(anna(), 'list_journal', { workspaceId });
  assert.equal(read.error, 'permission_denied');
  assert.equal(read.memberState, 'expired');
  assert.equal(call(anna(), 'whoami', { workspaceId }).expired, true);
  row = call(deps, 'list_members', { workspaceId }).members.find((m) => m.memberId === annaId);
  assert.equal(row.status, 'expired');

  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: annaId, expiresOn: null }).ok, true);
  assert.equal(call(anna(), 'list_journal', { workspaceId }).ok, true);
  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: annaId, expiresOn: '2027-02-31' }).error, 'invalid_input');
});

test('V1: §H-TENANT, a pause in one book leaves the same person untouched in another', () => {
  const { deps, workspaceId, anna, annaId } = bookWith('bookkeeper');
  const other = call(deps, 'create_workspace', { name: 'Zweite AG', idempotencyKey: 'ws-2' }).workspaceId;
  const inv = call(deps, 'invite_member', { workspaceId: other, email: 'anna@muster.example', role: 'bookkeeper', idempotencyKey: 'inv-2' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true });
  const foreign = call(deps, 'set_member_suspended', { workspaceId: other, memberId: annaId, suspended: false });
  assert.equal(foreign.error, 'member_not_found', 'a member id of book A is not addressable through book B');
  assert.equal(call(anna(), 'list_journal', { workspaceId }).error, 'permission_denied');
});

// --- V2 ----------------------------------------------------------------------------------------------------------

test('V2: explain names each right with its role as source, and the reverse lookup names the holders', () => {
  const { deps, workspaceId, anna, annaId } = bookWith('viewer');
  const mine = call(deps, 'explain_member_access', { workspaceId, memberId: annaId });
  assert.equal(mine.ok, true, JSON.stringify(mine));
  assert.equal(mine.holds, true);
  assert.ok(mine.capabilities.some((c) => c.capability === 'read_books' && c.source.kind === 'role' && c.source.roleId === 'viewer'));
  assert.ok(!mine.capabilities.some((c) => c.capability === 'post'), 'a viewer does not post');

  const posters = call(deps, 'explain_member_access', { workspaceId, capability: 'post' });
  assert.ok(posters.holders.every((h) => h.role === 'owner'), 'only the owners post');
  assert.ok(!posters.holders.some((h) => h.memberId === annaId));
  const readers = call(deps, 'explain_member_access', { workspaceId, action: 'list_journal' });
  assert.deepEqual(readers.capabilities, ['read_books']);
  assert.ok(readers.holders.some((h) => h.memberId === annaId));

  call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true });
  assert.equal(call(deps, 'explain_member_access', { workspaceId, memberId: annaId }).holds, false);
  assert.ok(!call(deps, 'explain_member_access', { workspaceId, action: 'list_journal' }).holders.some((h) => h.memberId === annaId));
  assert.equal(call(deps, 'explain_member_access', { workspaceId, action: 'no_such_verb' }).error, 'unknown_action');
  assert.equal(call(deps, 'explain_member_access', { workspaceId }).error, 'invalid_input');
  // The read is the roster's: a paused member may not ask it.
  assert.equal(call(anna(), 'explain_member_access', { workspaceId, memberId: annaId }).error, 'permission_denied');
});

test('V2: «zuletzt aktiv» is the member\'s last recorded act in THIS book', () => {
  const { deps, workspaceId } = bookWith('viewer');
  const members = call(deps, 'list_members', { workspaceId }).members;
  const studioRow = members.find((m) => m.actorId === 'studio');
  assert.equal(typeof studioRow.lastActiveAt, 'string', 'the Studio seat invited, so it acted here');
  const anna = members.find((m) => m.email === 'anna@muster.example');
  assert.equal(anna.lastActiveAt, null, 'Anna has not written anything yet');
});

// --- V3 ----------------------------------------------------------------------------------------------------------

/** A book where Anna holds a custom role with `manage_members` and the reads, but not `post`. */
function managerBook() {
  const deps = localOwnerDeps();
  const { workspaceId } = mintWorkspace(deps);
  const role = call(deps, 'define_role', { workspaceId, name: 'Personalverwaltung', capabilities: ['manage_members', 'read_members', 'read_books'], idempotencyKey: 'role-pv' });
  assert.equal(role.ok, true, JSON.stringify(role));
  const inv = call(deps, 'invite_member', { workspaceId, email: 'anna@muster.example', role: role.roleId, idempotencyKey: 'inv-anna' });
  call(served(deps, 'anna@muster.example'), 'accept_invite', { token: inv.token });
  return { deps, workspaceId, anna: () => served(deps, 'anna@muster.example') };
}

test('V3: off (today), a manager may invite to a role above her own rights; own_rights refuses and names them', () => {
  const { deps, workspaceId, anna } = managerBook();
  const today = call(anna(), 'invite_member', { workspaceId, email: 'b@muster.example', role: 'bookkeeper', idempotencyKey: 'v3-a' });
  assert.equal(today.ok, true, `off must be today's behaviour: ${JSON.stringify(today)}`);

  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  const capped = call(anna(), 'invite_member', { workspaceId, email: 'c@muster.example', role: 'bookkeeper', idempotencyKey: 'v3-b' });
  assert.equal(capped.error, 'grant_exceeds_own_rights');
  assert.ok(capped.missing.includes('post'));
  // Making anyone an owner is the owners' alone (clause 2), before the ceiling is asked.
  const assign = call(anna(), 'set_role', { workspaceId, memberId: today.memberId, role: 'owner' });
  assert.equal(assign.error, 'owner_only');
  const define = call(anna(), 'define_role', { workspaceId, name: 'Mehr', capabilities: ['post'], idempotencyKey: 'v3-d' });
  assert.equal(define.error, 'grant_exceeds_own_rights');
  const own = call(anna(), 'define_role', { workspaceId, name: 'Lesen', capabilities: ['read_books'], idempotencyKey: 'v3-e' });
  assert.equal(own.ok, true, 'a bundle inside her own rights is fine');
  const within = call(anna(), 'invite_member', { workspaceId, email: 'd@muster.example', role: own.roleId, idempotencyKey: 'v3-c' });
  assert.equal(within.ok, true, `a role inside her own rights is hers to hand out: ${JSON.stringify(within)}`);
  // An owner is never capped.
  assert.equal(call(deps, 'invite_member', { workspaceId, email: 'e@muster.example', role: 'bookkeeper', idempotencyKey: 'v3-f' }).ok, true);
});

// --- V4 ----------------------------------------------------------------------------------------------------------

test('V4: off (today) nothing is checked; warn names the pair and saves; refuse refuses; the owner never conflicts', () => {
  const { deps, workspaceId } = bookWith('viewer');
  const today = call(deps, 'define_role', { workspaceId, name: 'Kreditoren', capabilities: ['post', 'review'], idempotencyKey: 'v4-a' });
  assert.equal(today.ok, true);
  assert.equal(today.conflicts, undefined, 'off: no conflicts reported');
  assert.equal(call(deps, 'list_members', { workspaceId }).members.some((m) => m.conflicts !== undefined), false);

  set(deps, workspaceId, 'access.sod_mode', 'warn');
  const warned = call(deps, 'define_role', { workspaceId, name: 'Kreditoren 2', capabilities: ['post', 'review'], idempotencyKey: 'v4-b' });
  assert.equal(warned.ok, true);
  // Both template pairs fire: post+review by right, and bill entry with approval (both need `post`) by action.
  assert.deepEqual(warned.conflicts, ['create_vendor_bill+approve_vendor_bill', 'post+review']);
  const inv = call(deps, 'invite_member', { workspaceId, email: 'yvonne@muster.example', role: warned.roleId, idempotencyKey: 'v4-inv' });
  assert.ok(inv.conflicts.includes('post+review'));
  const marked = call(deps, 'list_members', { workspaceId }).members.find((m) => m.memberId === inv.memberId);
  assert.ok(marked.conflicts.includes('post+review'));
  assert.ok(call(deps, 'list_members', { workspaceId }).members.filter((m) => m.role === 'owner').every((m) => m.conflicts === undefined));

  set(deps, workspaceId, 'access.sod_mode', 'refuse');
  const refused = call(deps, 'define_role', { workspaceId, name: 'Kreditoren 3', capabilities: ['post', 'review'], idempotencyKey: 'v4-c' });
  assert.equal(refused.error, 'sod_conflict');
  assert.ok(refused.conflicts.includes('post+review'));
  assert.equal(call(deps, 'set_role', { workspaceId, memberId: marked.memberId, role: today.roleId }).error, 'sod_conflict');
});

test('V4: action pairs read the action\'s own rights; a malformed rule list is refused at the setting', () => {
  const { deps, workspaceId } = bookWith('viewer');
  set(deps, workspaceId, 'access.sod_mode', 'warn');
  // bookkeeper holds post, so create_vendor_bill and approve_vendor_bill (both `post`) sit in it together.
  const assign = call(deps, 'set_role', { workspaceId, memberId: call(deps, 'list_members', { workspaceId }).members.find((m) => m.role === 'viewer').memberId, role: 'bookkeeper' });
  assert.equal(assign.ok, true);
  assert.ok(assign.conflicts.includes('create_vendor_bill+approve_vendor_bill'), JSON.stringify(assign));
  for (const bad of ['post', 'post+', 'post+post', 'post+no_such_thing', 'post+review, review+post']) {
    const r = call(studio(deps), 'settings_set', { workspaceId, key: 'access.sod_rules', value: bad, idempotencyKey: `bad-${bad}` });
    assert.equal(r.error, 'invalid_setting_value', bad);
  }
});

// --- V5 ----------------------------------------------------------------------------------------------------------

test('V5: a block waits while the layer is off, refuses at the one door once on, and spares the owner', () => {
  const { deps, workspaceId, anna } = bookWith('bookkeeper');
  const blocked = call(deps, 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: ['list_journal'] });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  assert.equal(call(anna(), 'list_journal', { workspaceId }).ok, true, 'off (today): the stored block is not read');

  set(deps, workspaceId, 'access.action_rights', 'on');
  const refused = call(anna(), 'list_journal', { workspaceId });
  assert.equal(refused.error, 'permission_denied');
  assert.equal(refused.actionBlocked, true);
  assert.equal(refused.action, 'list_journal');
  assert.equal(call(anna(), 'list_accounts', { workspaceId }).ok, true, 'only that one action');
  assert.equal(call(deps, 'list_journal', { workspaceId }).ok, true, 'the owner carries no block');

  const listed = call(deps, 'list_actions', { workspaceId, roleId: 'bookkeeper', query: 'journal' });
  assert.equal(listed.enabled, true);
  assert.ok(listed.actions.find((a) => a.id === 'list_journal').blocked);
  assert.equal(call(deps, 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: ['list_journal'] }).changed, false);
  assert.equal(call(deps, 'set_role_action_rights', { workspaceId, roleId: 'owner', blocked: ['list_journal'] }).error, 'builtin_fixed');
  assert.equal(call(deps, 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: ['no_such_verb'] }).error, 'unknown_action');
  assert.equal(call(anna(), 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: [] }).error, 'permission_denied');

  assert.equal(call(deps, 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: [] }).ok, true);
  assert.equal(call(anna(), 'list_journal', { workspaceId }).ok, true, 'an empty list lifts the block');
});

test('V5: §H-TENANT, a block in one book does not reach the same role in another', () => {
  const { deps, workspaceId } = bookWith('bookkeeper');
  call(deps, 'set_role_action_rights', { workspaceId, roleId: 'bookkeeper', blocked: ['list_journal'] });
  const other = call(deps, 'create_workspace', { name: 'Zweite AG', idempotencyKey: 'ws-2' }).workspaceId;
  const listed = call(deps, 'list_actions', { workspaceId: other, roleId: 'bookkeeper', query: 'list_journal' });
  assert.deepEqual(listed.blocked, []);
});

// --- D278: no prison ---------------------------------------------------------------------------------------------

test('D278: a one-person book that switched nothing reads every new key at today\'s value and is never refused', () => {
  const deps = localOwnerDeps();
  const { workspaceId } = mintWorkspace(deps);
  for (const [key, value] of [
    ['access.grant_ceiling', 'off'],
    ['access.sod_mode', 'off'],
    ['access.action_rights', 'off'],
  ]) {
    assert.equal(call(studio(deps), 'settings_get', { workspaceId, key }).setting.value, value, key);
  }
  const me = call(studio(deps), 'whoami', { workspaceId });
  assert.equal(me.role, 'owner');
  assert.equal(me.suspended, undefined);
  assert.equal(me.expired, undefined);
  const role = call(studio(deps), 'define_role', { workspaceId, name: 'Alles', capabilities: ['post', 'review', 'pay', 'manage_members', 'hr.payroll'], idempotencyKey: 'solo-r' });
  assert.equal(role.ok, true);
  assert.equal(role.conflicts, undefined);
});

// --- Critic round 1 (17.12.2026): the four findings and the two gaps, each pinned ---------------------------------

test('F1: a future last day is still a lapse, so the owner rail keeps one owner with none (anchor)', () => {
  const deps = localOwnerDeps();
  const { workspaceId } = mintWorkspace(deps);
  call(deps, 'invite_member', { workspaceId, email: 'x@muster.example', role: 'viewer', idempotencyKey: 'prov' });
  const owners = call(deps, 'list_members', { workspaceId }).members.filter((m) => m.role === 'owner');
  const studioSeat = owners.find((m) => m.actorId === 'studio');
  const agentSeat = owners.find((m) => m.actorId === 'agent');
  const dated = call(deps, 'set_member_expiry', { workspaceId, memberId: studioSeat.memberId, expiresOn: '2999-01-01' });
  assert.equal(dated.ok, true, 'one owner may be dated while another has no last day');
  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: agentSeat.memberId, expiresOn: '2999-01-01' }).error, 'last_owner');
  assert.equal(call(studio(deps), 'revoke_member', { workspaceId, memberId: agentSeat.memberId }).error, 'last_owner');
  assert.equal(call(studio(deps), 'set_member_suspended', { workspaceId, memberId: agentSeat.memberId, suspended: true }).error, 'last_owner');
  assert.equal(call(studio(deps), 'set_role', { workspaceId, memberId: agentSeat.memberId, role: 'viewer' }).error, 'last_owner');
  // Clearing the date makes the studio seat an anchor again; then the agent seat may be dated.
  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: studioSeat.memberId, expiresOn: null }).ok, true);
  assert.equal(call(deps, 'set_member_expiry', { workspaceId, memberId: agentSeat.memberId, expiresOn: '2999-01-01' }).ok, true);
});

test('F2: a manager under the ceiling cannot lift it, nor her own role\'s blocks; an owner can', () => {
  const { deps, workspaceId, anna } = managerBook();
  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  const off = call(anna(), 'settings_set', { workspaceId, key: 'access.grant_ceiling', value: 'off', idempotencyKey: 'f2-off' });
  assert.equal(off.error, 'owner_only', JSON.stringify(off));
  const me = call(anna(), 'whoami', { workspaceId });
  assert.equal(call(anna(), 'set_role', { workspaceId, memberId: me.memberId, role: 'owner' }).error, 'self_bound', 'her own role binds her (clause 1)');

  set(deps, workspaceId, 'access.action_rights', 'on');
  assert.equal(call(anna(), 'settings_set', { workspaceId, key: 'access.action_rights', value: 'off', idempotencyKey: 'f2-ar' }).error, 'owner_only');
  assert.equal(call(deps, 'set_role_action_rights', { workspaceId, roleId: me.role, blocked: ['invite_member'] }).ok, true);
  assert.equal(call(anna(), 'set_role_action_rights', { workspaceId, roleId: me.role, blocked: [] }).error, 'self_bound', 'her own role binds her (clause 1)');
  assert.equal(call(anna(), 'invite_member', { workspaceId, email: 'z@muster.example', role: 'viewer', idempotencyKey: 'f2-inv' }).actionBlocked, true);

  set(deps, workspaceId, 'access.sod_mode', 'refuse');
  assert.equal(call(anna(), 'settings_set', { workspaceId, key: 'access.sod_mode', value: 'warn', idempotencyKey: 'f2-sod' }).error, 'owner_only');
  assert.equal(call(anna(), 'settings_set', { workspaceId, key: 'access.sod_rules', value: 'post+review', idempotencyKey: 'f2-rules' }).error, 'owner_only');
  // Stricter is hers to choose; the owner may loosen.
  assert.equal(call(studio(deps), 'settings_set', { workspaceId, key: 'access.grant_ceiling', value: 'off', idempotencyKey: 'f2-owner' }).ok, true);
});

test('F2: off (today), a manager changes an access rule as before', () => {
  const { workspaceId, anna } = managerBook();
  const on = call(anna(), 'settings_set', { workspaceId, key: 'access.sod_mode', value: 'warn', idempotencyKey: 'f2-today' });
  assert.equal(on.ok, true, JSON.stringify(on));
});

test('F4: a paused or lapsed member no longer sees the book before choosing it (list_workspaces)', () => {
  const { deps, workspaceId, anna, annaId } = bookWith('bookkeeper');
  const listed = () => (call(anna(), 'list_workspaces', {}).workspaces ?? []).map((w) => w.workspaceId);
  assert.ok(listed().includes(workspaceId), 'before: she sees it');
  call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: true });
  assert.ok(!listed().includes(workspaceId), 'paused: she does not');
  call(deps, 'set_member_suspended', { workspaceId, memberId: annaId, suspended: false });
  call(deps, 'set_member_expiry', { workspaceId, memberId: annaId, expiresOn: '2020-01-01' });
  assert.ok(!listed().includes(workspaceId), 'lapsed: she does not');
});

test('Gap: the agent seat meets its role\'s block at the dial, before any Vorschlag is drafted', () => {
  const deps = localOwnerDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  call(deps, 'invite_member', { workspaceId, email: 'x@muster.example', role: 'viewer', idempotencyKey: 'prov' });
  const role = call(studio(deps), 'define_role', { workspaceId, name: 'Agent Buchen', capabilities: ['post', 'read_books'], idempotencyKey: 'ag-role' });
  assert.equal(role.ok, true, JSON.stringify(role));
  const agentSeat = call(studio(deps), 'list_members', { workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.equal(call(studio(deps), 'set_role', { workspaceId, memberId: agentSeat.memberId, role: role.roleId }).ok, true);
  const dial = call(studio(deps), 'set_agent_dial', { workspaceId, capability: 'post', level: 'ask', idempotencyKey: 'ag-dial' });
  assert.equal(dial.ok, true, JSON.stringify(dial));
  // Through the real door (REST runs the agent gate; `run` alone would skip the dial).
  const post = (key) => handleRest('post_entry', {
    workspaceId, date: '2026-06-12', source: 'manual', idempotencyKey: key,
    lines: [{ account: accId('6500'), debit: 120000 }, { account: accId('1020'), credit: 120000 }],
  }, { ...deps, actor: 'agent' }).body;
  const drafts = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(workspaceId).n;
  assert.equal(call(studio(deps), 'set_role_action_rights', { workspaceId, roleId: role.roleId, blocked: ['post_entry'] }).ok, true);
  set(deps, workspaceId, 'access.action_rights', 'on');
  const blocked = post('ag-p1');
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.actionBlocked, true, JSON.stringify(blocked));
  assert.equal(drafts(), 0, 'nothing drafted for a blocked action');
  // Lifted, the dial drafts as before (the agent asks, it does not post).
  assert.equal(call(studio(deps), 'set_role_action_rights', { workspaceId, roleId: role.roleId, blocked: [] }).ok, true);
  const drafted = post('ag-p2');
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(drafts(), 1);
});
