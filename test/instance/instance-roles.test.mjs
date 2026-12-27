// @ts-check
/**
 * M01 US-M01.46 to .49 and .52 (R1): the instance roles, their two homes, the reads, the self answer and the four keys.
 * The hostile half is `instance-roles-attacks.test.mjs`; the named walks are `instance-roles-scenarios.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { openAccessGate } from '../../dist/core/access/accessGate.js';
import { INSTANCE_RIGHTS, INSTANCE_VIEWS } from '../../dist/core/instance/index.js';
import { assign, call, day, FULL, instanceState, k, must, NONE, plantEntry, plantRole, refused, role, rolesWorld, seat, unassign, userId } from './support.mjs';

const ADMIN = 'instance_admin';
const ADMINS = 'instance.admins';
const set = (/** @type {any} */ deps, /** @type {string} */ key, /** @type {unknown} */ value, more = {}) => call(deps, 'instance_settings_set', { key, value, ...more, idempotencyKey: k() });
const admins = (/** @type {any} */ deps) => must(deps, 'instance_settings_get', { key: ADMINS }).setting.value;
const entries = (/** @type {any} */ deps, roleId = ADMIN) => must(deps, 'instance_role_get', { roleId }).role.entries;
const log = (/** @type {any} */ deps, /** @type {string | undefined} */ roleId = undefined) => must(deps, 'instance_role_history', roleId === undefined ? {} : { roleId }).changes;

// --- define, reshape, retire (US-M01.47) ---------------------------------------------------------------------------

test('no custom role: the built-in role only, answered by instance.admins', () => {
  const { anna } = rolesWorld();
  const { roles } = must(anna, 'instance_role_list');
  assert.equal(roles.length, 1);
  assert.deepEqual([roles[0].roleId, roles[0].builtin, roles[0].views, roles[0].holders], [ADMIN, true, null, 2]);
  assert.deepEqual(roles[0].rights, INSTANCE_RIGHTS);
  assert.deepEqual(roles[0].entries.map((/** @type {any} */ e) => e.id), ['admins:anna@muster.example', 'admins:beat@muster.example']);
  assert.equal(roles[0].entries[0].assignedBy, 'file_holder');
  assert.equal(roles[0].entries[0].identity.displayName, 'Anna');
});

test('define is absolute, a reshape logs before and after, the same definition records nothing, a retired role revives', () => {
  const { anna } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read'], { views: ['operations'] });
  assert.match(id, /^irole_/);
  const again = must(anna, 'instance_role_define', { roleId: id, name: ' Betrieb ', rights: ['operations_read'], views: ['operations'], idempotencyKey: k() });
  assert.deepEqual([again.changed, again.changeId], [false, null]);
  const shaped = must(anna, 'instance_role_define', { roleId: id, name: 'Betrieb', rights: ['people_read', 'operations_read'], idempotencyKey: k(), reason: 'auch Personen' });
  assert.deepEqual([shaped.rights, shaped.views], [['people_read', 'operations_read'], null], 'vocabulary order; no views given: no list');
  const gone = must(anna, 'instance_role_retire', { roleId: id, idempotencyKey: k() });
  assert.deepEqual([gone.retired, gone.changed], [true, true]);
  assert.equal(must(anna, 'instance_role_retire', { roleId: id, idempotencyKey: k() }).changed, false);
  assert.equal(assign(anna, id, 'ivo@muster.example').error, 'role_not_found', 'a retired role is given to nobody');
  const back = must(anna, 'instance_role_define', { roleId: id, name: 'Betrieb', rights: ['operations_read'], idempotencyKey: k() });
  assert.deepEqual([back.retired, back.changed], [false, true]);
  assert.deepEqual(log(anna, id).map((/** @type {any} */ c) => c.kind), ['define', 'retire', 'redefine', 'define']);
  const reshape = log(anna, id)[2];
  assert.deepEqual([reshape.before.rights, reshape.after.rights, reshape.reason, reshape.adminBy, reshape.roles], [['operations_read'], ['people_read', 'operations_read'], 'auch Personen', 'instance_admins', [ADMIN]]);
});

