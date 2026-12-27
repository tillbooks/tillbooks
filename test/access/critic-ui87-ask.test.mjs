/**
 * A non-author critic's probes on «Zugriff» C, the question field (US-A24.88, US-A24.89), first run on c5c69acfd5. REPAIRED: red then, green since.
 * HELD tests are what an attack did not break. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned } from '../../dist/api/agent-gate.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const ok = (r, why = '') => {
  assert.equal(r.ok, true, `${why} ${JSON.stringify(r)}`);
  return r;
};
function book(roles = {}, people = {}) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (name, input = {}, who = deps) => runGoverned(who, getAction(name), { workspaceId, ...input });
  const as = (name) => {
    const id = resolveServedActor(deps.store, `${name}@muster.example`);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const role = {};
  const ids = {};
  for (const [name, capabilities] of Object.entries(roles)) role[name] = ok(run('define_role', { name, capabilities, idempotencyKey: `r-${++n}` })).roleId;
  for (const [name, r] of Object.entries(people)) {
    const inv = ok(run('invite_member', { email: `${name}@muster.example`, role: role[r] ?? r, idempotencyKey: `i-${++n}` }));
    ok(getAction('accept_invite').run(as(name), { token: inv.token }));
    ids[name] = inv.memberId;
  }
  const set = (key, value) => ok(run('settings_set', { key, value, idempotencyKey: `s-${++n}` }));
  return { deps, workspaceId, run, as, role, ids, set };
}
const by = (r, kind) => r.proposals.find((p) => p.kind === kind);

// ---- C ------------------------------------------------------------------------------------------------------------

const BLOCKED = () => {
  const b = book({ Einkauf: ['read_master_data', 'read_books', 'read_sales', 'post', 'send'], Versand: ['read_master_data', 'read_books', 'read_sales', 'send'] }, { anna: 'Einkauf' });
  b.set('access.action_rights', 'on');
  ok(b.run('set_role_action_rights', { roleId: b.role.Einkauf, blocked: ['send_invoice'] }));
  return b;
};
const maySend = (b) => b.run('send_invoice', { invoiceId: 'x', idempotencyKey: `z-${++n}` }, b.as('anna')).actionBlocked !== true;

test('REPAIRED C-1: a need that only withdraws proposes another role that lifts a blocked activity, and does not say so', () => {
  const b = BLOCKED();
  assert.equal(maySend(b), false);
  const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['post'] })), 'role');
  if (p === undefined) return; // no such way offered: closed.
  assert.deepEqual([p.give, p.refused], [[], undefined]);
  ok(b.run(p.action, p.input));
  assert.ok(!maySend(b) || JSON.stringify(p).includes('send_invoice'), 'anna may send now, and the proposal said it gives nothing');
});

test('HELD: the other two ways keep the block', () => {
  for (const kind of ['change', 'new_role']) {
    const b = BLOCKED();
    const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['post'] })), kind);
    ok(b.run(p.action, { ...p.input, ...(kind === 'new_role' ? { name: 'Neu', idempotencyKey: 'neu' } : {}) }));
    assert.equal(maySend(b), false, kind);
  }
});

test('C-2, the engine half: under `refuse` a need that ends a pair answers noWayBack, and its way back is refused', () => {
  const b = book({ Alles: ['read_books', 'post', 'review'] }, { anna: 'Alles', beat: 'Alles' });
  b.set('access.sod_mode', 'refuse');
  const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['review'] })), 'change');
  const r = ok(b.run(p.action, p.input));
  assert.deepEqual(r.noWayBack, ['post+review']);
  assert.equal(b.run('set_role_area', { roleId: b.role.Alles, rights: { give: r.taken, take: r.given } }).error, 'sod_conflict');
});

test('DEFECT C-2, the engine half: the ways through set_role and copy_role are refused backwards too, and their answers do not say so', () => {
  for (const kind of ['role', 'new_role']) {
    const b = book({ Alles: ['read_books', 'post', 'review'], Klein: ['read_books', 'post'] }, { anna: 'Alles' });
    b.set('access.sod_rules', 'post+review');
    b.set('access.sod_mode', 'refuse');
    const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['review'] })), kind);
    const r = ok(b.run(p.action, { ...p.input, ...(kind === 'new_role' ? { name: 'Neu', idempotencyKey: 'neu' } : {}) }));
    assert.equal(b.run('set_role', { memberId: b.ids.anna, role: b.role.Alles }).error, 'sod_conflict');
    assert.deepEqual(r.noWayBack, ['post+review'], kind);
  }
});

test('HELD: a copy the engine refuses only at the seat (a manager names herself) leaves no role behind', () => {
  const b = book({ Leitung: ['manage_members', 'read_members', 'read_master_data'], Lager: ['read_master_data'] }, { mara: 'Leitung' });
  const roles = () => ok(b.run('list_roles')).roles.map((r) => r.id);
  const before = roles();
  ok(b.run('copy_role', { fromRoleId: b.role.Lager, name: 'Ohne Person', idempotencyKey: 'ohne' }, b.as('mara')), 'the role alone is allowed');
  const r = b.run('copy_role', { fromRoleId: b.role.Lager, name: 'Neu', memberId: b.ids.mara, idempotencyKey: 'neu' }, b.as('mara'));
  assert.equal(r.error, 'self_bound', JSON.stringify(r));
  assert.equal(roles().length, before.length + 1);
});

test('REPAIRED C-3: an agent is told «refused» for a way that explain_permission and the call itself make a Vorschlag', () => {
  const b = book({ Lager: ['read_master_data'] }, { anna: 'Lager' });
  const agent = { ...b.deps, actor: 'agent' };
  const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['read_sales'] }, agent)), 'change');
  assert.equal(b.run(p.action, p.input, agent).drafted, true);
  assert.equal(p.refused, undefined);
});

test('REPAIRED C-4: who may manage and not read people learns a role and its rights from the plan', () => {
  const b = book({ Nur: ['manage_members'], Lager: ['read_master_data'] }, { mara: 'Nur', anna: 'Lager' });
  assert.equal(b.run('list_members', {}, b.as('mara')).error, 'permission_denied');
  assert.equal(b.run('list_roles', {}, b.as('mara')).error, 'permission_denied');
  assert.equal(b.run('plan_access_need', { memberId: b.ids.anna, may: ['pay'] }, b.as('mara')).error, 'permission_denied');
});

const own = (changes) => {
  const b = book({}, { mara: 'owner', anna: 'viewer' });
  return b.run('set_members', { changes: changes.map(([who, c]) => ({ memberId: b.ids[who], ...c })) }, b.as('mara'));
};
test('HELD: the own role or pause in any order is written last', () => {
  for (const mine of [{ role: 'viewer' }, { suspended: true }]) {
    for (const list of [[['mara', mine], ['anna', { role: 'bookkeeper' }]], [['anna', { role: 'bookkeeper' }], ['mara', mine]]]) assert.equal(ok(own(list)).changed, 2);
  }
});
test('REPAIRED C-5: the own last day that is already over is written first, and the own role before the own last day', () => {
  ok(own([['anna', { role: 'bookkeeper' }], ['mara', { expiresOn: '2026-07-15' }]]));
  ok(own([['mara', { role: 'viewer', expiresOn: '2099-01-31' }]]));
});

test('an archived role is never a way, and a role that blocks one activity more is none either', () => {
  const b = book({ Einkauf: ['read_master_data', 'read_books', 'post'], Lesen: ['read_master_data', 'read_books'] }, { anna: 'Einkauf' });
  b.set('access.action_rights', 'on');
  const way = () => by(ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['post'] })), 'role')?.roleId;
  assert.equal(way(), b.role.Lesen);
  ok(b.run('set_role_action_rights', { roleId: b.role.Lesen, blocked: ['list_accounts'] }));
  assert.notEqual(way(), b.role.Lesen);
  ok(b.run('set_role_action_rights', { roleId: b.role.Lesen, blocked: [] }));
  assert.equal(way(), b.role.Lesen);
  ok(b.run('archive_role', { roleId: b.role.Lesen, idempotencyKey: `a-${++n}` }));
  assert.notEqual(way(), b.role.Lesen);
});

test('an agent is still told that the pairs would refuse its Vorschlag', () => {
  const b = book({ Buchen: ['read_books', 'post'] }, { anna: 'Buchen' });
  b.set('access.sod_mode', 'refuse');
  const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['review'] }, { ...b.deps, actor: 'agent' })), 'change');
  assert.equal(p.refused, 'sod_conflict');
});
