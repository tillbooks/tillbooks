/**
 * The one Selbstbindungs-Riegel, unit 1 (`docs/ux/verwaltung-build-plan.md`, «Der eine Selbstbindungs-Riegel»):
 * the judge of `applyAccessChange` and the bite tests 7c, 7d and 8, driven at the `applyAccessChange` level (unit 2
 * routes the verbs through it). Books are built through the registry verbs (the legacy writers, still behind the
 * unit 1 shim), then every judged change goes through `applyAccessChange`.
 *
 * Every person here is a served member (`member:<user_id>`), so "who" is a person and never a transport.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { makeContext } from '../../dist/core/context.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { applyAccessChange, judgeAccessChange, withinAutomationFire, couldRun, exceeds } from '../../dist/core/access/accessWrite.js';
import { openAccessGate, openOwnerBoundGate, withAccessGate } from '../../dist/core/access/accessGate.js';
import { hardDeleteWorkspace } from '../../dist/core/migration/testmandant.js';
import { CAPABILITY_FOR_ACTION, MAY_NEED_FOR_DYNAMIC, requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { BUILTIN_ROLE_DEFAULTS } from '../../dist/core/access/capabilities.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const studio = (deps) => ({ ...deps, actor: 'studio' });

function servedActor(deps, email) {
  return resolveServedActor(deps.store, email).actor;
}

/** A WorkspaceContext for `actor` (served when it is a `member:` actor), with the real audit off. */
function ctxFor(deps, workspaceId, actor) {
  const served = actor.startsWith('member:');
  return makeContext(deps.store, {
    workspaceId,
    actor,
    ids: deps.ids,
    clock: deps.clock,
    ...(served ? { identitySource: 'served_subject' } : {}),
  });
}

/** Invite `email` as `role` from the studio owner and accept it served. Returns the member id and the actor. */
function seat(deps, workspaceId, email, role, extra = {}) {
  const inv = call(studio(deps), 'invite_member', { workspaceId, email, role, idempotencyKey: `inv-${email}`, ...extra });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const id = resolveServedActor(deps.store, email);
  const acc = call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token });
  assert.equal(acc.ok, true, JSON.stringify(acc));
  return { memberId: inv.memberId, userId: inv.userId, actor: servedActor(deps, email) };
}

/** A provisioned book: studio and agent owners, a custom role `mgr` (manage_members + read_members). */
function book() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const role = call(studio(deps), 'define_role', { workspaceId, name: 'Manager', capabilities: ['manage_members', 'read_members'], idempotencyKey: 'role-mgr' });
  assert.equal(role.ok, true, JSON.stringify(role));
  // The first invite provisions the book: studio and agent are seated as owners (D50).
  seat(deps, workspaceId, 'leser@muster.example', 'viewer');
  return { deps, workspaceId, mgr: role.roleId };
}

function set(deps, workspaceId, key, value) {
  const r = call(studio(deps), 'settings_set', { workspaceId, key, value, idempotencyKey: `set-${key}-${String(value)}` });
  assert.equal(r.ok, true, `${key}: ${JSON.stringify(r)}`);
}

const boundRows = (deps, workspaceId, userId) =>
  Object.fromEntries(
    deps.store.db
      .prepare('SELECT dimension, bound, set_by FROM member_owner_bound WHERE workspace_id = ? AND user_id = ?')
      .all(workspaceId, userId)
      .map((r) => [r.dimension, r]),
  );

// --- Bite test 8: a raw write past the judge ---------------------------------------------------------------------

test('8a: a raw UPDATE on workspace_member with the gate closed is refused at the database', () => {
  const { deps, workspaceId } = book();
  assert.throws(() => deps.store.db.prepare("UPDATE workspace_member SET role = 'owner' WHERE workspace_id = ?").run(workspaceId), /access_gate_closed/);
});

