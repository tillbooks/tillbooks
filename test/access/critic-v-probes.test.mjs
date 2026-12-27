/**
 * Non-author critic probes (Verwaltung self-binding, critic V, 18.12.2026). Each probe names the guard it pins. The
 * first three (guards no suite killed) now live in `self-binding-bites.test.mjs` as bites 14 to 16.
 * Fixtures are synthetic (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { BUILTIN_ROLE_DEFAULTS } from '../../dist/core/access/capabilities.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const viaMcp = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const viaRest = (deps, verb, input) => handleRest(verb, input, deps).body;
function refusedOnBoth(deps, verb, input, error) {
  for (const [door, r] of [['mcp', viaMcp(deps, verb, input)], ['rest', viaRest(deps, verb, input)]]) {
    assert.equal(r.ok, false, `${verb} via ${door} passed: ${JSON.stringify(r)}`);
    assert.equal(r.error, error, `${verb} via ${door}: ${JSON.stringify(r)}`);
  }
}
function passes(deps, verb, input, door = 'mcp') {
  const r = door === 'mcp' ? viaMcp(deps, verb, input) : viaRest(deps, verb, input);
  assert.equal(r.ok, true, `${verb} via ${door}: ${JSON.stringify(r)}`);
  return r;
}
const as = (deps, who) => (who === 'studio' ? { ...deps, actor: 'studio' } : { ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });
let keys = 0;
const key = (p) => `${p}-${++keys}`;
function seat(deps, workspaceId, email, role, extra = {}, by = 'studio') {
  const inv = passes(as(deps, by), 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv'), ...extra });
  const id = resolveServedActor(deps.store, email);
  passes({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token });
  const after = resolveServedActor(deps.store, email);
  return { memberId: inv.memberId, userId: inv.userId, actor: after.actor, subject: after.subject, email };
}
function book() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Muster AG');
  const role = passes(as(deps, 'studio'), 'define_role', { workspaceId, name: 'Manager', capabilities: ['manage_members', 'read_members'], idempotencyKey: key('role') });
  return { deps, workspaceId, mgr: role.roleId };
}
const set = (deps, workspaceId, k, value) => passes(as(deps, 'studio'), 'settings_set', { workspaceId, key: k, value, idempotencyKey: key('set') });

// P1, P2 and P3 moved to `self-binding-bites.test.mjs` as bites 14, 15 and 16.

test('critic-v P4 (integrity): a book with owner bounds (role narrowed, last day set) backs up and restores, chain verified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-vcritic-'));
  try {
    const { deps: base, workspaceId, mgr } = book();
    const deps = { ...base, backupDir: join(dir, 'b') };
    const m = seat(deps, workspaceId, 'm@muster.example', mgr);
    seat(deps, workspaceId, 'k@muster.example', 'bookkeeper');
    passes(as(deps, 'studio'), 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2999-12-31' });
    const narrowed = [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')].filter((c) => c !== 'post');
    passes(as(deps, 'studio'), 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: narrowed, idempotencyKey: key('narrow') });
    const n = (t) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(workspaceId).n;
    assert.ok(n('role_owner_bound') > 0 && n('member_owner_bound') > 0, 'precondition: both bound tables hold a row');
    const bk = passes(as(deps, 'studio'), 'create_backup', { workspaceId, idempotencyKey: key('bk') });
    const rs = passes(as(deps, 'studio'), 'restore_backup', { source: bk.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    const text = JSON.stringify(rs);
    assert.ok(!/"broken"|"verified":false|chainVerified":false/.test(text), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('critic-v P5 (D172 default, documented): with grant_ceiling at its default (off) a manager defines a wider role and invites a second identity into it; own_rights refuses', () => {
  const { deps, workspaceId, mgr } = book();
  const m = seat(deps, workspaceId, 'm@muster.example', mgr);
  const wide = passes(as(deps, m), 'define_role', { workspaceId, name: 'Breit', capabilities: ['manage_members', 'read_members', 'post', 'manage_settings'], idempotencyKey: key('w') });
  passes(as(deps, m), 'invite_member', { workspaceId, email: 'm.zwei@muster.example', role: wide.roleId, idempotencyKey: key('m2') });
  set(deps, workspaceId, 'access.grant_ceiling', 'own_rights');
  refusedOnBoth(as(deps, m), 'invite_member', { workspaceId, email: 'm.drei@muster.example', role: wide.roleId, idempotencyKey: 'p5-x' }, 'grant_exceeds_own_rights');
});

for (const which of ['member', 'role']) {
  test(`critic-v P4${which === 'member' ? 'a' : 'b'} (integrity): create_backup with only a ${which}_owner_bound row`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-vcritic-'));
    try {
      const { deps: base, workspaceId, mgr } = book();
      const deps = { ...base, backupDir: join(dir, 'b') };
      const m = seat(deps, workspaceId, 'm@muster.example', mgr);
      if (which === 'member') passes(as(deps, 'studio'), 'set_member_expiry', { workspaceId, memberId: m.memberId, expiresOn: '2999-12-31' });
      else passes(as(deps, 'studio'), 'define_role', { workspaceId, roleId: 'bookkeeper', capabilities: [...BUILTIN_ROLE_DEFAULTS.get('bookkeeper')].filter((c) => c !== 'post'), idempotencyKey: key('n') });
      passes(as(deps, 'studio'), 'create_backup', { workspaceId, idempotencyKey: key('bk') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