test('what a definition refuses, each with nothing written', () => {
  const { host, anna } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  const define = (/** @type {Record<string, unknown>} */ input, /** @type {Record<string, unknown>} */ expected) => refused(anna, 'instance_role_define', input, expected);
  define({ name: ' ', rights: ['roles_read'] }, { error: 'invalid_input', field: 'name' });
  define({ name: 'x'.repeat(81), rights: ['roles_read'] }, { error: 'invalid_input', field: 'name' });
  define({ name: 'BETRIEB', rights: ['roles_read'] }, { error: 'invalid_input', field: 'name', reason: 'taken' });
  define({ name: 'instanz-admin', rights: ['roles_read'] }, { error: 'invalid_input', field: 'name', reason: 'taken' });
  define({ name: 'Leer', rights: [] }, { error: 'invalid_input', field: 'rights' });
  for (const right of ['roles_manage', 'full_admin', 'read_books', 'manage_members']) define({ name: 'X', rights: [right] }, { error: 'unknown_capability', level: 'instance', right });
  for (const area of ['people', 'companies', 'signin', 'operations']) {
    define({ name: 'X', rights: [`${area}_manage`] }, { error: 'unknown_capability', level: 'instance', reason: 'not_delegable_yet' });
  }
  define({ name: 'X', rights: ['roles_read'], views: ['alles'] }, { error: 'invalid_input', field: 'views' });
  define({ roleId: ADMIN, name: 'X', rights: ['roles_read'] }, { error: 'builtin_fixed', level: 'instance' });
  define({ roleId: 'irole_nie', name: 'X', rights: ['roles_read'] }, { error: 'role_not_found', level: 'instance' });
  refused(anna, 'instance_role_retire', { roleId: ADMIN }, { error: 'builtin_fixed' });
  refused(anna, 'instance_role_retire', { roleId: 'irole_nie' }, { error: 'role_not_found' });
  assert.equal(assign(anna, id, 'ivo@muster.example').ok, true);
  refused(anna, 'instance_role_retire', { roleId: id }, { error: 'role_in_use', holders: 1 });
  // A workspace role never names an instance right.
  assert.equal(call(host, 'define_role', { workspaceId: 'ws-roles', name: 'X', capabilities: ['operations_read'], idempotencyKey: k() }).ok, false);
});

// --- the two homes (US-M01.46) -------------------------------------------------------------------------------------

test('an entry of the built-in role lives in one home: a date moves it to the table, an open end moves it back', () => {
  // Mutants: skip the list write on a dated assign (live twice), or skip the row close on an open one.
  const { anna, beat } = rolesWorld();
  const dated = assign(anna, ADMIN, 'beat@muster.example', { until: day(30) });
  assert.deepEqual([dated.home, dated.replaced, dated.until], ['assignment', 'admins:beat@muster.example', day(30)]);
  assert.match(dated.assignmentId, /^irole_a_/);
  assert.deepEqual(admins(anna), ['anna@muster.example']);
  const me = call(beat, 'instance_whoami');
  assert.deepEqual([me.adminBy, me.fullAdmin, me.rights.length, me.rights[0].until], ['instance_admins', false, 9, day(30)]);
  assert.equal(entries(anna).filter((/** @type {any} */ e) => e.value === 'beat@muster.example').length, 1);
  const shorter = assign(anna, ADMIN, 'beat@muster.example', { until: day(10) });
  assert.deepEqual([shorter.replaced, shorter.changed], [dated.assignmentId, true]);
  assert.equal(assign(anna, ADMIN, 'beat@muster.example', { until: day(10) }).changed, false, 'the same entry is absolute');
  const open = assign(anna, ADMIN, 'beat@muster.example');
  assert.deepEqual([open.home, open.assignmentId, open.replaced], ['admins', 'admins:beat@muster.example', shorter.assignmentId]);
  assert.deepEqual(admins(anna), ['anna@muster.example', 'beat@muster.example']);
  assert.equal(entries(anna).filter((/** @type {any} */ e) => e.value === 'beat@muster.example').length, 1);
  assert.equal(call(beat, 'instance_whoami').fullAdmin, true);
  // One change of the role log per act, each with the entry it replaced.
  assert.deepEqual(log(anna, ADMIN).slice(0, 3).map((/** @type {any} */ c) => [c.kind, c.before.until, c.after.until]), [['assign', day(10), null], ['assign', day(30), day(10)], ['assign', null, day(30)]]);
});

