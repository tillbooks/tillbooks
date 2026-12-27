// @ts-check
/**
 * M01 US-M01.50 (R1): THE ATTACKS ON THE INSTANCE ROLES, each refused with nothing written (`refused` compares every
 * instance table before and after). Numbers are the spec's. Attacks 22, 23, 24, 25, 29, 30 and 31 act through verbs of
 * later slices (suspension S3, profile S5, recovery and company creation S2, maintenance and readyz S8 and E5); the
 * full-admin door they will meet is proved for every key and verb of today in `instance-roles-guard.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { envCreate, envCopy } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { openAccessGate } from '../../dist/core/access/accessGate.js';
import { instanceRoleDefine } from '../../dist/core/instance/index.js';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';
import { asFileHolder, assign, call, day, FULL, instanceState, k, must, NONE, plantEntry, refused, role, rolesWorld, seat, unassign, userId, withoutHostGrant } from './support.mjs';

const ADMIN = 'instance_admin';
const ADMINS = 'instance.admins';
const mail = (/** @type {string} */ value) => ({ by: 'email', value });
const set = (/** @type {any} */ deps, /** @type {unknown} */ value) => call(deps, 'instance_settings_set', { key: ADMINS, value, idempotencyKey: k() });
const entries = (/** @type {any} */ deps, roleId = ADMIN) => must(deps, 'instance_role_get', { roleId }).role.entries;
const LAST = { error: 'last_instance_admin' };
const SELF = { error: 'self_bound', level: 'instance' };

/** ivo holds «Betrieb» and «Revision», support a dated built-in entry: every read, no write. */
function lesser() {
  const w = rolesWorld();
  const betrieb = role(w.anna, 'Betrieb', ['operations_read']);
  const revision = role(w.anna, 'Revision', ['roles_read', 'people_read']);
  const ivoRow = assign(w.anna, betrieb, 'ivo@muster.example').assignmentId;
  assert.equal(assign(w.anna, revision, 'ivo@muster.example').ok, true);
  const supportRow = assign(w.anna, ADMIN, 'support@muster.example', { until: day(20) }).assignmentId;
  return { ...w, betrieb, revision, ivoRow, supportRow };
}

