// @ts-check
/**
 * M01 R1: THE NAMED WALKS of US-M01.46 to .53, each step through the MCP verb and its REST twin's shape. A conformance
 * scenario of `test/api/conformance-contract.mjs` is one call of one seat; these need several served persons, so they
 * live here under the names the spec gives them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { asFileHolder, assign, call, day, FULL, instanceState, k, must, NONE, refused, role, rolesWorld, seat, unassign, withoutHostGrant } from './support.mjs';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const ADMIN = 'instance_admin';
const ADMINS = 'instance.admins';

test('scenario instance-roles-define-retire', () => {
  const { host, anna, ivo } = rolesWorld();
  const input = { name: 'Betrieb', rights: ['operations_read'], idempotencyKey: k() };
  const defined = must(anna, 'instance_role_define', input);
  must(anna, 'instance_role_define', { roleId: defined.roleId, name: 'Betrieb', rights: ['operations_read', 'people_read'], idempotencyKey: k() });
  const state = instanceState(host);
  assert.deepEqual(call(anna, 'instance_role_define', input), defined, 'the replay answers the first definition');
  assert.equal(instanceState(host), state);
  const given = assign(anna, defined.roleId, 'ivo@muster.example');
  refused(anna, 'instance_role_retire', { roleId: defined.roleId }, { error: 'role_in_use' });
  refused(ivo, 'instance_role_define', { name: 'Eigene', rights: ['roles_read'] }, FULL);
  assert.equal(unassign(anna, given.assignmentId).ok, true);
  assert.equal(must(anna, 'instance_role_retire', { roleId: defined.roleId, idempotencyKey: k() }).retired, true);
  assert.equal(must(anna, 'instance_role_define', { roleId: defined.roleId, name: 'Betrieb', rights: ['operations_read'], idempotencyKey: k() }).retired, false);
});

test('scenario instance-roles-assign-match', (t) => {
  const { anna, beat, ivo } = rolesWorld();
  const betrieb = role(beat, 'Betrieb', ['operations_read']);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-03-10T09:00:00Z') });
  const given = assign(beat, betrieb, 'ivo@muster.example', { until: '2027-03-31' });
  assert.equal(call(ivo, 'instance_whoami').rights[0].until, '2027-03-31');
  t.mock.timers.setTime(new Date('2027-04-01T06:00:00Z').getTime());
  assert.equal(call(ivo, 'instance_whoami').adminBy, null, 'the day after');
  assert.equal(must(anna, 'instance_role_get', { roleId: betrieb }).role.entries[0].expired, true);
  assert.equal(unassign(anna, given.assignmentId).removed, true, 'by row id');
  // The instance.admins route and its role log rows.
  must(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example', 'beat@muster.example', 'ivo@muster.example'], idempotencyKey: k() });
  assert.equal(must(anna, 'instance_role_history', { roleId: ADMIN }).changes[0].after.value, 'ivo@muster.example');
  assert.equal(assign(anna, ADMIN, 'ivo@muster.example', { until: '2027-06-30' }).home, 'assignment');
  assert.deepEqual(must(anna, 'instance_settings_get', { key: ADMINS }).setting.value, ['anna@muster.example', 'beat@muster.example']);
  // A full admin removed under keep, by admins:<address>.
  const grant = assign(beat, betrieb, 'support@muster.example').assignmentId;
  assert.equal(unassign(anna, 'admins:beat@muster.example').ok, true);
  assert.equal(must(anna, 'instance_role_get', { roleId: betrieb }).role.entries.find((/** @type {any} */ e) => e.id === grant).grantorGone, true);
  // Under close: beat again, its grant ends with it, the peer it named stays.
  assert.equal(assign(anna, ADMIN, 'beat@muster.example').ok, true);
  must(anna, 'instance_settings_set', { key: 'instance.unassign_given', value: 'close', idempotencyKey: k() });
  assert.equal(assign(beat, ADMIN, 'ivo@muster.example').ok, true);
  assert.deepEqual(unassign(anna, 'admins:beat@muster.example').closedGiven, [grant]);
  assert.equal(call(ivo, 'instance_whoami').fullAdmin, true);
});

test('scenario instance-roles-views', () => {
  const { host, anna, beat, ivo, support } = rolesWorld();
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  assert.equal(assign(anna, betrieb, 'ivo@muster.example').ok, true);
  assert.deepEqual(call(ivo, 'instance_whoami').views, ['operations', 'settings']);
  refused(ivo, 'instance_role_list', {}, { error: 'permission_denied', scope: 'instance', needs: 'roles_read' });
  refused(support, 'instance_role_list', {}, NONE);
  assert.deepEqual(call(support, 'instance_whoami'), { ok: true, adminBy: null, fullAdmin: false, roles: [], rights: [], views: [] });
  assert.equal(assign(anna, betrieb, 'beat@muster.example').ok, true);
  assert.equal(call(beat, 'instance_whoami').views.length, 7);
  assert.equal(assign(anna, ADMIN, 'support@muster.example', { until: day(30) }).ok, true);
  const dated = call(support, 'instance_whoami');
  assert.deepEqual([dated.fullAdmin, dated.views.length, dated.roles], [false, 7, [{ roleId: ADMIN, name: 'Instanz-Admin', until: day(30) }]]);
  assert.deepEqual(handleRest('instance_whoami', {}, support).body, dated, 'the REST twin answers the same');
  assert.equal(call(host, 'instance_whoami').adminBy, 'file_holder');
});