test('instance.admins shows both homes, and adding a dated address there closes its row', () => {
  // Mutant: drop the row close in applyAdmins -> beat stands twice.
  const { anna } = rolesWorld();
  const row = assign(anna, ADMIN, 'beat@muster.example', { until: day(30) }).assignmentId;
  const view = must(anna, 'instance_settings_get', { key: ADMINS }).setting;
  assert.deepEqual(view.value, ['anna@muster.example'], 'the value stays the e-mail list');
  assert.deepEqual(view.entries[1], { email: 'beat@muster.example', kind: 'human', home: 'assignment', id: row, by: 'email', value: 'beat@muster.example', until: day(30) });
  assert.deepEqual(view.entries[0], { email: 'anna@muster.example', kind: 'human' }, 'a list line keeps its shape');
  assert.equal(set(anna, ADMINS, ['anna@muster.example', 'beat@muster.example']).ok, true);
  assert.deepEqual(entries(anna).map((/** @type {any} */ e) => e.id), ['admins:anna@muster.example', 'admins:beat@muster.example']);
  assert.equal(log(anna, ADMIN)[0].before.id, row);
});

test('the settings route writes the role log too, one row per line it adds or takes away', () => {
  // Mutant: drop the log calls of applyAdmins.
  const { host, anna, ivo } = rolesWorld();
  assert.deepEqual(log(anna, ADMIN).map((/** @type {any} */ c) => [c.kind, c.after?.value]), [['assign', 'beat@muster.example'], ['assign', 'anna@muster.example']]);
  assert.equal(set(anna, ADMINS, ['anna@muster.example', 'ivo@muster.example'], { reason: 'Wechsel' }).ok, true);
  assert.deepEqual(log(anna, ADMIN).slice(0, 2).map((/** @type {any} */ c) => [c.kind, (c.after ?? c.before).value, c.reason]), [['assign', 'ivo@muster.example', 'Wechsel'], ['unassign', 'beat@muster.example', 'Wechsel']]);
  assert.equal(entries(ivo).find((/** @type {any} */ e) => e.value === 'ivo@muster.example').assignedBy, anna.actor);
  must(host, 'instance_settings_reset', { key: ADMINS, idempotencyKey: k() });
  assert.deepEqual(log(host, ADMIN).slice(0, 2).map((/** @type {any} */ c) => c.kind), ['unassign', 'unassign']);
});

test('unassign by row id and by admins:<address>; taking it again settles, an id nobody ever had is refused', () => {
  const { host, anna, beat, ivo } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  const row = assign(anna, id, 'ivo@muster.example').assignmentId;
  assert.deepEqual([unassign(anna, row).removed, unassign(anna, row).changed], [true, false]);
  assert.equal(call(ivo, 'instance_whoami').adminBy, null);
  assert.equal(unassign(anna, 'admins: Beat@muster.example ').changed, true);
  assert.equal(call(beat, 'instance_whoami').adminBy, null);
  assert.equal(unassign(anna, 'admins:beat@muster.example').changed, false);
  refused(anna, 'instance_role_unassign', { assignmentId: 'admins:nie@muster.example' }, { error: 'invalid_input', field: 'assignmentId', reason: 'not_found' });
  refused(anna, 'instance_role_unassign', { assignmentId: 'irole_a_nie' }, { error: 'invalid_input', field: 'assignmentId', reason: 'not_found' });
  assert.equal(host.store.db.prepare('SELECT removed_by FROM instance_role_assignment WHERE id = ?').get(row).removed_by, anna.actor, 'the row stays');
});

test('until: a real day from today on', () => {
  const { anna } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  const match = { by: 'email', value: 'ivo@muster.example' };
  refused(anna, 'instance_role_assign', { roleId: id, match, until: day(-1) }, { error: 'invalid_input', field: 'until', reason: 'past' });
  for (const until of ['2027-02-30', '31.03.2027', '2027-3-1', '']) refused(anna, 'instance_role_assign', { roleId: id, match, until }, { error: 'invalid_input', field: 'until' });
  assert.equal(assign(anna, id, 'ivo@muster.example', { until: day(0) }).ok, true, 'today is inclusive');
});

// --- what a role reads and shows (US-M01.46, .49) --------------------------------------------------------------------