test('8b: a fresh connection that never registered the gate fails closed ("no such function")', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-gate-'));
  try {
    const file = join(dir, 'book.db');
    const store = new SqliteStore({ location: file });
    store.db.close();
    const raw = new Database(file);
    try {
      assert.throws(() => raw.prepare("INSERT INTO user (id, created_at) VALUES ('u-raw', 'x')").run(), /no such function: till_access_gate/);
      assert.throws(() => raw.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('w', 'access.self_binding', '\"off\"', 'x', 'x')").run(), /no such function/);
    } finally {
      raw.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8c: hardDeleteWorkspace discards a provisioned workspace and the access triggers exist afterwards', () => {
  const { deps, workspaceId } = book();
  const before = deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_%' ORDER BY name").all();
  deps.store.tx(() => hardDeleteWorkspace(ctxFor(deps, workspaceId, 'studio'), workspaceId));
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ?').get(workspaceId).n, 0);
  const after = deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'access_gate_%' ORDER BY name").all();
  assert.deepEqual(after, before);
  assert.ok(after.length >= 20);
  assert.throws(() => deps.store.db.prepare("INSERT INTO user (id, created_at) VALUES ('u-after', 'x')").run(), /access_gate_closed/);
});

// --- Bite test 7c: an owner demotes an owner ---------------------------------------------------------------------

test('7c: an owner narrowing an owner writes the bounds, and neither a manager nor her second identity undoes them', () => {
  const { deps, workspaceId, mgr } = book();
  const o1 = seat(deps, workspaceId, 'o1@muster.example', 'owner');
  const o2 = seat(deps, workspaceId, 'o2@muster.example', 'owner');
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const m2 = seat(deps, workspaceId, 'o1.zweit@muster.example', mgr);
  const asO2 = ctxFor(deps, workspaceId, o2.actor);

  const demote = applyAccessChange(asO2, { kind: 'member.role', memberId: o1.memberId, role: 'viewer' });
  assert.equal(demote.ok, true, JSON.stringify(demote));
  assert.ok(boundRows(deps, workspaceId, o1.userId).role_cap, 'the demote writes role_cap on O1');
  assert.equal(boundRows(deps, workspaceId, o1.userId).role_cap.set_by, o2.actor);

  for (const who of [m, m2]) {
    const raise = applyAccessChange(ctxFor(deps, workspaceId, who.actor), { kind: 'member.role', memberId: o1.memberId, role: mgr });
    assert.equal(raise.ok, false);
    assert.equal(raise.error, 'owner_only');
    assert.equal(raise.boundBy, o2.actor);
    assert.equal(raise.dimension, 'role_cap');
  }

  assert.equal(applyAccessChange(asO2, { kind: 'member.expiry', memberId: o1.memberId, expiresOn: '2999-12-31' }).ok, true);
  assert.equal(applyAccessChange(asO2, { kind: 'member.suspend', memberId: o1.memberId, suspended: true }).ok, true);
  const rows = boundRows(deps, workspaceId, o1.userId);
  assert.equal(rows.last_day.bound, '2999-12-31');
  assert.equal(rows.paused.bound, '1');

  const asM = ctxFor(deps, workspaceId, m.actor);
  const clear = applyAccessChange(asM, { kind: 'member.expiry', memberId: o1.memberId, expiresOn: null });
  assert.equal(clear.error, 'owner_only');
  assert.equal(clear.dimension, 'last_day');
  assert.equal(clear.boundBy, o2.actor);
  const lift = applyAccessChange(asM, { kind: 'member.suspend', memberId: o1.memberId, suspended: false });
  assert.equal(lift.error, 'owner_only');
  assert.equal(lift.dimension, 'paused');
  // Narrowing further stays open to M and changes no bound.
  assert.equal(applyAccessChange(asM, { kind: 'member.expiry', memberId: o1.memberId, expiresOn: '2999-06-30' }).ok, true);
  assert.equal(boundRows(deps, workspaceId, o1.userId).last_day.bound, '2999-12-31', 'the bound is the owner record, not the row');
  // With self_binding off, today's behaviour: the widening passes.
  set(deps, workspaceId, 'access.self_binding', 'off');
  assert.equal(applyAccessChange(asM, { kind: 'member.suspend', memberId: o1.memberId, suspended: false }).ok, true);
});

// --- Bite test 7d: an owner narrows a role -----------------------------------------------------------------------

test('7d: an owner narrowing a role writes role_owner_bound; a manager cannot restore it, may narrow further and raise back', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  seat(deps, workspaceId, 'k@muster.example', 'bookkeeper');
  const asO = ctxFor(deps, workspaceId, 'studio');
  const asM = ctxFor(deps, workspaceId, m.actor);
  const full = [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')];
  const dropped = full.includes('post') ? 'post' : full[full.length - 1];
  const narrowed = full.filter((c) => c !== dropped);

  assert.equal(applyAccessChange(asO, { kind: 'role.define', roleId: 'bookkeeper', capabilities: narrowed }).ok, true);
  const rb = deps.store.db.prepare('SELECT caps, blocks, set_by FROM role_owner_bound WHERE workspace_id = ? AND role_id = ?').get(workspaceId, 'bookkeeper');
  assert.ok(rb, 'the owner narrowing writes role_owner_bound');
  assert.deepEqual(JSON.parse(rb.caps), [...narrowed].sort());

  const restore = applyAccessChange(asM, { kind: 'role.define', roleId: 'bookkeeper', capabilities: full });
  assert.equal(restore.error, 'owner_only');
  assert.equal(restore.dimension, 'role');
  assert.equal(restore.roleId, 'bookkeeper');

  assert.equal(applyAccessChange(asO, { kind: 'role.blocks', roleId: 'bookkeeper', blocked: ['release_payment_batch'] }).ok, true);
  assert.deepEqual(
    JSON.parse(deps.store.db.prepare('SELECT blocks FROM role_owner_bound WHERE workspace_id = ? AND role_id = ?').get(workspaceId, 'bookkeeper').blocks),
    ['release_payment_batch'],
  );
  const unblock = applyAccessChange(asM, { kind: 'role.blocks', roleId: 'bookkeeper', blocked: [] });
  assert.equal(unblock.error, 'owner_only');
  assert.equal(unblock.dimension, 'role');

  const further = narrowed.slice(0, Math.max(0, narrowed.length - 1));
  assert.equal(applyAccessChange(asM, { kind: 'role.define', roleId: 'bookkeeper', capabilities: further }).ok, true, 'narrowing further passes');
  const back = applyAccessChange(asM, { kind: 'role.define', roleId: 'bookkeeper', capabilities: narrowed });
  assert.equal(back.ok, true, `raising back to the owner level passes: ${JSON.stringify(back)}`);

  // The table sits behind the second gate: the access gate alone does not open it.
  assert.throws(
    () => withAccessGate(deps.store, 'access_change', () => deps.store.db.prepare("UPDATE role_owner_bound SET caps = '[]' WHERE workspace_id = ?").run(workspaceId)),
    /owner_bound_gate_closed/,
  );
  assert.throws(
    () =>
      withAccessGate(deps.store, 'access_change', () =>
        deps.store.db
          .prepare("INSERT INTO member_owner_bound (workspace_id, user_id, dimension, bound, set_by, at) VALUES (?, 'u', 'paused', '1', 'x', 'x')")
          .run(workspaceId),
      ),
    /owner_bound_gate_closed/,
  );
});

// --- The judge, clause by clause ---------------------------------------------------------------------------------

test('step 2: a governed seat, a token and a rule firing are refused person_only', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const agent = applyAccessChange(ctxFor(deps, workspaceId, 'agent'), { kind: 'member.role', memberId: m.memberId, role: 'viewer' });
  assert.equal(agent.error, 'person_only');
  const fired = withinAutomationFire('automation_rule', () =>
    applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'member.role', memberId: m.memberId, role: 'viewer' }),
  );
  assert.equal(fired.error, 'person_only');
  assert.equal(fired.origin, 'automation_rule');
  const retry = withinAutomationFire('retry', () => judgeAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'setting', key: 'access.sod_mode', value: 'warn' }));
  assert.equal(retry.origin, 'retry');
});

