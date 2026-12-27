/**
 * A24 US-A24.32, the eye on a role: `asRole` beside a read, driven through the door every transport uses (`runGoverned`).
 *
 * What must BITE: a view never shows more than the caller may see and never more than the role may see; a write is refused
 * whoever asks; only somebody who manages access, in this book, with the switch on, opens one; nothing of the view stays
 * after the read; another person's rights and another company are not touched by it. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned, runGovernedAsync } from '../../dist/api/agent-gate.js';
import { ACTIONS, getAction, wiredContext } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_IDS, resolveCapabilities, withinRoleView } from '../../dist/core/access/index.js';
import { SETTINGS_SECTIONS_KEY, getSetting, liveSettingsAreaGrant } from '../../dist/core/settings/settings.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const ok = (r, why = '') => {
  assert.equal(r.ok, true, `${why} ${JSON.stringify(r)}`);
  return r;
};
const sorted = (xs) => [...xs].sort();
let n = 0;

function book(people = {}, { on = true } = {}) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const as = (name) => {
    const id = resolveServedActor(deps.store, `${name}@muster.example`);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const run = (name, input = {}, who = deps) => runGoverned(who, getAction(name), { workspaceId, ...input });
  const ids = {};
  for (const [name, role] of Object.entries({ rita: 'viewer', ...people })) {
    const inv = ok(run('invite_member', { email: `${name}@muster.example`, role, idempotencyKey: `inv-${name}` }));
    ok(getAction('accept_invite').run(as(name), { token: inv.token }));
    ids[name] = inv.memberId;
  }
  if (on) ok(run('settings_set', { key: 'access.preview_as_role', value: 'on', idempotencyKey: `s-${++n}` }));
  return { deps, workspaceId, run, as, ids };
}
const role = (b, name, capabilities) => ok(b.run('define_role', { name, capabilities, idempotencyKey: `r-${++n}` })).roleId;

test('every right, in and out of the role: the view answers yes exactly where both say yes', () => {
  const b = book({ mara: 'viewer' });
  const half = CAPABILITY_IDS.filter((_, i) => i % 2 === 0);
  const seen = role(b, 'Gesehen', half);
  const third = [...CAPABILITY_IDS.filter((_, i) => i % 3 === 0), 'manage_members'];
  const mine = role(b, 'Verwaltung', third);
  ok(b.run('set_role', { memberId: b.ids.mara, role: mine }));
  const both = half.filter((c) => third.includes(c));
  const who = ok(b.run('whoami', { asRole: seen }, b.as('mara')));
  assert.deepEqual(sorted(who.capabilities), sorted(both));
  assert.deepEqual([who.role, who.viewingAs, who.memberId], [seen, seen, b.ids.mara], 'the person stays the person');
  const plain = ok(b.run('whoami', {}, b.as('mara')));
  assert.deepEqual([sorted(plain.capabilities), plain.viewingAs], [sorted(new Set(third)), undefined], 'nothing of the view stays');
});

test('a read the role may not do is refused in the view, naming the role, and one the caller may not do stays refused', () => {
  const b = book({ mara: 'viewer' });
  const kasse = role(b, 'Nur Aufgaben', ['tasks.read']);
  ok(b.run('list_accounts'));
  const r = b.run('list_accounts', { asRole: kasse });
  assert.equal(r.error, 'permission_denied', JSON.stringify(r));
  assert.equal(r.role, kasse);
  ok(b.run('list_accounts'), 'and afterwards the owner reads as before');
  // A manager without the books looks as a role that has them: still no books.
  const mine = role(b, 'Verwaltung', ['read_members', 'manage_members']);
  ok(b.run('set_role', { memberId: b.ids.mara, role: mine }));
  const wide = role(b, 'Alles', [...CAPABILITY_IDS]);
  assert.equal(b.run('list_accounts', {}, b.as('mara')).error, 'permission_denied');
  assert.equal(b.run('list_accounts', { asRole: wide }, b.as('mara')).error, 'permission_denied', 'a view gives nothing');
  assert.equal(b.run('list_accounts', { asRole: 'owner' }, b.as('mara')).error, 'permission_denied', 'the owner role neither');
  assert.deepEqual(sorted(ok(b.run('whoami', { asRole: 'owner' }, b.as('mara'))).capabilities), ['manage_members', 'read_members']);
});

test('every write of the registry is refused in a view, before anything of it runs', () => {
  const b = book();
  const count = () => b.deps.store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = count();
  let writes = 0;
  for (const a of ACTIONS) {
    if (a.kind === 'read') continue;
    writes += 1;
    assert.equal(runGoverned(b.deps, a, { workspaceId: b.workspaceId, asRole: 'viewer' }).error, 'preview_read_only', a.name);
  }
  assert.ok(writes > 500, String(writes));
  assert.equal(count(), before, 'not one row was touched');
  assert.equal(runGoverned(b.deps, getAction('create_workspace'), { name: 'X', asRole: 'viewer' }).error, 'preview_read_only', 'also without a workspace');
});

test('who may open a view: a manager of this book, with the switch on, for a role that exists here', () => {
  const b = book({ anna: 'bookkeeper' }, { on: false });
  assert.equal(b.run('whoami', { asRole: 'viewer' }).error, 'preview_off');
  assert.equal(b.run('whoami', { asRole: 'viewer' }, b.as('anna')).error, 'permission_denied', 'without the right the switch is not told');
  ok(b.run('settings_set', { key: 'access.preview_as_role', value: 'on', idempotencyKey: 'on' }));
  assert.equal(b.run('whoami', { asRole: 'viewer' }, b.as('anna')).error, 'permission_denied');
  assert.equal(b.run('whoami', { asRole: 'chef' }).error, 'role_not_found');
  for (const bad of ['', 7, null, ['viewer']]) assert.equal(b.run('whoami', { asRole: bad }).error, 'invalid_input', JSON.stringify(bad));
  const gone = role(b, 'Weg', ['tasks.read']);
  ok(b.run('archive_role', { roleId: gone, idempotencyKey: 'a' }));
  assert.equal(b.run('whoami', { asRole: gone }).error, 'role_not_found');
});

test('one book (§H-TENANT): a role of another company is none here, and a read across companies shows only this one', () => {
  const b = book();
  const other = mintWorkspace(b.deps, 'Andere Muster GmbH', 'ws-2').workspaceId;
  const there = ok(runGoverned(b.deps, getAction('define_role'), { workspaceId: other, name: 'Dort', capabilities: ['read_books'], idempotencyKey: 'd' })).roleId;
  assert.equal(b.run('whoami', { asRole: there }).error, 'role_not_found');
  const scope = { workspaceId: b.workspaceId, actor: 'studio', roleId: 'viewer' };
  const inside = withinRoleView(scope, () => ok(getAction('whoami').run(b.deps, { workspaceId: other })));
  assert.equal(inside.viewingAs, undefined);
  assert.equal(withinRoleView(scope, () => getAction('list_accounts').run(b.deps, { workspaceId: other })).error, 'permission_denied', 'the caller\'s own seat elsewhere is shut while a view is open');
});

test('another person\'s rights inside the view are that person\'s own', () => {
  const b = book({ anna: 'bookkeeper' });
  const list = (extra) => ok(b.run('list_members', extra)).members.map((m) => [m.memberId, m.role]);
  const reader = role(b, 'Leserin', ['read_members']);
  assert.deepEqual(list({ asRole: reader }), list({}));
  // The caller switched the agent's setting areas on and still may: the setting is in force in the view as outside it.
  ok(b.run('settings_set', { key: SETTINGS_SECTIONS_KEY, value: 'verkauf', idempotencyKey: 'sec' }));
  const ctx = wiredContext(b.deps, b.workspaceId);
  const live = liveSettingsAreaGrant(ctx);
  assert.notEqual(live, null);
  assert.deepEqual(withinRoleView({ workspaceId: b.workspaceId, actor: 'studio', roleId: reader }, () => liveSettingsAreaGrant(ctx)), live);
});

test('an activity the role blocks reads as blocked in the view, the caller\'s own block stays', () => {
  const b = book();
  ok(b.run('settings_set', { key: 'access.action_rights', value: 'on', idempotencyKey: 'ar' }));
  const id = role(b, 'Buchen', ['read_books']);
  ok(b.run('set_role_action_rights', { roleId: id, blocked: ['list_accounts'] }));
  const r = b.run('list_accounts', { asRole: id });
  assert.equal(r.error, 'permission_denied', JSON.stringify(r));
  assert.deepEqual([r.actionBlocked, r.role], [true, id]);
  ok(b.run('list_accounts'));
});

test('the agent reads as a role and never past its own seat; a view leaves no draft and no state behind', async () => {
  const b = book();
  const agent = { ...b.deps, actor: 'agent' };
  const id = role(b, 'Nur Aufgaben', ['tasks.read']);
  const own = ok(b.run('whoami', {}, agent));
  const who = b.run('whoami', { asRole: id }, agent);
  if (own.capabilities.includes('manage_members')) {
    assert.deepEqual(ok(who).capabilities, ['tasks.read']);
    assert.deepEqual([who.agentDial, who.viewingAs], [undefined, id]);
  } else assert.equal(who.error, 'permission_denied');
  assert.equal(b.run('define_role', { name: 'X', capabilities: ['tasks.read'], idempotencyKey: 'x', asRole: id }, agent).error, 'preview_read_only');
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(b.workspaceId).n, 0);
  assert.equal((await runGovernedAsync(b.deps, getAction('list_accounts'), { workspaceId: b.workspaceId, asRole: id })).error, 'permission_denied');
  assert.throws(() => withinRoleView({ workspaceId: b.workspaceId, actor: 'studio', roleId: id }, () => { throw new Error('mitten drin'); }), /mitten drin/);
  ok(b.run('list_accounts'), 'an exception closes the view');
});

test('the shipped roles: the view of each opens what the role holds', () => {
  const b = book();
  for (const r of ok(b.run('list_roles')).roles) {
    const who = ok(b.run('whoami', { asRole: r.id }), r.id);
    assert.deepEqual(sorted(who.capabilities), sorted(resolveCapabilities(b.deps.store, b.workspaceId, r.id)), r.id);
  }
});

test('both doors carry it: REST and the wrapping verbs, also in a book that refuses unknown fields', () => {
  const b = book();
  for (const k of ['mcp.unknown_fields_studio', 'mcp.unknown_fields_agent']) ok(b.run('settings_set', { key: k, value: 'refuse', idempotencyKey: `s-${++n}` }));
  const rest = (name, input) => handleRest(name, { workspaceId: b.workspaceId, ...input }, b.deps).body;
  const seen = role(b, 'Nur Aufgaben', ['tasks.read']);
  assert.deepEqual(ok(rest('whoami', { asRole: seen })).capabilities, ['tasks.read']);
  assert.equal(ok(rest('list_accounts', {})).warnings, undefined);
  assert.equal(rest('list_accounts', { asRole: seen }).error, 'permission_denied');
  assert.equal(rest('settings_set', { asRole: seen, key: 'mcp.unknown_fields_agent', value: 'warn', idempotencyKey: 'x' }).error, 'preview_read_only');

  // A verb that runs another one is no way round it: the inner write is refused, the inner read reads as the role.
  const write = { workspaceId: b.workspaceId, key: 'mcp.unknown_fields_agent', value: 'warn', idempotencyKey: 'y' };
  const wrapped = (name, args, outer = {}) => rest('call_tool', { ...outer, name, args });
  assert.equal(wrapped('settings_set', { ...write, asRole: seen }).error, 'preview_read_only');
  assert.equal(wrapped('settings_set', write, { asRole: seen }).error, 'preview_read_only');
  assert.equal(wrapped('list_accounts', { workspaceId: b.workspaceId, asRole: seen }).error, 'permission_denied');
  assert.deepEqual(ok(wrapped('whoami', { workspaceId: b.workspaceId, asRole: seen })).capabilities, ['tasks.read']);
  assert.equal(getSetting(wiredContext(b.deps, b.workspaceId), 'mcp.unknown_fields_agent'), 'refuse', 'nothing was written');
});

test('a role is one company\'s: a read that names no company is refused, except what TILL ships and the list of companies; a read of another one is refused', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const other = mintWorkspace(deps, 'Muster Zwei AG', 'ws-2').workspaceId;
  for (const id of [workspaceId, other]) getAction('settings_set').run(deps, { workspaceId: id, key: 'access.preview_as_role', value: 'on', idempotencyKey: `on-${id}` });
  const free = ACTIONS.filter((a) => a.kind === 'read' && a.inputSchema?.properties?.workspaceId === undefined).map((a) => a.name);
  const answered = free.filter((name) => runGoverned(deps, getAction(name), { asRole: 'viewer', asRoleIn: workspaceId }).error !== 'preview_one_company');
  assert.deepEqual(answered.sort(), ['get_api_catalog', 'get_concept', 'list_concepts', 'list_workspaces', 'migration_get_extraction_guide', 'migration_list_extraction_guides', 'migration_list_locale_packs', 'migration_list_source_adapters']);
  assert.ok(free.length > answered.length);
  const read = (input) => runGoverned(deps, getAction('list_accounts'), { asRole: 'viewer', ...input });
  assert.equal(read({ workspaceId, asRoleIn: workspaceId }).ok, true);
  assert.equal(read({ workspaceId: other, asRoleIn: workspaceId }).error, 'preview_one_company');
  assert.equal(read({ workspaceId: other }).ok, true, 'left out, the view is the company the call names');
});