test('each area is read by its own right only, and every write needs a full admin', () => {
  // Mutant: answer readDoor without the area check.
  const { anna, ivo } = rolesWorld();
  assert.equal(assign(anna, role(anna, 'Betrieb', ['operations_read']), 'ivo@muster.example').ok, true);
  refused(ivo, 'instance_role_list', {}, { error: 'permission_denied', scope: 'instance', needs: 'roles_read' });
  refused(ivo, 'instance_role_history', {}, { needs: 'roles_read' });
  refused(ivo, 'instance_settings_get', { key: ADMINS }, { error: 'permission_denied', needs: 'roles_read' });
  refused(ivo, 'instance_settings_history', { key: ADMINS }, { needs: 'roles_read' });
  assert.deepEqual(must(ivo, 'instance_settings_list').settings.map((/** @type {any} */ x) => [x.key, x.area]), [['instance.agent_presence_local_processes', 'operations']], 'only the key of its own area; every other key of today is of area roles');
  assert.equal(must(ivo, 'instance_settings_list').viewer.adminBy, 'instance_role');
  assert.deepEqual(must(ivo, 'instance_settings_history').changes, [], 'and nothing says that others exist');
  const row = must(anna, 'instance_settings_history').changes[0].id;
  refused(ivo, 'instance_settings_history', { before: row }, { error: 'invalid_input', field: 'before' });
  refused(ivo, 'instance_settings_get', { key: 'instance.gibt_es_nicht' }, { error: 'unknown_setting' });
  refused(ivo, 'instance_settings_set', { key: ADMINS, value: ['ivo@muster.example'] }, FULL);
  // With roles_read it reads all of it and still writes nothing.
  assert.equal(assign(anna, role(anna, 'Revision', ['roles_read']), 'ivo@muster.example').ok, true);
  assert.equal(must(ivo, 'instance_settings_list').settings.length, 6);
  assert.equal(must(ivo, 'instance_settings_history').changes.length, 1);
  refused(ivo, 'instance_role_define', { name: 'X', rights: ['roles_read'] }, FULL);
});

test('views are a union: a role can only add a panel, the built-in role shows every one, a view grants no right', () => {
  // Mutant: intersect the views -> beat loses panels.
  const { anna, beat, ivo } = rolesWorld();
  const narrow = role(anna, 'Schmal', ['operations_read', 'people_read'], { views: ['operations', 'roles', 'profile'] });
  assert.equal(assign(anna, narrow, 'ivo@muster.example').ok, true);
  assert.deepEqual(call(ivo, 'instance_whoami').views, ['operations', 'settings'], 'roles is not read, profile waits for the profile verbs');
  refused(ivo, 'instance_role_list', {}, { needs: 'roles_read' });
  assert.equal(assign(anna, role(anna, 'Personen', ['people_read']), 'ivo@muster.example', { until: day(5) }).ok, true);
  assert.deepEqual(call(ivo, 'instance_whoami').views, ['people', 'operations', 'settings']);
  assert.equal(assign(anna, role(anna, 'Ohne', ['operations_read'], { views: [] }), 'beat@muster.example').ok, true);
  assert.deepEqual(call(beat, 'instance_whoami').views, INSTANCE_VIEWS);
});

test('a right held twice keeps the later end, and an open end is later than any', () => {
  const { anna, ivo } = rolesWorld();
  assert.equal(assign(anna, role(anna, 'A', ['operations_read']), 'ivo@muster.example', { until: day(5) }).ok, true);
  assert.equal(assign(anna, role(anna, 'B', ['operations_read', 'people_read']), 'ivo@muster.example', { until: day(9) }).ok, true);
  assert.deepEqual(call(ivo, 'instance_whoami').rights, [{ right: 'people_read', until: day(9) }, { right: 'operations_read', until: day(9) }]);
  assert.equal(assign(anna, role(anna, 'C', ['operations_read']), 'ivo@muster.example').ok, true);
  assert.deepEqual(call(ivo, 'instance_whoami').rights[1], { right: 'operations_read', until: null });
});

