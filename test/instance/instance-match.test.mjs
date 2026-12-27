// @ts-check
/**
 * M01 US-M01.45 (R1, the e-mail leg): WHICH IDENTITY AN INSTANCE ENTRY NAMES. One match function over both homes of the
 * built-in role: only a served identity matches, of the kind its namer meant, by one normalised identifier in force,
 * until the end of its last day in Zurich. Each test names the mutant of `src/core/instance/` that turns it red.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { openAccessGate } from '../../dist/core/access/accessGate.js';
import { assign, asFileHolder, call, day, instanceState, k, must, NONE, plantEntry, refused, role, rolesWorld, seat, served, userId } from './support.mjs';

const ADMIN = 'instance_admin';
const holdsNothing = { ok: true, adminBy: null, fullAdmin: false, roles: [], rights: [], views: [] };
const entriesOf = (/** @type {any} */ deps, /** @type {string} */ roleId) => must(deps, 'instance_role_get', { roleId }).role.entries;

test('an address is one string on both sides: typed in any case with spaces, stored and matched as the invite stores it', () => {
  // Mutant: compare without trim or toLowerCase -> ivo holds nothing.
  const { anna, ivo } = rolesWorld();
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  const given = assign(anna, betrieb, ' IVO@Muster.Example ');
  assert.equal(given.ok, true, JSON.stringify(given));
  assert.deepEqual(given.match, { by: 'email', value: 'ivo@muster.example' });
  assert.deepEqual(call(ivo, 'instance_whoami').rights, [{ right: 'operations_read', until: null }]);
  assert.deepEqual(call(ivo, 'instance_whoami').matchedBy, ['email']);
});

test('JS folds what SQL lower() does not: the KELVIN SIGN is a k, a Cyrillic a is nobody', () => {
  // Mutant: match by SQL lower() -> the first half is red.
  const { anna, host, ws } = rolesWorld();
  const kai = seat(host, host, ws, 'kai@muster.example');
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  assert.equal(assign(anna, betrieb, '\u212Aai@muster.example').error, 'invalid_input', 'the KELVIN SIGN is not NFC');
  must(anna, 'instance_settings_set', { key: 'instance.admins', value: ['anna@muster.example', '\u212Aai@muster.example'], idempotencyKey: k() });
  assert.equal(call(kai, 'instance_whoami').fullAdmin, true, 'the S2a route keeps today\'s acceptance');
  assert.equal(assign(anna, betrieb, '\u0430nna@muster.example').ok, true);
  assert.equal(entriesOf(anna, betrieb)[0].identity, null, 'a look-alike shows as unbound');
});

test('a value outside NFC is refused on the role verbs, so one address never stands twice', () => {
  const { anna } = rolesWorld();
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  refused(anna, 'instance_role_assign', { roleId: betrieb, match: { by: 'email', value: 'mu\u0308ller@muster.example' } }, { error: 'invalid_input', field: 'match.value', reason: 'not_normalised' });
  assert.equal(assign(anna, betrieb, 'müller@muster.example').ok, true);
});

test('R1 matches by e-mail only: another identifier is refused, and a planted one is dormant and counts for nobody', () => {
  // Mutant: add 'user_id' to MATCH_BY_IN_FORCE -> ivo holds the planted entry.
  const { host, anna, ivo } = rolesWorld();
  for (const by of ['user_id', 'subject', 'name', undefined]) {
    refused(anna, 'instance_role_assign', { roleId: ADMIN, match: { by, value: userId(ivo) } }, { error: 'invalid_input', field: 'match.by' });
  }
  plantEntry(host, { id: 'p-1', roleId: ADMIN, by: 'user_id', value: userId(ivo) });
  plantEntry(host, { id: 'p-2', roleId: ADMIN, by: 'subject', value: 'ivo@muster.example' });
  plantEntry(host, { id: 'p-3', roleId: ADMIN, by: 'user_id', value: 'u-niemand' });
  assert.deepEqual(call(ivo, 'instance_whoami'), holdsNothing);
  const marks = Object.fromEntries(entriesOf(anna, ADMIN).map((/** @type {any} */ e) => [e.id, [e.void, e.dormant]]));
  assert.deepEqual(marks['p-1'], [undefined, 'match_off']);
  assert.deepEqual(marks['p-3'], ['no_identity', 'match_off']);
  // None of the three keeps the instance administered.
  must(anna, 'instance_role_unassign', { assignmentId: 'admins:beat@muster.example', idempotencyKey: k() });
  refused(anna, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, { error: 'last_instance_admin' });
});