test('steps 1 and 3: an unprovisioned book passes a local caller and refuses a served one; a stranger is not_a_member', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const local = judgeAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'role.define', capabilities: ['read_books'], name: 'R' });
  assert.equal(local.branch, 'unprovisioned');
  const served = judgeAccessChange(
    makeContext(deps.store, { workspaceId, actor: 'member:nobody', identitySource: 'served_subject' }),
    { kind: 'member.role', memberId: 'x', role: 'viewer' },
  );
  assert.equal(served.error, 'not_a_member');
  const { deps: d2, workspaceId: w2 } = book();
  const stranger = judgeAccessChange(makeContext(d2.store, { workspaceId: w2, actor: 'member:nobody', identitySource: 'served_subject' }), {
    kind: 'role.archive',
    roleId: 'x',
  });
  assert.equal(stranger.error, 'not_a_member');
});

test('clause 1: a manager never changes what bounds herself (role, last day, pause, revoke, her role, her own address)', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  const asM = ctxFor(deps, workspaceId, m.actor);
  const changes = [
    { kind: 'member.expiry', memberId: m.memberId, expiresOn: null },
    { kind: 'member.role', memberId: m.memberId, role: 'viewer' },
    { kind: 'member.suspend', memberId: m.memberId, suspended: true },
    { kind: 'member.revoke', memberId: m.memberId },
    { kind: 'role.define', roleId: mgr, capabilities: ['manage_members'] },
    { kind: 'role.blocks', roleId: mgr, blocked: [] },
    { kind: 'role.archive', roleId: mgr },
    { kind: 'member.invite', email: 'M@muster.example', role: mgr },
  ];
  for (const change of changes) assert.equal(applyAccessChange(asM, change).error, 'self_bound', change.kind);
  set(deps, workspaceId, 'access.self_binding', 'off');
  assert.equal(applyAccessChange(asM, { kind: 'member.expiry', memberId: m.memberId, expiresOn: null }).ok, true, 'off: today');
});