test('a planted role with all nine rights makes nobody a full admin, and manage implies read', () => {
  // Mutant: fullAdmin from the rights instead of the built-in role.
  const { host, anna, ivo } = rolesWorld();
  plantRole(host, 'irole_all', [...INSTANCE_RIGHTS, 'full_admin', 'roles_manage']);
  assert.equal(assign(anna, 'irole_all', 'ivo@muster.example').ok, true);
  const me = call(ivo, 'instance_whoami');
  assert.deepEqual([me.adminBy, me.fullAdmin, me.rights.length], ['instance_role', false, 9]);
  refused(ivo, 'instance_settings_reset', { key: ADMINS }, FULL);
  plantRole(host, 'irole_m', ['people_manage']);
  must(anna, 'instance_role_unassign', { assignmentId: entries(anna, 'irole_all')[0].id, idempotencyKey: k() });
  assert.equal(assign(anna, 'irole_m', 'ivo@muster.example').ok, true);
  assert.deepEqual(call(ivo, 'instance_whoami').rights.map((/** @type {any} */ r) => r.right), ['people_read', 'people_manage']);
});

test('the history answers adminBy instance_role for a writer whose roles_json does not name instance_admin', () => {
  // No such write exists while the delegable list is empty, so the row is planted.
  const { host, anna } = rolesWorld();
  host.store.db
    .prepare("INSERT INTO instance_setting_change (id, key, kind, old_value_json, new_value_json, actor, admin_by, reason, agents_json, at, roles_json) VALUES ('c-x', 'instance.require_reason', 'set', NULL, '\"all\"', 'member:x', 'instance_admins', NULL, NULL, '2026-01-01', '[\"irole_9\"]')")
    .run();
  const rows = must(anna, 'instance_settings_history').changes;
  assert.deepEqual([rows[0].adminBy, rows[0].roles], ['instance_role', ['irole_9']]);
  assert.deepEqual([rows[1].adminBy, rows[1].roles], ['file_holder', []], 'a row of the file holder');
});

test('a named agent reads as D304 point 3 built it, holds read rights only and never writes', () => {
  const { host, bot } = rolesWorld();
  assert.equal(set(host, ADMINS, ['anna@muster.example', 'beat@muster.example', 'bot@muster.example']).ok, true);
  const me = call(bot, 'instance_whoami');
  assert.deepEqual([me.adminBy, me.fullAdmin], ['instance_admins', false]);
  assert.deepEqual(me.rights.map((/** @type {any} */ r) => r.right), INSTANCE_RIGHTS.filter((/** @type {string} */ r) => r.endsWith('_read')));
  assert.equal(must(bot, 'instance_role_list').roles.length, 1);
  refused(bot, 'instance_role_define', { name: 'X', rights: ['roles_read'] }, { error: 'human_only', reason: 'person_only' });
});

test('a retired role gives nothing, even to an entry somebody planted on it', () => {
  // Mutant: read the rights of a retired role.
  const { host, anna, ivo } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  must(anna, 'instance_role_retire', { roleId: id, idempotencyKey: k() });
  plantEntry(host, { id: 'p-ret', roleId: id, by: 'email', value: 'ivo@muster.example' });
  assert.deepEqual(call(ivo, 'instance_whoami').rights, []);
  refused(ivo, 'instance_settings_list', {}, NONE);
});

// --- the four keys (US-M01.48, .52) ----------------------------------------------------------------------------------

test('every new key defaults to today', () => {
  const { host } = rolesWorld();
  const byKey = Object.fromEntries(must(host, 'instance_settings_list').settings.map((/** @type {any} */ s) => [s.key, [s.value, s.overridden, s.area]]));
  assert.deepEqual(byKey, {
    'instance.admins': [['anna@muster.example', 'beat@muster.example'], true, 'roles'],
    'instance.agent_admins': ['person_named', false, 'roles'],
    'instance.served_admin_floor': ['bound_person', false, 'roles'],
    'instance.require_reason': ['optional', false, 'roles'],
    'instance.unassign_given': ['keep', false, 'roles'],
    'instance.agent_presence_local_processes': [true, false, 'operations'],
  });
});