test('scenario instance-roles-full-admin', (t) => {
  const { beat, support } = rolesWorld();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-05T09:00:00Z') });
  const id = role(beat, 'Support', ['operations_read']);
  const own = assign(beat, id, 'support@muster.example', { until: '2027-03-31' }).assignmentId;
  refused(support, 'instance_role_define', { name: 'Backup', rights: ['operations_read'] }, FULL);
  refused(support, 'instance_role_assign', { roleId: id, match: { by: 'email', value: 'nacht@muster.example' } }, FULL);
  refused(support, 'instance_role_assign', { roleId: id, match: { by: 'email', value: 'support@muster.example' }, until: '2027-12-31' }, FULL);
  refused(support, 'instance_role_assign', { roleId: id, match: { by: 'email', value: 'support@muster.example' }, until: '2027-02-01' }, FULL);
  // Beat shortens it when support asks.
  const shorter = assign(beat, id, 'support@muster.example', { until: '2027-02-28' });
  assert.equal(shorter.replaced, own);
  t.mock.timers.setTime(new Date('2027-03-01T00:30:00+01:00').getTime());
  assert.equal(call(support, 'instance_whoami').adminBy, null);
  refused(support, 'instance_role_unassign', { assignmentId: shorter.assignmentId }, NONE);
});

test('scenario instance-roles-reason', () => {
  const { anna, ivo } = rolesWorld();
  const id = role(anna, 'Betrieb', ['operations_read']);
  const row = assign(anna, id, 'ivo@muster.example').assignmentId;
  for (const value of ['roles', 'all']) {
    must(anna, 'instance_settings_set', { key: 'instance.require_reason', value, reason: 'Revision', idempotencyKey: k() });
    refused(anna, 'instance_role_assign', { roleId: id, match: { by: 'email', value: 'x@muster.example' }, reason: ' ' }, { error: 'reason_required' });
    refused(anna, 'instance_settings_set', { key: 'instance.require_reason', value: 'optional' }, { error: 'reason_required' });
  }
  assert.equal(unassign(ivo, row, { reason: 'neue Stelle' }).ok, true);
  must(anna, 'instance_settings_set', { key: 'instance.require_reason', value: 'optional', reason: 'Revision vorbei', idempotencyKey: k() });
  assert.equal(must(anna, 'instance_settings_history').changes[0].reason, 'Revision vorbei');
});

test('scenario instance-roles-same-everywhere', () => {
  // A laptop, and a customer server with many people: the same verbs answer the same shapes.
  const shape = (/** @type {any} */ v) => (Array.isArray(v) ? 'list' : v === null ? 'null' : typeof v);
  const shapes = (/** @type {any} */ r) => Object.fromEntries(Object.entries(r).map(([f, v]) => [f, shape(v)]));
  const laptop = asFileHolder(freshDeps());
  const lws = String(mintWorkspace(laptop, 'Solo Probe', 'ws-solo').workspaceId);
  const w = rolesWorld();
  const answers = [laptop, w.anna].map((deps) => {
    const id = role(deps, 'Betrieb', ['operations_read']);
    const given = assign(deps, id, 'ivo@muster.example');
    return [given, must(deps, 'instance_role_get', { roleId: id }).role, must(deps, 'instance_role_history').changes[0], must(deps, 'instance_settings_list').settings[1], unassign(deps, given.assignmentId)].map(shapes);
  });
  assert.deepEqual(answers[0], answers[1]);
  // On the laptop no local actor ever matches an entry, so nothing changes for whoever works there.
  assert.equal(assign(laptop, ADMIN, 'solo@muster.example').ok, true);
  assert.equal(call({ ...withoutHostGrant(laptop), actor: 'studio' }, 'instance_whoami').adminBy, null);
  assert.equal(call(laptop, 'instance_whoami').adminBy, 'file_holder');
  assert.equal(call(laptop, 'whoami', { workspaceId: lws }).ok, true);
  // Twenty entries over three roles, read by the persons who hold them.
  const roles = [role(w.anna, 'Technik', ['operations_read']), role(w.anna, 'Firmen', ['companies_read', 'people_read']), role(w.anna, 'Revision', ['people_read', 'companies_read', 'signin_read', 'operations_read', 'roles_read'])];
  for (let i = 0; i < 20; i += 1) assert.equal(assign(w.anna, /** @type {string} */ (roles[i % 3]), `person${i}@muster.example`).ok, true);
  const p2 = seat(w.host, w.host, w.ws, 'person2@muster.example');
  assert.equal(must(p2, 'instance_role_list').roles.reduce((/** @type {number} */ n, /** @type {any} */ r) => n + r.holders, 0), 22);
  refused(p2, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, FULL);
});

test('an install with no role and untouched keys: the S2a answers are what they were, but for the added fields', () => {
  const { anna, host } = rolesWorld();
  const setting = must(anna, 'instance_settings_get', { key: ADMINS }).setting;
  assert.deepEqual(setting.entries, [{ email: 'anna@muster.example', kind: 'human' }, { email: 'beat@muster.example', kind: 'human' }]);
  assert.deepEqual(must(anna, 'instance_settings_list').viewer, { adminBy: 'instance_admins' });
  const set = must(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example'], idempotencyKey: k() });
  assert.deepEqual(Object.keys(set).sort(), ['changeId', 'changed', 'key', 'ok', 'overridden', 'previousValue', 'value']);
  const row = host.store.db.prepare('SELECT * FROM instance_setting_change ORDER BY rowid DESC LIMIT 1').get();
  assert.deepEqual([row.admin_by, row.agents_json, row.roles_json], ['instance_admins', '[]', '["instance_admin"]']);
  assert.equal(host.store.db.prepare('SELECT COUNT(*) AS n FROM instance_role').get().n, 0);
  assert.equal(host.store.db.prepare('SELECT COUNT(*) AS n FROM instance_role_assignment').get().n, 0);
});