test('clause 2: a manager never acts on an owner and never makes anyone an owner', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const k = seat(deps, workspaceId, 'k@muster.example', 'bookkeeper');
  const studioRow = deps.store.db
    .prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'studio'")
    .get(workspaceId);
  const asM = ctxFor(deps, workspaceId, m.actor);
  const pause = applyAccessChange(asM, { kind: 'member.suspend', memberId: studioRow.id, suspended: true });
  assert.equal(pause.error, 'owner_only');
  assert.equal(applyAccessChange(asM, { kind: 'member.role', memberId: k.memberId, role: 'owner' }).error, 'owner_only');
  assert.equal(applyAccessChange(asM, { kind: 'member.invite', email: 'x@muster.example', role: 'owner' }).error, 'owner_only');
});

test('clause 3: with own_rights, a grant fits the caller in capabilities, blocks and last day', () => {
  const { deps, workspaceId, mgr } = book();
  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  const asO = ctxFor(deps, workspaceId, 'studio');
  assert.equal(applyAccessChange(asO, { kind: 'role.blocks', roleId: mgr, blocked: ['invite_member'] }).ok, true);
  const m = seat(deps, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  const asM = ctxFor(deps, workspaceId, m.actor);
  // A twin of her role without the block.
  const twin = applyAccessChange(asM, { kind: 'role.define', name: 'Twin', capabilities: ['manage_members', 'read_members'] });
  assert.equal(twin.error, 'grant_exceeds_own_rights');
  assert.deepEqual(twin.blocks, ['invite_member']);
  assert.equal(twin.lastDay, undefined, 'a role nobody holds carries no last day');
  // More capabilities than she holds.
  const wider = applyAccessChange(asM, { kind: 'member.invite', email: 'x@muster.example', role: 'bookkeeper', expiresOn: '2999-01-01' });
  assert.equal(wider.error, 'grant_exceeds_own_rights');
  assert.ok(wider.missing.length > 0);
  // Open-ended or later than her own last day.
  const viewerRole = applyAccessChange(asO, { kind: 'role.define', name: 'Leser', capabilities: ['read_members'] });
  assert.equal(viewerRole.ok, true);
  const open = applyAccessChange(asM, { kind: 'member.invite', email: 'y@muster.example', role: viewerRole.roleId });
  assert.equal(open.error, 'grant_exceeds_own_rights');
  assert.equal(open.lastDay, '2999-12-31');
  assert.equal(applyAccessChange(asM, { kind: 'member.invite', email: 'y@muster.example', role: viewerRole.roleId, expiresOn: '2999-06-30' }).ok, true);
});

test('clause 3, role writes: widening a held role is judged against the latest last day of its holders', () => {
  const { deps, workspaceId, mgr } = book();
  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  const asO = ctxFor(deps, workspaceId, 'studio');
  const m = seat(deps, workspaceId, 'm@muster.example', mgr, { expiresOn: '2999-12-31' });
  const asM = ctxFor(deps, workspaceId, m.actor);
  const reader = applyAccessChange(asO, { kind: 'role.define', name: 'Leser', capabilities: ['read_members'] });
  assert.equal(reader.ok, true);
  // Nobody holds it yet: widening it within her capabilities passes.
  assert.equal(applyAccessChange(asM, { kind: 'role.define', roleId: reader.roleId, capabilities: ['read_members'] }).ok, true);
  // A holder with no last day: widening the role hands him her rights past her own last day.
  const h = seat(deps, workspaceId, 'h@muster.example', reader.roleId);
  const open = applyAccessChange(asM, { kind: 'role.define', roleId: reader.roleId, capabilities: ['read_members', 'manage_members'] });
  assert.equal(open.error, 'grant_exceeds_own_rights');
  assert.equal(open.lastDay, '2999-12-31');
  // A later last day is refused the same way; one on or before hers passes.
  assert.equal(applyAccessChange(asO, { kind: 'member.expiry', memberId: h.memberId, expiresOn: '3000-01-31' }).ok, true);
  assert.equal(applyAccessChange(asM, { kind: 'role.define', roleId: reader.roleId, capabilities: ['read_members', 'manage_members'] }).error, 'grant_exceeds_own_rights');
  assert.equal(applyAccessChange(asO, { kind: 'member.expiry', memberId: h.memberId, expiresOn: '2999-06-30' }).ok, true);
  assert.equal(applyAccessChange(asM, { kind: 'role.define', roleId: reader.roleId, capabilities: ['read_members', 'manage_members'] }).ok, true);
});

test('clause 4: a re-invite of a person an owner revoked is owner-only; a manager revoke leaves a non-owner tombstone', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const p = seat(deps, workspaceId, 'p@muster.example', 'bookkeeper');
  const q = seat(deps, workspaceId, 'q@muster.example', 'bookkeeper');
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'member.revoke', memberId: p.memberId }).ok, true);
  const again = applyAccessChange(ctxFor(deps, workspaceId, m.actor), { kind: 'member.invite', email: 'p@muster.example', role: 'bookkeeper' });
  assert.equal(again.error, 'owner_only');
  assert.equal(again.dimension, 'revocation');
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, m.actor), { kind: 'member.revoke', memberId: q.memberId }).ok, true);
  const tomb = deps.store.db.prepare('SELECT revoked_by_was_owner FROM member_revocation WHERE workspace_id = ? AND user_id = ?').get(workspaceId, q.userId);
  assert.equal(tomb.revoked_by_was_owner, 0);
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, m.actor), { kind: 'member.invite', email: 'q@muster.example', role: 'bookkeeper' }).ok, true);
});