test('instance.agent_admins never: no agent is newly named on either route, a standing one is dormant and revives', () => {
  // Mutants: drop the dormant mark, or the index of the refusal.
  const { host, anna, bot, ws } = rolesWorld();
  const all = ['anna@muster.example', 'beat@muster.example', 'bot@muster.example'];
  assert.equal(set(anna, ADMINS, all).ok, true);
  assert.equal(set(anna, 'instance.agent_admins', 'never').ok, true);
  assert.equal(call(bot, 'instance_whoami').adminBy, null);
  refused(bot, 'instance_role_list', {}, NONE);
  assert.equal(entries(anna)[2].dormant, 'agent_admins_never');
  assert.equal(must(anna, 'instance_settings_get', { key: ADMINS }).setting.entries[2].dormant, 'agent_admins_never');
  // A save that keeps it passes, one that names another agent does not.
  assert.equal(set(anna, ADMINS, [...all, 'ivo@muster.example']).ok, true);
  seat(host, host, ws, 'bot2@muster.example', 'agent');
  refused(anna, 'instance_settings_set', { key: ADMINS, value: [...all, 'bot2@muster.example'] }, { error: 'invalid_setting_value', key: ADMINS, reason: 'agent_admins_never', index: 3 });
  refused(anna, 'instance_role_assign', { roleId: ADMIN, match: { by: 'email', value: 'bot2@muster.example' }, kind: 'agent' }, { error: 'invalid_input', field: 'kind', reason: 'agent_admins_never' });
  assert.equal(set(anna, 'instance.agent_admins', 'person_named').ok, true);
  assert.equal(call(bot, 'instance_whoami').adminBy, 'instance_admins', 'unchanged once switched back');
});

test('lane I70 L2: under never a kept agent_seat entry is refused with its index, and a role verb never names it', () => {
  // Mutant: judge only the lines the save adds.
  const { host, anna } = rolesWorld();
  assert.equal(set(anna, ADMINS, ['anna@muster.example', 'nachher@muster.example']).ok, true);

  // An agent identity on an address named as a person: the invite guard refuses it, so it is planted.
  plantAgent(host, 'u-sp', 'nachher@muster.example');
  assert.equal(entries(anna)[1].void, 'agent_seat');
  assert.equal(set(anna, 'instance.agent_admins', 'never').ok, true);
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example', 'nachher@muster.example', 'ivo@muster.example'] }, { error: 'invalid_setting_value', reason: 'agent_admins_never', index: 1 });
  assert.equal(assign(anna, ADMIN, 'ivo@muster.example').ok, true, 'a role verb writes its own line only');
  assert.equal(entries(anna)[1].void, 'agent_seat', 'and the other line is still nobody');
  assert.equal(set(anna, 'instance.agent_admins', 'person_named').ok, true);
  assert.equal(unassign(anna, 'admins:ivo@muster.example').ok, true);
  assert.equal(entries(anna)[1].void, 'agent_seat', 'under the default too');
});

function plantAgent(/** @type {any} */ deps, /** @type {string} */ id, /** @type {string} */ email, /** @type {string | null} */ actor = `member:${id}`) {
  const close = openAccessGate(deps.store, 'test_fixture');
  try {
    deps.store.db.prepare("INSERT INTO user (id, actor_id, email, subject, display_name, kind, created_at) VALUES (?, ?, ?, ?, NULL, 'agent', '2026-01-01')").run(id, actor, email, actor === null ? null : email);
  } finally {
    close();
  }
}