test('a pending invitee, an address nobody holds and the served stranger match nothing', () => {
  const { host, ws, anna } = rolesWorld();
  must(host, 'invite_member', { workspaceId: ws, email: 'neu@muster.example', role: 'viewer', idempotencyKey: k() });
  assert.equal(assign(anna, ADMIN, 'neu@muster.example').ok, true);
  assert.deepEqual(call(served(host, 'neu@muster.example'), 'instance_whoami'), holdsNothing, 'invited, not redeemed');
  assert.deepEqual(call(served(host, 'fremd@nirgends.example'), 'instance_whoami'), holdsNothing);
  refused(served(host, 'neu@muster.example'), 'instance_role_define', { name: 'X', rights: ['roles_read'] }, NONE);
  assert.equal(entriesOf(anna, ADMIN).find((/** @type {any} */ e) => e.value === 'neu@muster.example').identity, null);
});

test('the D13 probe: the studio and agent rows match no entry, planted by id and by address', () => {
  // Mutant: match any actor with a user row -> the LAN Studio is an instance admin.
  const { host } = rolesWorld();
  const rows = host.store.db.prepare("SELECT id, actor_id FROM user WHERE actor_id IN ('studio', 'agent')").all();
  assert.ok(rows.length > 0, 'the fixture seated a D13 actor');
  for (const [i, row] of rows.entries()) plantEntry(host, { id: `d13-${i}`, roleId: ADMIN, by: 'user_id', value: String(row.id) });
  const close = openAccessGate(host.store, 'test_fixture');
  try {
    host.store.db.prepare("UPDATE user SET email = 'studio@muster.example' WHERE actor_id = 'studio'").run();
  } finally {
    close();
  }
  plantEntry(host, { id: 'd13-mail', roleId: ADMIN, by: 'email', value: 'studio@muster.example' });
  const { localFiles: _grant, ...lan } = host;
  assert.deepEqual(call({ ...lan, identitySource: 'local_client' }, 'instance_whoami'), holdsNothing, 'a LAN-paired Studio');
  assert.deepEqual(call({ ...host, actor: 'agent' }, 'instance_whoami'), holdsNothing, 'the local agent, with the host grant');
  refused({ ...lan }, 'instance_role_assign', { roleId: ADMIN, match: { by: 'email', value: 'x@y.example' } }, NONE);
});

test('a running plugin call and a token of a full admin hold nothing: no read, no write', () => {
  // Mutant: drop the plugin leg of matchCaller AND its governed-seat check -> anna reads inside a plugin call. For a
  // named agent the plugin leg is the only guard: `critic-probes-roles-r1.test.mjs`.
  const { anna } = rolesWorld();
  const inside = withinPluginCall(anna.actor, () => [call(anna, 'instance_whoami'), call(anna, 'instance_role_list'), call(anna, 'instance_role_define', { name: 'X', rights: ['roles_read'], idempotencyKey: k() })]);
  assert.deepEqual(inside[0], holdsNothing);
  assert.equal(inside[1].error, 'permission_denied');
  assert.equal(inside[1].role, null);
  assert.equal(inside[2].error, 'human_only');
  const token = { ...anna, actor: 'token:t-1' };
  assert.deepEqual(call(token, 'instance_whoami'), holdsNothing);
  assert.equal(call(token, 'instance_role_list').role, null);
  assert.equal(call(anna, 'instance_whoami').fullAdmin, true, 'outside the call she is one');
});

test('until is inclusive, the Swiss calendar day, on the wall clock and never on the book clock', (t) => {
  // Mutants: `<=` for `<` in the lapse, UTC for Zurich, or deps.clock for the wall clock.
  const { anna, ivo } = rolesWorld();
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-03-01T12:00:00Z') });
  assert.equal(assign(anna, betrieb, 'ivo@muster.example', { until: '2027-03-31' }).ok, true);
  const holds = (/** @type {string} */ at, clock = '2020-01-01T00:00:00.000Z') => {
    t.mock.timers.setTime(new Date(at).getTime());
    return call({ ...ivo, clock: { now: () => clock } }, 'instance_whoami').rights.length > 0;
  };
  assert.equal(holds('2027-03-31T10:00:00Z', '2030-01-01T00:00:00.000Z'), true, 'a book clock past the date decides nothing');
  assert.equal(holds('2027-03-31T21:59:59Z'), true, '23:59 in Zurich on the last day');
  assert.equal(holds('2027-03-31T22:00:00Z'), false, 'midnight in Zurich, while UTC still says the 31st');
  assert.equal(entriesOf(anna, betrieb)[0].expired, true);
  refused(ivo, 'instance_role_list', {}, NONE);
  // The expired holder is a non-holder: it cannot even remove its own entry.
  refused(ivo, 'instance_role_unassign', { assignmentId: entriesOf(anna, betrieb)[0].id }, NONE);
});