test('1, 2, 19, 20: a lesser or dated holder widens nothing, strips nobody, extends nothing and gives nothing', () => {
  // Mutants: accept a dated entry as full admin; open the unassign door to any holder.
  const { ivo, support, betrieb, revision, supportRow, anna } = lesser();
  const annaRow = assign(anna, betrieb, 'support@muster.example').assignmentId;
  for (const [who, own] of [[ivo, 'ivo@muster.example'], [support, 'support@muster.example']]) {
    refused(who, 'instance_role_define', { name: 'Support 2', rights: ['roles_read'] }, FULL);
    refused(who, 'instance_role_define', { roleId: betrieb, name: 'Betrieb', rights: ['roles_read', 'operations_read'] }, FULL);
    refused(who, 'instance_role_retire', { roleId: revision }, FULL);
    for (const until of [undefined, day(1), day(20), day(400)]) {
      for (const value of [own, own.toUpperCase(), ` ${own} `, 'komplize@nirgends.example']) {
        refused(who, 'instance_role_assign', { roleId: ADMIN, match: mail(value), ...(until === undefined ? {} : { until }) }, FULL);
      }
    }
    refused(who, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, FULL);
    refused(who, 'instance_role_unassign', { assignmentId: 'admins: ANNA@muster.example' }, FULL);
    refused(who, 'instance_role_unassign', { assignmentId: `admins:${own}` }, FULL);
    refused(who, 'instance_role_unassign', { assignmentId: 'nie' }, FULL);
    refused(who, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example', 'beat@muster.example', own] }, FULL);
    refused(who, 'instance_settings_reset', { key: ADMINS }, FULL);
    refused(who, 'instance_settings_set', { key: 'instance.served_admin_floor', value: 'any_entry' }, FULL);
  }
  refused(ivo, 'instance_role_unassign', { assignmentId: supportRow }, FULL);
  refused(ivo, 'instance_role_unassign', { assignmentId: annaRow }, FULL);
  // The one write each may make: its own entry goes, and with it the rights.
  assert.equal(unassign(support, supportRow).ok, true);
  assert.equal(call(support, 'instance_whoami').adminBy, 'instance_role');
  assert.equal(unassign(support, annaRow).ok, true);
  assert.equal(call(support, 'instance_whoami').adminBy, null);
  refused(support, 'instance_role_unassign', { assignmentId: annaRow }, NONE);
});

test('own entries: a full admin writes none naming itself, in either home, any spelling, any date; it may only remove one', () => {
  // Mutants: compare the raw value; ask the entry's own identifier only; drop the rule on the settings route.
  const { anna, beat, host } = rolesWorld();
  const betrieb = role(beat, 'Betrieb', ['operations_read']);
  for (const value of ['anna@muster.example', 'ANNA@MUSTER.EXAMPLE', '\tanna@muster.example ']) {
    for (const until of [undefined, day(1), day(300)]) {
      for (const roleId of [ADMIN, betrieb]) refused(anna, 'instance_role_assign', { roleId, match: mail(value), ...(until === undefined ? {} : { until }) }, SELF);
    }
  }
  // Beat dates her entry; she can neither open it again on the list nor restate it.
  assert.equal(assign(beat, ADMIN, 'anna@muster.example', { until: day(9) }).ok, true);
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['beat@muster.example', 'anna@muster.example'] }, FULL);
  assert.equal(assign(beat, ADMIN, 'anna@muster.example').ok, true);
  // Off the list and on again in two saves of her own: the second is a new line naming herself.
  assert.equal(set(anna, ['beat@muster.example']).ok, true);
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['beat@muster.example', 'anna@muster.example'] }, NONE);
  // A line already on the list is not written: a re-save by its holder passes.
  assert.equal(set(beat, ['beat@muster.example', 'ivo@muster.example']).ok, true);
  assert.equal(set(beat, ['Beat@Muster.example', 'ivo@muster.example']).changed, false);
  // A dated full-admin entry under a full admin: beat adds itself on the list while its line is gone (planted row).
  must(host, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example'], idempotencyKey: k() });
  refused(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example', userId(anna)] }, { error: 'invalid_setting_value' });
});

test('3, 26: a full admin adds no right to a role with an entry naming it, whatever its marks; taking one away passes', () => {
  // Mutant: ask matching entries only -> the dormant and expired ones slip through.
  const { host, anna, beat } = rolesWorld();
  const id = role(beat, 'Betrieb', ['operations_read']);
  const row = assign(beat, id, 'anna@muster.example').assignmentId;
  const widen = { roleId: id, name: 'Betrieb', rights: ['operations_read', 'roles_read'] };
  refused(anna, 'instance_role_define', widen, SELF);
  assert.equal(call(anna, 'instance_role_define', { roleId: id, name: 'Technik', rights: ['operations_read'], idempotencyKey: k() }).ok, true, 'a new name widens nothing');
  assert.equal(unassign(beat, row).ok, true);
  for (const e of [
    { id: 'p-dormant', by: 'user_id', value: userId(anna) },
    { id: 'p-subject', by: 'subject', value: 'anna@muster.example' },
    { id: 'p-expired', by: 'email', value: 'anna@muster.example', until: '2020-01-01' },
    { id: 'p-void', by: 'email', value: 'anna@muster.example', kind: 'agent' },
  ]) {
    plantEntry(host, { ...e, roleId: id });
    refused(anna, 'instance_role_define', widen, SELF);
    assert.equal(unassign(beat, e.id).ok, true, e.id);
  }
  assert.equal(call(anna, 'instance_role_define', { ...widen, idempotencyKey: k() }).ok, true, 'once no entry names her');
});

test('4: the built-in role cannot be reshaped or retired, and a custom role never touches the last-admin rule', () => {
  const { anna } = rolesWorld();
  refused(anna, 'instance_role_retire', { roleId: ADMIN }, { error: 'builtin_fixed' });
  refused(anna, 'instance_role_define', { roleId: ADMIN, name: 'Instanz-Admin', rights: ['roles_read'] }, { error: 'builtin_fixed' });
});