test('instance.require_reason: a blank reason is refused for every instance write, the file holder and an own removal included', () => {
  // Mutant: exempt the file holder, or judge by the value after the write.
  const { host, anna, ivo } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  const row = assign(anna, id, 'ivo@muster.example').assignmentId;
  for (const value of ['roles', 'all']) {
    assert.equal(set(anna, 'instance.require_reason', value, { reason: 'Revision' }).ok, true);
    const owed = { error: 'reason_required', field: 'reason' };
    refused(anna, 'instance_role_define', { name: 'Neu', rights: ['roles_read'], reason: '  ' }, owed);
    refused(anna, 'instance_role_retire', { roleId: id }, owed);
    refused(anna, 'instance_role_assign', { roleId: id, match: { by: 'email', value: 'x@y.example' } }, owed);
    refused(anna, 'instance_role_unassign', { assignmentId: row }, owed);
    refused(ivo, 'instance_role_unassign', { assignmentId: row }, owed);
    refused(host, 'instance_settings_reset', { key: 'instance.require_reason' }, owed);
    refused(anna, 'instance_settings_set', { key: 'instance.require_reason', value: 'optional' }, owed);
    refused(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example'], reason: 'x'.repeat(501) }, { error: 'invalid_input', field: 'reason' });
  }
  const done = unassign(ivo, row, { reason: 'nicht mehr nötig' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(log(anna, id)[0].reason, 'nicht mehr nötig');
  assert.equal(set(anna, 'instance.require_reason', 'optional', { reason: 'zu viel' }).ok, true);
  assert.equal(must(anna, 'instance_role_retire', { roleId: id, idempotencyKey: k() }).changed, true);
});

test('instance.served_admin_floor: an address only invited counts under any_entry, one a local session redeemed never', () => {
  // Mutant: count holders with an actor_id under any_entry.
  const { host, ws, anna, beat } = rolesWorld();
  must(host, 'invite_member', { workspaceId: ws, email: 'neu@muster.example', role: 'viewer', idempotencyKey: k() });
  const inv = must(host, 'invite_member', { workspaceId: ws, email: 'lokal@muster.example', role: 'viewer', idempotencyKey: k() });
  must({ ...host, actor: 'lokal-sitzung' }, 'accept_invite', { token: inv.token });
  must(anna, 'instance_role_unassign', { assignmentId: 'admins:beat@muster.example', idempotencyKey: k() });
  assert.equal(call(beat, 'instance_whoami').adminBy, null);
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['neu@muster.example'] }, { error: 'last_instance_admin' });
  assert.equal(set(anna, 'instance.served_admin_floor', 'any_entry').ok, true);
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['lokal@muster.example'] }, { error: 'last_instance_admin' });
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['bot@muster.example'] }, { error: 'last_instance_admin' });
  assert.equal(set(anna, ADMINS, ['neu@muster.example']).ok, true);
  assert.equal(call(anna, 'instance_whoami').adminBy, null);
});

test('under any_entry a void entry still counts for nobody: an agent identity invited on a person\'s address', () => {
  // Mutant: count a void entry -> anna leaves the instance to an agent.
  const { host, anna } = rolesWorld();
  assert.equal(set(anna, 'instance.served_admin_floor', 'any_entry').ok, true);
  assert.equal(set(anna, ADMINS, ['anna@muster.example', 'neu@muster.example']).ok, true);
  // The invite guard refuses this identity, so it is planted, not redeemed.
  plantAgent(host, 'u-neu', 'neu@muster.example', null);
  refused(anna, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, { error: 'last_instance_admin' });
});

test('instance.unassign_given: keep leaves the grants of a removed admin and marks them, close ends them with the admin', () => {
  // Mutants: close an open-ended peer too, or skip the settings route.
  for (const [value, route] of [['keep', 'role'], ['close', 'role'], ['close', 'settings'], ['close', 'date']]) {
    const { anna, beat, ivo, support } = rolesWorld();
    if (value === 'close') assert.equal(set(anna, 'instance.unassign_given', 'close').ok, true);
    const betrieb = role(beat, 'Betrieb', ['operations_read']);
    const given = assign(beat, betrieb, 'ivo@muster.example').assignmentId;
    const dated = assign(beat, ADMIN, 'support@muster.example', { until: day(30) }).assignmentId;
    assert.equal(assign(beat, ADMIN, 'ivo@muster.example').ok, true, 'a peer');
    const own = assign(anna, betrieb, 'support@muster.example').assignmentId;
    const r =
      route === 'role' ? unassign(anna, 'admins:beat@muster.example') : route === 'date' ? assign(anna, ADMIN, 'beat@muster.example', { until: day(3) }) : set(anna, ADMINS, ['anna@muster.example', 'ivo@muster.example']);
    assert.equal(r.ok, true, JSON.stringify(r));
    const left = [...entries(anna), ...entries(anna, betrieb)];
    assert.ok(left.some((/** @type {any} */ e) => e.id === 'admins:ivo@muster.example'), `${route}: an open-ended peer stays`);
    assert.equal(left.find((/** @type {any} */ e) => e.id === own)?.grantorGone, undefined, `${route}: anna's own grant stays, unmarked`);
    if (value === 'keep') {
      assert.equal('closedGiven' in r, false);
      assert.deepEqual([given, dated].map((id) => left.find((/** @type {any} */ e) => e.id === id)?.grantorGone), [true, true]);
      assert.equal(call(support, 'instance_whoami').rights.length, 9);
    } else {
      assert.deepEqual([...r.closedGiven].sort(), [given, dated].sort(), route);
      assert.equal(left.some((/** @type {any} */ e) => e.id === given || e.id === dated), false);
      assert.equal(call(support, 'instance_whoami').adminBy, 'instance_role');
      assert.equal(log(anna, betrieb).find((/** @type {any} */ c) => c.kind === 'unassign').reason, 'vergeben von Beat');
      assert.equal(call(ivo, 'instance_whoami').fullAdmin, true);
    }
  }
});