test('one address is one kind: an identity of the other kind, and an entry naming it as the other kind, refuse the assign', () => {
  // Mutant: drop the entries leg of the mismatch -> the unredeemed agent address is named both ways.
  const { host, ws, anna } = rolesWorld();
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  refused(anna, 'instance_role_assign', { roleId: betrieb, match: { by: 'email', value: 'bot@muster.example' } }, { error: 'member_kind_mismatch', kind: 'agent', requested: 'human' });
  refused(anna, 'instance_role_assign', { roleId: betrieb, match: { by: 'email', value: 'bot@muster.example' }, kind: 'agent' }, { error: 'invalid_input', field: 'kind' });
  must(host, 'instance_settings_set', { key: 'instance.admins', value: ['anna@muster.example', 'beat@muster.example', 'bot@muster.example'], idempotencyKey: k() });
  // The agent identity goes (a copy drops every user row): the name stands, and the address is still an agent's.
  const close = openAccessGate(host.store, 'test_fixture');
  try {
    host.store.db.prepare("UPDATE user SET email = 'weg@muster.example' WHERE email = 'bot@muster.example'").run();
  } finally {
    close();
  }
  refused(anna, 'instance_role_assign', { roleId: betrieb, match: { by: 'email', value: 'bot@muster.example' } }, { error: 'member_kind_mismatch', kind: 'agent' });
  assert.equal(call(host, 'invite_member', { workspaceId: ws, email: 'bot@muster.example', role: 'viewer', idempotencyKey: k() }).error, 'instance_admin_address');
});

test('the invite guard reads every role: an address any entry names is minted only as the kind it was named as', () => {
  // Mutant: read instance.admins alone -> the agent identity is minted on the auditor's address.
  const { host, ws, anna } = rolesWorld();
  const revision = role(anna, 'Revision', ['roles_read']);
  assert.equal(assign(anna, revision, 'revision@treuhand.example', { until: day(30) }).ok, true);
  const invite = (/** @type {any} */ by, /** @type {string} */ kind) => call(by, 'invite_member', { workspaceId: ws, email: 'Revision@Treuhand.example', role: 'viewer', kind, idempotencyKey: k() });
  const before = instanceState(host);
  const told = invite(anna, 'agent');
  assert.equal(told.error, 'instance_admin_address');
  assert.equal(told.named, 'person', 'an instance admin is told how it is listed');
  assert.equal(instanceState(host), before);
  // A company owner who is no instance admin learns only that this kind is refused (lane I71).
  const carla = seat(host, host, ws, 'carla@muster.example', 'human', 'owner');
  const untold = invite(carla, 'agent');
  assert.equal(untold.error, 'instance_admin_address');
  assert.equal('named' in untold, false);
  assert.equal(invite(carla, 'human').ok, true, 'as the kind it was named as, it is minted');
});

test('an entry a person named void stays void, matches nobody and never counts', () => {
  // An agent identity on an address named as a person (planted: the invite guard refuses it).
  const { host, anna } = rolesWorld();
  const revision = role(anna, 'Revision', ['roles_read']);
  assert.equal(assign(anna, revision, 'neu@muster.example').ok, true);
  const close = openAccessGate(host.store, 'test_fixture');
  try {
    host.store.db.prepare("INSERT INTO user (id, actor_id, email, subject, display_name, kind, created_at) VALUES ('u-neu', 'member:u-neu', 'neu@muster.example', 'neu@muster.example', NULL, 'agent', '2026-01-01')").run();
  } finally {
    close();
  }
  assert.equal(entriesOf(anna, revision)[0].void, 'agent_seat');
  assert.deepEqual(call({ ...anna, actor: 'member:u-neu', subject: 'neu@muster.example' }, 'instance_whoami'), holdsNothing);
  refused(anna, 'instance_role_retire', { roleId: revision }, { error: 'role_in_use', holders: 1 });
});

test('the file holder is matched by no entry and holds everything', () => {
  const { host } = rolesWorld();
  const me = call(asFileHolder(host), 'instance_whoami');
  assert.equal(me.adminBy, 'file_holder');
  assert.equal(me.fullAdmin, true);
  assert.equal(me.rights.length, 9);
  assert.equal(me.views.length, 7);
  assert.equal('matchedBy' in me, false);
});