test('the anchor rail: with anchor_requires_human the agent seat never counts as the only anchor', () => {
  const { deps, workspaceId } = book();
  const studioRow = deps.store.db
    .prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = 'studio'")
    .get(workspaceId);
  const asO = ctxFor(deps, workspaceId, 'studio');
  // Default false: today's count, the agent anchors, the demote passes the rail (judged only).
  assert.equal(judgeAccessChange(asO, { kind: 'member.suspend', memberId: studioRow.id, suspended: true }).branch, 'owner');
  set(deps, workspaceId, 'access.anchor_requires_human', true);
  for (const change of [
    { kind: 'member.role', memberId: studioRow.id, role: 'bookkeeper' },
    { kind: 'member.suspend', memberId: studioRow.id, suspended: true },
    { kind: 'member.expiry', memberId: studioRow.id, expiresOn: '2999-01-01' },
    { kind: 'member.revoke', memberId: studioRow.id },
  ]) {
    const r = applyAccessChange(asO, change);
    assert.equal(r.error, 'last_owner', change.kind);
    assert.equal(r.humanAnchor, true);
  }
});

test('settings: a non-owner loosening any access key is owner_only; tightening passes', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const asM = ctxFor(deps, workspaceId, m.actor);
  assert.equal(applyAccessChange(asM, { kind: 'setting', key: 'access.grant_ceiling', value: 'own_rights' }).ok, true, 'tightening');
  assert.equal(applyAccessChange(asM, { kind: 'setting', key: 'access.grant_ceiling', value: 'off' }).error, 'owner_only');
  assert.equal(applyAccessChange(asM, { kind: 'setting', key: 'access.self_binding', value: 'off' }).error, 'owner_only');
  assert.equal(applyAccessChange(asM, { kind: 'setting', key: 'access.anchor_requires_human', value: true }).ok, true);
  assert.equal(applyAccessChange(asM, { kind: 'setting', key: 'access.anchor_requires_human', value: null }).error, 'owner_only', 'a reset loosens');
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'setting', key: 'access.self_binding', value: 'off' }).ok, true, 'an owner passes');
});