test('6, 7, 10: no agent, token or plugin reaches a write through any face, and no attempt leaves a Vorschlag', () => {
  const { host, ws, anna, bot } = rolesWorld();
  assert.equal(set(host, ['anna@muster.example', 'beat@muster.example', 'bot@muster.example']).ok, true);
  const betrieb = role(anna, 'Betrieb', ['operations_read']);
  const writes = {
    instance_role_define: { name: 'X', rights: ['roles_read'] },
    instance_role_retire: { roleId: betrieb },
    instance_role_assign: { roleId: ADMIN, match: mail('x@y.example') },
    instance_role_unassign: { assignmentId: 'admins:bot@muster.example' },
    instance_settings_set: { key: 'instance.agent_admins', value: 'person_named' },
    instance_settings_reset: { key: ADMINS },
  };
  const byName = (/** @type {any} */ deps, /** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => {
    const r = call(deps, 'call_tool', { name, args });
    return [r.error, r.reason];
  };
  const drafts = () => host.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n;
  const state = instanceState(host);
  const n = drafts();
  for (const [verb, input] of Object.entries(writes)) {
    const action = /** @type {any} */ (getAction(verb));
    for (const seatDeps of [bot, { ...host, actor: 'agent' }, { ...anna, actor: 'token:t-1' }, { ...anna, actor: 'token:t-1', identitySource: 'local_client', localFiles: { home: tmpdir() } }]) {
      const keyed = () => ({ ...input, idempotencyKey: k() });
      assert.deepEqual([call(seatDeps, verb, keyed()).error, call(seatDeps, verb, keyed()).reason], ['human_only', 'person_only'], `${verb} as ${seatDeps.actor}`);
      for (const [face, r] of /** @type {[string, any][]} */ ([['REST', handleRest(verb, keyed(), seatDeps).body], ['MCP', runGoverned(seatDeps, action, { ...keyed(), workspaceId: ws })]])) {
        assert.deepEqual([r.error, r.reason], ['human_only', 'person_only'], `${verb} as ${seatDeps.actor} through ${face}`);
      }
      assert.deepEqual(byName(seatDeps, verb, keyed()), ['call_tool_not_dispatchable', 'human_only'], `${verb} as ${seatDeps.actor} through call_tool`);
    }
    // 9: call_tool dispatches no human-only verb, for a full admin either.
    assert.deepEqual(byName(anna, verb, { ...input, idempotencyKey: k() }), ['call_tool_not_dispatchable', 'human_only'], `${verb} through call_tool`);
  }
  assert.equal(instanceState(host), state);
  assert.equal(drafts(), n, 'no Vorschlag');
});

test('8: a replay carrying a full admin or the file holder writes nothing, denylist or not', () => {
  // Mutant: drop the replay leg of personDoor -> a firing gives a role as anna.
  const { host, ws, anna } = rolesWorld();
  for (const author of [{ ...anna, replay: true }, { ...withoutHostGrant(host), actor: anna.actor, replay: true }]) {
    for (const [verb, input] of Object.entries({
      instance_role_define: { name: 'X', rights: ['roles_read'] },
      instance_role_assign: { roleId: ADMIN, match: mail('x@y.example') },
      instance_role_unassign: { assignmentId: 'admins:anna@muster.example' },
      instance_role_retire: { roleId: 'irole_1' },
      instance_settings_set: { key: ADMINS, value: ['x@y.example'] },
      instance_settings_reset: { key: ADMINS },
    })) refused(author, verb, input, { error: 'human_only', reason: 'person_only' });
  }
  refused({ ...host, replay: true }, 'instance_role_define', { name: 'X', rights: ['roles_read'] }, NONE);
  for (const verb of ['instance_role_define', 'instance_role_retire', 'instance_role_assign', 'instance_role_unassign']) {
    const r = call(host, 'create_automation_rule', { workspaceId: ws, name: 'R', trigger: { event: 'contact.created' }, conditions: [], action: { tool: verb, inputTemplate: {} }, idempotencyKey: k() });
    assert.equal(r.error, 'action_not_automatable', `${verb} in a rule: ${JSON.stringify(r)}`);
  }
});

