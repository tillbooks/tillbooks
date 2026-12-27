/**
 * A24 US-A24.88, US-A24.29, US-A24.32: the second reading of the Zugriff stack left one question open (U-1) and two mutants
 * alive (T-2). What must BITE: under `refuse` every door that can join a pair asks the pairs; an answer says «no way back»
 * exactly where the way back is refused, so never before the first invitation; a role view holds no right of a group.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { withinRoleView } from '../../dist/core/access/index.js';
import { bindPort } from '../../dist/core/group/port.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { groupFile, makeGroup } from '../konzern/fixture.mjs';

let n = 0;
const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const PAIR = 'approve_vendor_bill+review';

function book(withPerson, mode = 'refuse') {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  if (withPerson) {
    const inv = ok(run('invite_member', { email: 'anna@muster.example', role: 'viewer', idempotencyKey: `i-${++n}` }));
    const id = resolveServedActor(deps.store, 'anna@muster.example');
    ok(getAction('accept_invite').run({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, { token: inv.token }));
  }
  const set = (key, value) => ok(run('settings_set', { key, value, idempotencyKey: `s-${++n}` }));
  set('access.action_rights', 'on');
  set('access.sod_rules', PAIR);
  const needs = ok(run('list_actions', { query: 'approve_vendor_bill' })).actions.find((a) => a.id === 'approve_vendor_bill').capabilities;
  const roleId = ok(run('define_role', { name: 'Prüfung', capabilities: [...new Set([...needs, 'review'])], idempotencyKey: `r-${++n}` })).roleId;
  set('access.sod_mode', mode);
  const blocked = () => ok(run('list_actions', { roleId, query: 'approve_vendor_bill' })).blocked;
  return { run, roleId, blocked };
}
const block = (b) => b.run('set_role_area', { roleId: b.roleId, rights: { block: ['approve_vendor_bill'] } });

test('with people in the book: an activity whose block ended a pair is not freed again, by either door, and the answer said so', () => {
  const b = book(true);
  assert.deepEqual(ok(block(b)).noWayBack, [PAIR]);
  const doors = [
    ['set_role_area', { roleId: b.roleId, rights: { unblock: ['approve_vendor_bill'] } }],
    ['set_role_action_rights', { roleId: b.roleId, blocked: [] }],
  ];
  for (const [name, input] of doors) {
    const r = b.run(name, input);
    assert.deepEqual([name, r.error, r.conflicts], [name, 'sod_conflict', [PAIR]]);
    assert.deepEqual(b.blocked(), ['approve_vendor_bill'], `${name} wrote nothing`);
  }
});

test('`set_role_action_rights` still blocks more, and frees what joins no pair; `warn` lets it through', () => {
  const b = book(true);
  ok(block(b));
  ok(b.run('set_role_action_rights', { roleId: b.roleId, blocked: ['approve_vendor_bill', 'send_invoice'] }));
  ok(b.run('set_role_action_rights', { roleId: b.roleId, blocked: ['approve_vendor_bill'] }));
  const w = book(true, 'warn');
  ok(block(w));
  ok(w.run('set_role_action_rights', { roleId: w.roleId, blocked: [] }));
  assert.deepEqual(w.blocked(), []);
});

test('before the first invitation nothing is asked, so nothing is said about a way back', () => {
  const b = book(false);
  assert.equal(ok(block(b)).noWayBack, undefined);
  ok(b.run('set_role_area', { roleId: b.roleId, rights: { unblock: ['approve_vendor_bill'] } }));
});

test('in the view of a role the caller holds no right of a group, whatever they were given', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const port = bindPort(deps.store);
  assert.equal(port.hasGrant(groupId, 'studio', 'group.view'), true, 'control');
  withinRoleView({ workspaceId: companies[0], actor: 'studio', roleId: 'viewer' }, () => {
    assert.equal(port.hasGrant(groupId, 'studio', 'group.view'), false);
    assert.equal(port.grantRow(groupId, 'studio', 'group.view'), undefined);
  });
  assert.equal(port.hasGrant(groupId, 'studio', 'group.view'), true, 'and afterwards as before');
});