test('clause 5: copying a book needs an active human owner of the source', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, m.actor), { kind: 'workspace.copy_from', source: workspaceId }).error, 'owner_only');
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'workspace.copy_from', source: workspaceId }).ok, true);
});

test('accept: judged as the inviter; a rebind of a bound identity is refused', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const inv = applyAccessChange(ctxFor(deps, workspaceId, m.actor), { kind: 'member.invite', email: 'x@muster.example', role: 'viewer' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  // The owner pauses the inviter: the invite has outgrown her.
  assert.equal(applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'member.suspend', memberId: m.memberId, suspended: true }).ok, true);
  const accept = applyAccessChange(makeContext(deps.store, { workspaceId, actor: 'someone-new', ids: deps.ids, clock: deps.clock }), { kind: 'member.accept', token: inv.token });
  assert.equal(accept.error, 'invite_outgrown');
  // A user row already bound to another actor is never rebound.
  const inv2 = applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'member.invite', email: 'y@muster.example', role: 'viewer' });
  withAccessGate(deps.store, 'test_fixture', () => deps.store.db.prepare("UPDATE user SET actor_id = 'alice' WHERE email = 'y@muster.example'").run());
  const rebind = applyAccessChange(makeContext(deps.store, { workspaceId, actor: 'mallory', ids: deps.ids, clock: deps.clock }), { kind: 'member.accept', token: inv2.token });
  assert.equal(rebind.error, 'actor_rebind');
});

test('a refused writer rolls back whole: an invite to a seated person leaves no new row', () => {
  const { deps, workspaceId } = book();
  seat(deps, workspaceId, 'p@muster.example', 'bookkeeper');
  const before = deps.store.db.prepare('SELECT COUNT(*) AS n FROM invite').get().n;
  const r = applyAccessChange(ctxFor(deps, workspaceId, 'studio'), { kind: 'member.invite', email: 'p@muster.example', role: 'viewer' });
  assert.equal(r.error, 'already_member');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM invite').get().n, before);
});

