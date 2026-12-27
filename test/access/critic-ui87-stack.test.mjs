/**
 * Non-author probes on the stack of «Zugriff» C (question field), B (comparison) and the eye on a role (US-A24.88 to .90,
 * US-A24.32), head dc6a8759b6. A test named DEFECT asserts what should be and is marked `todo` while it is red.
 * HELD tests are what an attack did not break. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned } from '../../dist/api/agent-gate.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_IDS } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { groupFile, makeGroup, seatPerson } from '../konzern/fixture.mjs';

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

test('REPAIRED C-2, the engine half: the ways through set_role and copy_role are refused backwards too, and their answers do not say so', () => {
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

// ---- The eye ------------------------------------------------------------------------------------------------------

test('HELD: every read of the registry, without input: a view answers as a real member of that role does, and writes nothing', () => {
  const half = CAPABILITY_IDS.filter((_, i) => i % 2 === 0);
  const other = CAPABILITY_IDS.filter((_, i) => i % 2 === 1);
  const b = book({ Leer: ['tasks.read'], Halb: half, Rest: other }, { leo: 'Leer', hanna: 'Halb', rolf: 'Rest', vera: 'viewer' });
  b.set('access.preview_as_role', 'on');
  const changes = () => b.deps.store.db.prepare('SELECT total_changes() AS n').get().n;
  // The caller stays the caller: these name them. preview_feedback asks the machine, not the role.
  const NAMES = new Set(['whoami', 'workspace_brief', 'preview_feedback']);
  let seen = 0;
  for (const a of ACTIONS) {
    if (a.kind !== 'read' || a.inputSchema?.properties?.workspaceId === undefined || NAMES.has(a.name)) continue;
    for (const [person, role] of [['leo', b.role.Leer], ['hanna', b.role.Halb], ['rolf', b.role.Rest], ['vera', 'viewer']]) {
      const before = changes();
      const view = b.run(a.name, { asRole: role });
      assert.equal(changes(), before, `${a.name} writes`);
      const real = b.run(a.name, {}, b.as(person));
      assert.deepEqual([view.ok, view.error, view.capability], [real.ok, real.error, real.capability], `${a.name} as ${person}`);
      seen += 1;
    }
  }
  assert.ok(seen > 2000, String(seen));
});

test('REPAIRED E-5: the view names the group and its depth to a role whose members are told neither (`ic_vat_map_list` asks group_grant)', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  seatPerson(deps, companies[0], 'p-vera', 'vera@muster-holding.ch', 'viewer');
  ok(runGoverned(deps, getAction('settings_set'), { workspaceId: companies[0], key: 'access.preview_as_role', value: 'on', idempotencyKey: 'on' }));
  // What the row in Einstellungen › Bereiche reads in the view: it names the group, so its control is there.
  const row = ok(runGoverned(deps, getAction('ic_vat_map_list'), { workspaceId: companies[0], asRole: 'viewer' }));
  const real = ok(runGoverned({ ...deps, actor: 'p-vera' }, getAction('ic_vat_map_list'), { workspaceId: companies[0] }));
  assert.equal(real.seat?.groupId ?? real.groupOff?.groupId, undefined, 'a real viewer is told no group');
  assert.equal(row.seat?.groupId ?? row.groupOff?.groupId, undefined, 'and the view tells it');
  assert.equal(groupId.length > 0, true);
});

// The Studio half is app/src/app/critic-ui87-role-view.test.tsx: its client sends this call without asRole, under «Nur Ansicht».
test('E-1, the engine half: the same call with asRole is refused, without it is carried out', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const input = { groupId, key: 'group.depth', value: 'intercompany', idempotencyKey: 'tief' };
  assert.equal(runGoverned(deps, getAction('group_setting_set'), { ...input, asRole: 'viewer' }).error, 'preview_read_only');
  ok(runGoverned(deps, getAction('group_setting_set'), input));
  assert.equal(ok(runGoverned(deps, getAction('group_get'), { groupId })).settings['group.depth'], 'intercompany');
});

test('REPAIRED E-2: a read across companies with asRole answers the caller\'s own figures and names no view', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const period = { groupId, periodStart: '2026-01-01', periodEnd: '2026-12-31' };
  const mine = ok(runGoverned(deps, getAction('group_report'), period));
  // Not a role at all, the setting off, and still the full report.
  const r = runGoverned(deps, getAction('group_report'), { ...period, asRole: 'gibt-es-nicht' });
  assert.notDeepEqual(r, mine);
});

test('REPAIRED E-3: in a book with one person a blocked activity of the role reads as open in the view', () => {
  const b = book({ Buchen: ['read_books'] });
  b.set('access.preview_as_role', 'on');
  b.set('access.action_rights', 'on');
  ok(b.run('set_role_action_rights', { roleId: b.role.Buchen, blocked: ['list_accounts'] }));
  assert.equal(b.run('list_accounts', { asRole: b.role.Buchen }).actionBlocked, true);
});

test('REPAIRED E-4: the agent\'s record of a read in a view does not say it was one', () => {
  const b = book({ Leer: ['tasks.read'] }, { leo: 'Leer' });
  b.set('access.preview_as_role', 'on');
  const r = b.run('list_accounts', { asRole: b.role.Leer }, { ...b.deps, actor: 'agent' });
  assert.equal(r.error, 'permission_denied');
  const row = b.deps.store.db.prepare('SELECT * FROM agent_call ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(row.verb, 'list_accounts');
  assert.ok(JSON.stringify(row).includes(b.role.Leer), JSON.stringify(row));
});

test('HELD: two calls at once on the async door, and a wrapped read: nothing of a view reaches the other', async () => {
  const { runGovernedAsync } = await import('../../dist/api/agent-gate.js');
  const b = book({ Leer: ['tasks.read'] }, { leo: 'Leer' });
  b.set('access.preview_as_role', 'on');
  const go = (extra) => runGovernedAsync(b.deps, getAction('list_accounts'), { workspaceId: b.workspaceId, ...extra });
  const all = await Promise.all([go({ asRole: b.role.Leer }), go({}), go({ asRole: b.role.Leer }), go({})]);
  assert.deepEqual(all.map((r) => r.ok), [false, true, false, true]);
});