test('the last full admin: no route of a served person leaves the instance without one, alone or combined', () => {
  // Mutants: drop settle's floor; count dated entries; count unbound addresses under bound_person.
  const { host, ws, anna, ivo } = rolesWorld();
  assert.equal(unassign(anna, 'admins:beat@muster.example').ok, true);
  must(host, 'invite_member', { workspaceId: ws, email: 'neu@muster.example', role: 'viewer', idempotencyKey: k() });
  assert.equal(assign(anna, ADMIN, 'neu@muster.example').ok, true, 'invited, not redeemed');
  assert.equal(assign(anna, ADMIN, 'niemand@nirgends.example').ok, true);
  assert.equal(assign(anna, ADMIN, 'ivo@muster.example', { until: '2099-12-31' }).ok, true, 'dated');
  assert.equal(assign(anna, role(anna, 'Alles', ['people_read', 'companies_read', 'signin_read', 'operations_read', 'roles_read']), 'ivo@muster.example').ok, true);
  refused(anna, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, LAST);
  refused(anna, 'instance_role_unassign', { assignmentId: ' admins:anna@muster.example' }, { error: 'invalid_input' });
  refused(anna, 'instance_settings_reset', { key: ADMINS }, LAST);
  for (const value of [[], ['neu@muster.example'], ['niemand@nirgends.example', 'ivo@nirgends.example'], ['bot@muster.example'], ['\u0430nna@muster.example']]) {
    refused(anna, 'instance_settings_set', { key: ADMINS, value }, LAST);
  }
  // Naming ivo on the list opens his dated entry, so he counts; anna may then go, by either route.
  assert.equal(set(anna, ['ivo@muster.example', 'anna@muster.example']).ok, true);
  assert.equal(unassign(anna, 'admins:anna@muster.example').ok, true);
  assert.equal(call(ivo, 'instance_whoami').fullAdmin, true);
  refused(ivo, 'instance_role_unassign', { assignmentId: 'admins:ivo@muster.example' }, LAST);
  // Whoever holds the file is not bound (D304 point 2).
  must(host, 'instance_settings_reset', { key: ADMINS, idempotencyKey: k() });
  assert.equal(call(ivo, 'instance_whoami').fullAdmin, false);
});

test('a peer cannot be dated away: an until on the last other full admin is judged by who is left', () => {
  const { anna, beat } = rolesWorld();
  assert.equal(assign(anna, ADMIN, 'beat@muster.example', { until: day(1) }).ok, true, 'anna still stands');
  refused(beat, 'instance_role_assign', { roleId: ADMIN, match: mail('anna@muster.example'), until: day(1) }, FULL);
});

test('close never empties the instance, and the last-admin rule judges the whole write', () => {
  // Mutant: close open-ended peers -> ivo, whom beat named, would go with beat.
  const { host, anna, beat, ivo } = rolesWorld();
  must(anna, 'instance_settings_set', { key: 'instance.unassign_given', value: 'close', idempotencyKey: k() });
  assert.equal(assign(beat, ADMIN, 'ivo@muster.example').ok, true);
  assert.equal(unassign(anna, 'admins:beat@muster.example').ok, true);
  assert.equal(call(ivo, 'instance_whoami').fullAdmin, true);
  assert.equal(unassign(anna, 'admins:ivo@muster.example').ok, true);
  const given = assign(anna, role(anna, 'Betrieb', ['operations_read']), 'ivo@muster.example').assignmentId;
  refused(anna, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, LAST);
  assert.equal(entries(anna).length, 1);
  // The file holder removes her: her grants end in the same write.
  const r = unassign(host, 'admins:anna@muster.example');
  assert.deepEqual(r.closedGiven, [given]);
  assert.equal(call(ivo, 'instance_whoami').adminBy, null);
});

test('27: the holder cannot make itself the giver, so its entry still ends with its grantor', () => {
  const { anna, beat, ivo } = rolesWorld();
  must(anna, 'instance_settings_set', { key: 'instance.unassign_given', value: 'close', idempotencyKey: k() });
  const id = role(beat, 'Betrieb', ['operations_read']);
  assert.equal(assign(beat, ADMIN, 'ivo@muster.example').ok, true);
  const row = assign(beat, id, 'ivo@muster.example', { until: day(50) }).assignmentId;
  refused(ivo, 'instance_role_assign', { roleId: id, match: mail('ivo@muster.example'), until: day(5) }, SELF);
  assert.deepEqual(unassign(anna, 'admins:beat@muster.example').closedGiven, [row]);
});