test('couldRun and exceeds: an ungated action counts, a dynamic rule counts when its declared range is touched', () => {
  const none = { caps: new Set(), blocks: new Set() };
  assert.equal(couldRun(none, 'invite_member'), false);
  assert.equal(couldRun({ caps: new Set(['manage_members']), blocks: new Set() }, 'invite_member'), true);
  assert.equal(couldRun({ caps: new Set(['read_books']), blocks: new Set() }, 'post_entry'), false, 'read_books is outside post_entry\'s range');
  assert.equal(couldRun({ caps: new Set(['read_sales']), blocks: new Set() }, 'post_entry'), true, 'read_sales is inside it');
  const x = exceeds({ caps: new Set(['manage_members']), blocks: new Set() }, { caps: new Set(['manage_members']), blocks: new Set(['invite_member']) });
  assert.deepEqual(x.blocks, ['invite_member']);
});

test('the gates are per connection and nest; an unknown reason is refused', () => {
  const { deps } = book();
  const a = openAccessGate(deps.store, 'access_change');
  const b = openAccessGate(deps.store, 'test_fixture');
  a();
  deps.store.db.prepare("INSERT INTO user (id, created_at) VALUES ('u-nest', 'x')").run();
  b();
  assert.throws(() => deps.store.db.prepare("INSERT INTO user (id, created_at) VALUES ('u-nest2', 'x')").run(), /access_gate_closed/);
  assert.throws(() => openAccessGate(deps.store, 'because'), /access_gate_reason_unknown/);
  assert.throws(() => openOwnerBoundGate(deps.store, 'access_change'), /owner_bound_gate_reason_unknown/);
  assert.throws(() => openAccessGate(deps.store, 'legacy_writer'), /access_gate_reason_unknown/, 'the unit 1 shim reason is gone');
});

// --- The declared ranges (point 3, MAY_NEED_FOR_DYNAMIC) -----------------------------------------------------------

test('declared range: a dynamic rule that answers outside MAY_NEED_FOR_DYNAMIC is refused capability_out_of_range on both doors, and reported', () => {
  const { deps, workspaceId } = book();
  const reported = [];
  const withDiag = { ...studio(deps), diagnostics: { record: (e) => reported.push(e) } };
  const original = CAPABILITY_FOR_ACTION.post_entry;
  // A drifted rule: for one input the load probes never saw, it asks a capability outside post_entry's range.
  CAPABILITY_FOR_ACTION.post_entry = (input) => (input.memo === 'drift' ? 'manage_members' : original(input));
  try {
    for (const [door, r] of [
      ['mcp', JSON.parse(callTool(withDiag, 'post_entry', { workspaceId, memo: 'drift', lines: [] }).content[0].text)],
      ['rest', handleRest('post_entry', { workspaceId, memo: 'drift', lines: [] }, withDiag).body],
    ]) {
      assert.equal(r.error, 'capability_out_of_range', `${door}: ${JSON.stringify(r)}`);
      assert.equal(r.capability, 'manage_members');
    }
    assert.equal(reported.length, 2);
    assert.equal(reported[0].code, 'capability_out_of_range');
    // The same rule inside its range reaches the verb (refused there for its empty lines, never for the range).
    const inside = JSON.parse(callTool(withDiag, 'post_entry', { workspaceId, memo: 'ok', lines: [] }).content[0].text);
    assert.notEqual(inside.error, 'capability_out_of_range', JSON.stringify(inside));
  } finally {
    CAPABILITY_FOR_ACTION.post_entry = original;
  }
});

test('declared range: every input-keyed rule declares one and every declared name is input-keyed', () => {
  for (const [name, rule] of Object.entries(CAPABILITY_FOR_ACTION)) {
    if (typeof rule === 'function') assert.ok(Array.isArray(MAY_NEED_FOR_DYNAMIC[name]), name);
  }
  for (const name of Object.keys(MAY_NEED_FOR_DYNAMIC)) assert.equal(typeof CAPABILITY_FOR_ACTION[name], 'function', name);
  // A probe answer inside the range passes the run-time check.
  assert.deepEqual(requiredCapabilitiesFor('post_entry', {}), ['post']);
});