test('assignedBy filters the list to one giver, the file holder included', () => {
  const { host, anna, beat } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  assert.equal(assign(beat, id, 'ivo@muster.example').ok, true);
  assert.equal(assign(host, id, 'support@muster.example').ok, true);
  const values = (/** @type {string} */ by) => must(anna, 'instance_role_list', { assignedBy: by }).roles.flatMap((/** @type {any} */ r) => r.entries.map((/** @type {any} */ e) => e.value));
  assert.deepEqual(values(`member:${userId(beat)}`), ['ivo@muster.example']);
  assert.deepEqual(values('file_holder'), ['anna@muster.example', 'beat@muster.example', 'support@muster.example']);
  assert.equal(must(anna, 'instance_role_list', { assignedBy: 'file_holder' }).roles[1].holders, 2, 'holders counts every live entry');
});

// --- idempotency and the log -----------------------------------------------------------------------------------------

test('a replay answers the first result and writes no second row; other arguments conflict; a refusal leaves the key free', () => {
  // Mutant: skip the memo -> two rows.
  const { host, anna, beat } = rolesWorld();
  const input = { name: 'Betrieb', rights: ['operations_read'], idempotencyKey: 'fix-1' };
  const first = must(anna, 'instance_role_define', input);
  const before = instanceState(host);
  assert.deepEqual(call(anna, 'instance_role_define', input), first);
  assert.equal(instanceState(host), before);
  refused(anna, 'instance_role_define', { ...input, name: 'Anders' }, { error: 'idempotency_key_conflict' });
  // Another seat's key is its own: beat's call is judged afresh.
  refused(beat, 'instance_role_define', input, { error: 'invalid_input', field: 'name', reason: 'taken' });
  const assignIn = { roleId: first.roleId, match: { by: 'email', value: 'ivo@muster.example' }, idempotencyKey: 'fix-2' };
  const given = must(anna, 'instance_role_assign', assignIn);
  assert.deepEqual(call(anna, 'instance_role_assign', assignIn), given);
  assert.equal(host.store.db.prepare('SELECT COUNT(*) AS n FROM instance_role_assignment').get().n, 1);
  refused(anna, 'instance_role_retire', { roleId: first.roleId, idempotencyKey: 'fix-3' }, { error: 'role_in_use' });
  must(anna, 'instance_role_unassign', { assignmentId: given.assignmentId, idempotencyKey: k() });
  assert.equal(must(anna, 'instance_role_retire', { roleId: first.roleId, idempotencyKey: 'fix-3' }).changed, true, 'the refusal was not memoised');
});

test('the role log is append-only and pages like the settings log', () => {
  const { host, anna } = rolesWorld();
  for (const name of ['A', 'B', 'C']) role(anna, name, ['people_read']);
  assert.throws(() => host.store.db.prepare("UPDATE instance_role_change SET reason = 'x'").run(), /append_only/);
  assert.throws(() => host.store.db.prepare('DELETE FROM instance_role_change').run(), /append_only/);
  const one = must(anna, 'instance_role_history', { limit: 2 });
  assert.deepEqual(one.changes.map((/** @type {any} */ c) => c.after.name), ['C', 'B']);
  const two = must(anna, 'instance_role_history', { limit: 200, before: one.nextBefore });
  assert.deepEqual([two.changes.length, two.nextBefore], [3, null]);
  refused(anna, 'instance_role_history', { limit: 0 }, { error: 'invalid_input', field: 'limit' });
  refused(anna, 'instance_role_history', { before: 'nie' }, { error: 'invalid_input', field: 'before' });
  refused(anna, 'instance_role_history', { roleId: 'nie' }, { error: 'role_not_found' });
});