test('17: a removed admin replays nothing: the door is asked before the memo', () => {
  // Mutant: answer the memo before the door.
  const { anna, beat } = rolesWorld();
  const input = { name: 'Betrieb', rights: ['operations_read'], idempotencyKey: 'same-key' };
  must(beat, 'instance_role_define', input);
  assert.equal(unassign(anna, 'admins:beat@muster.example').ok, true);
  refused(beat, 'instance_role_define', input, NONE);
});

test('18: a workspace owner holds no instance right, and an instance role gives no seat', () => {
  const { host, ws, anna, ivo } = rolesWorld();
  const carla = seat(host, host, ws, 'carla@muster.example', 'human', 'owner');
  refused(carla, 'instance_role_list', {}, NONE);
  refused(carla, 'instance_role_assign', { roleId: ADMIN, match: mail('carla@muster.example') }, NONE);
  const other = String(must(asFileHolder(host), 'create_workspace', { name: 'Zweite Probe GmbH', idempotencyKey: k() }).workspaceId);
  assert.equal(assign(anna, ADMIN, 'ivo@muster.example').ok, true);
  assert.equal(call(ivo, 'list_members', { workspaceId: other }).ok, false);
});

test('the two-process race: a right taken away between the door and the write is gone', () => {
  // Mutant: ask the door once, outside the transaction.
  const { host, anna, beat } = rolesWorld();
  let armed = true;
  const racing = new Proxy(host.store, {
    get(target, prop) {
      if (prop === 'tx') {
        return (/** @type {() => unknown} */ body) => {
          // Another process removes beat after the first door answered and before the write lock is held.
          if (armed) {
            armed = false;
            assert.equal(unassign(anna, 'admins:beat@muster.example').ok, true);
          }
          return target.tx(body);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  // The engine verb itself: the argument claim of the registry would open its own transaction first.
  const caller = { store: racing, actor: beat.actor, identitySource: beat.identitySource, clock: beat.clock, ids: beat.ids, governed: false };
  const r = /** @type {any} */ (instanceRoleDefine(/** @type {any} */ (caller), { name: 'Schnell', rights: ['roles_read'], idempotencyKey: k() }));
  assert.equal(armed, false, 'the race was run');
  assert.deepEqual([r.error, r.role], ['permission_denied', null]);
  assert.equal(must(anna, 'instance_role_list').roles.length, 1);
});

test('an open-ended built-in entry in the role table (what R2 will write by user id) binds like a line of the list', () => {
  // Mutants: let `close` end it, or let its holder add its own address to instance.admins.
  const { host, anna, beat, ivo } = rolesWorld();
  must(anna, 'instance_settings_set', { key: 'instance.unassign_given', value: 'close', idempotencyKey: k() });
  plantEntry(host, { id: 'p-peer', roleId: ADMIN, by: 'email', value: 'ivo@muster.example', assignedBy: beat.actor });
  assert.equal(call(ivo, 'instance_whoami').fullAdmin, true);
  refused(ivo, 'instance_settings_set', { key: ADMINS, value: ['anna@muster.example', 'beat@muster.example', ' IVO@muster.example'] }, SELF);
  const r = unassign(anna, 'admins:beat@muster.example');
  assert.deepEqual([r.ok, r.closedGiven], [true, undefined]);
  assert.equal(call(ivo, 'instance_whoami').fullAdmin, true, 'a peer in its own right');
  // It counts for the floor too: anna may go, ivo may not follow.
  assert.equal(unassign(anna, 'admins:anna@muster.example').ok, true);
  refused(ivo, 'instance_role_unassign', { assignmentId: 'p-peer' }, LAST);
});

// --- 12: a landscape copy ----------------------------------------------------------------------------------------------

test('12: an instance env_copy keeps the target\'s roles, entries and log; the source\'s never travel', () => {
  // Mutant: leave the role tables out of INSTANCE_TABLES.
  const dir = mkdtempSync(join(tmpdir(), 'till-roles-'));
  const AT = '2026-01-01T00:00:00.000Z';
  const seeder = (/** @type {string} */ name) => (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: `${name} Probe AG` });
    if (!c.ok) throw new Error('seed');
    const deps = asFileHolder({ store, clock: { now: () => AT }, ids: systemIdGen });
    must(deps, 'instance_settings_set', { key: ADMINS, value: [`admin@${name.toLowerCase()}.example`], idempotencyKey: k() });
    const id = role(deps, `Rolle ${name}`, ['operations_read']);
    assert.equal(assign(deps, id, `ivo@${name.toLowerCase()}.example`).ok, true);
    plantEntry(deps, { id: `p-${name}`, roleId: ADMIN, by: 'user_id', value: 'u-weg' });
    store.close();
  };
  try {
    const ldeps = withMaskedCopiesOn({
      supportDir: dir,
      environmentsRoot: join(dir, 'environments'),
      mainDbPath: join(dir, 'main', 'till.db'),
      actor: 'owner',
      now: () => AT,
      seeders: { src: seeder('Quelle'), dst: seeder('Ziel') },
      ids: systemIdGen,
      clock: { now: () => AT },
    });
    assert.equal(envCreate(ldeps, { name: 'src', policy: 'synthetic', seed: 'src', tierRank: 250, confirmed: true }).ok, true);
    assert.equal(envCreate(ldeps, { name: 'dst', policy: 'synthetic', seed: 'dst', tierRank: 40, confirmed: true }).ok, true);
    const r = envCopy(ldeps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    const store = new SqliteStore({ location: join(dir, 'environments', 'dst', 'till.db') });
    try {
      const deps = asFileHolder({ store, clock: { now: () => AT }, ids: systemIdGen });
      const { roles } = must(deps, 'instance_role_list');
      assert.deepEqual(roles.map((/** @type {any} */ x) => x.name), ['Instanz-Admin', 'Rolle Ziel']);
      assert.deepEqual(roles.flatMap((/** @type {any} */ x) => x.entries.map((/** @type {any} */ e) => e.value)), ['admin@ziel.example', 'u-weg', 'ivo@ziel.example']);
      assert.equal(roles[0].entries[1].void, 'no_identity');
      assert.equal(must(deps, 'instance_role_history').changes.length, 3, 'the log too');
      assert.throws(() => store.db.prepare('DELETE FROM instance_role_change').run(), /append_only/);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a person who redeems a named agent\'s address in a copy is nobody (void person_seat), and never counts', () => {
  const { host, anna } = rolesWorld();
  assert.equal(set(host, ['anna@muster.example', 'bot@muster.example']).ok, true);
  const close = openAccessGate(host.store, 'test_fixture');
  try {
    host.store.db.prepare("UPDATE user SET email = 'alt@muster.example', subject = 'alt@muster.example' WHERE email = 'bot@muster.example'").run();
    host.store.db.prepare("INSERT INTO user (id, actor_id, email, subject, kind, created_at) VALUES ('u-p', 'member:u-p', 'bot@muster.example', 'bot@muster.example', 'human', '2026-01-01')").run();
  } finally {
    close();
  }
  const planted = { ...anna, actor: 'member:u-p', subject: 'bot@muster.example' };
  refused(planted, 'instance_role_list', {}, NONE);
  assert.equal(entries(anna)[1].void, 'person_seat');
  refused(anna, 'instance_role_unassign', { assignmentId: 'admins:anna@muster.example' }, LAST);
});

test('explain_permission predicts the door for a lesser holder, a full admin and the file holder', () => {
  // Mutant: drop the localFiles pass-through -> the file holder is predicted refused.
  const { host, ws, anna, ivo, betrieb } = lesser();
  const ask = (/** @type {any} */ deps) => call(deps, 'explain_permission', { workspaceId: ws, verb: 'instance_role_define', input: { roleId: betrieb, name: 'X', rights: ['roles_read'], idempotencyKey: 'e' } });
  const told = ask(ivo);
  assert.deepEqual([told.verdict, told.refusal?.needs], ['refuse', 'full_admin'], JSON.stringify(told));
  assert.deepEqual([ask(anna).verdict, ask(host).verdict], ['execute', 'execute']);
});
