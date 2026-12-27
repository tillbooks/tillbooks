// @ts-check
/**
 * D278.7, M01 US-M01.9 and US-M01.10: the instance table and its admin, proved by bites.
 *
 * Every guarantee the slice claims is asserted on the registry's own verbs, through the same deps a transport
 * builds (`served()` resolves a subject exactly as the served door does). The mutant each bite was proved
 * against is named beside it; each was run red once and restored (see the commit that added this file).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { isInstanceAdmin, instanceAdminRight } from '../../dist/core/instance/index.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { tenantSnapshot } from '../api/invariants.mjs';
import { asFileHolder, withoutHostGrant } from './support.mjs';

/** The registered verb `name`; a missing one fails the suite. @param {string} name @returns {any} */
const action = (name) => {
  const a = getAction(name);
  assert.ok(a !== undefined, `${name} is registered`);
  return a;
};
/** @param {any} deps @param {string} name @param {Record<string, unknown>} input @returns {any} */
const call = (deps, name, input) => action(name).run(deps, input);
/** @returns {any} */
const studio = () => asFileHolder(freshDeps());

/** The deps one served request runs under, resolved as the transport resolves them. */
function served(/** @type {any} */ deps, /** @type {string} */ subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...withoutHostGrant(deps), actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** Two companies on ONE store, each with a bound served person: anna in alpha, beat in beta. */
function instance() {
  const deps = studio();
  const alpha = String(mintWorkspace(deps, 'Alpha GmbH', 'ws-a').workspaceId);
  const beta = String(mintWorkspace(deps, 'Beta AG', 'ws-b').workspaceId);
  /** @type {[string, string, string][]} */
  const people = [[alpha, 'anna@alpha.example', 'i-a'], [beta, 'beat@beta.example', 'i-b']];
  for (const [ws, email, key] of people) {
    const inv = call(deps, 'invite_member', { workspaceId: ws, email, role: 'owner', idempotencyKey: key });
    assert.equal(inv.ok, true, JSON.stringify(inv));
    const acc = call(served(deps, email), 'accept_invite', { token: inv.token });
    assert.equal(acc.ok, true, JSON.stringify(acc));
  }
  return { deps, alpha, beta, anna: served(deps, 'anna@alpha.example'), beat: served(deps, 'beat@beta.example') };
}

const rows = (/** @type {any} */ deps, /** @type {string} */ table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('empty: no row, the default is today; a served owner of a company is no instance admin', () => {
  const { deps, anna } = instance();
  const list = call(deps, 'instance_settings_list', {});
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.deepEqual(list.viewer, { adminBy: 'file_holder' });
  const admins = list.settings.find((/** @type {any} */ s) => s.key === 'instance.admins');
  assert.deepEqual(admins.value, []);
  assert.equal(admins.overridden, false);
  assert.equal(admins.humanOnly, true);
  // Bite (mutant: a served actor counted as the file holder) : the owner of Alpha holds no instance right.
  const denied = call(anna, 'instance_settings_list', {});
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'permission_denied');
  assert.equal(denied.role, null);
});

test('happy: the file holder names anna; anna reads and writes as instance admin, beat stays out', () => {
  const { deps, anna, beat } = instance();
  const set = call(deps, 'instance_settings_set', { key: 'instance.admins', value: [' Anna@Alpha.example '], idempotencyKey: 'h-1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(set.value, ['anna@alpha.example'], 'trimmed and lower-cased');
  assert.equal(instanceAdminRight(deps.store, anna.actor, { identitySource: 'served_subject' }), 'instance_admins');
  assert.equal(isInstanceAdmin(deps.store, beat.actor, { identitySource: 'served_subject' }), false);
  const add = call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'beat@beta.example'], reason: 'Zweite Person', idempotencyKey: 'h-2' });
  assert.equal(add.ok, true, JSON.stringify(add));
  assert.equal(isInstanceAdmin(deps.store, beat.actor, { identitySource: 'served_subject' }), true);
  const hist = call(beat, 'instance_settings_history', { key: 'instance.admins' });
  assert.equal(hist.ok, true);
  assert.deepEqual(hist.changes.map((/** @type {any} */ c) => [c.actor, c.adminBy, c.reason]), [
    [anna.actor, 'instance_admins', 'Zweite Person'],
    ['studio', 'file_holder', null],
  ]);
});

test('bite, audit: every accepted write appends one instance log row naming its actor; the log is append-only', () => {
  const { deps } = instance();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'a-1' });
  call(deps, 'instance_settings_reset', { key: 'instance.admins', idempotencyKey: 'a-2' });
  const log = deps.store.db.prepare('SELECT kind, actor, admin_by FROM instance_setting_change ORDER BY rowid').all();
  // Mutant: drop appendInstanceChange from the reset path -> one row, red.
  assert.deepEqual(log.map((/** @type {any} */ r) => [r.kind, r.actor, r.admin_by]), [['set', 'studio', 'file_holder'], ['reset', 'studio', 'file_holder']]);
  assert.throws(() => deps.store.db.prepare('UPDATE instance_setting_change SET actor = ?').run('x'), /append_only/);
  assert.throws(() => deps.store.db.prepare('DELETE FROM instance_setting_change').run(), /append_only/);
});

test('bite, idempotent: a replay answers the first result and writes nothing; other arguments conflict', () => {
  const { deps } = instance();
  const input = { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'i-1' };
  const first = call(deps, 'instance_settings_set', input);
  const before = [rows(deps, 'instance_setting_change'), rows(deps, 'instance_idempotency')];
  const again = call(deps, 'instance_settings_set', input);
  // Mutant: skip the memo lookup -> the second call answers changed:false, not the first answer, red.
  assert.deepEqual(again, first);
  assert.deepEqual([rows(deps, 'instance_setting_change'), rows(deps, 'instance_idempotency')], before);
  const other = call(deps, 'instance_settings_set', { ...input, value: ['beat@beta.example'] });
  assert.equal(other.ok, false);
  assert.equal(other.error, 'idempotency_key_conflict');
  // The same value under a new key changes nothing and records nothing.
  const same = call(deps, 'instance_settings_set', { ...input, idempotencyKey: 'i-2' });
  assert.equal(same.ok, true);
  assert.equal(same.changed, false);
  assert.equal(rows(deps, 'instance_setting_change'), before[0]);
});

test('bite, a refusal is never memoised: the same key succeeds once the cause is gone', () => {
  const { deps, anna } = instance();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'r-0' });
  const refused = call(anna, 'instance_settings_set', { key: 'instance.admins', value: [], idempotencyKey: 'r-1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'last_instance_admin');
  // Mutant: memoInsert before the refusal check (memoise every answer) -> the retry replays the refusal, red.
  assert.equal(deps.store.db.prepare("SELECT COUNT(*) AS n FROM instance_idempotency WHERE key = 'r-1'").get().n, 0);
  const bad = call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['nicht-mail'], idempotencyKey: 'r-2' });
  assert.equal(bad.error, 'invalid_setting_value');
  const retry = call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'beat@beta.example'], idempotencyKey: 'r-2' });
  assert.equal(retry.ok, true, JSON.stringify(retry));
});

test('bite, last_instance_admin: a served admin cannot empty the list, by set or by reset; the file holder can', () => {
  const { deps, anna } = instance();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'l-0' });
  // Mutant: drop the `right === 'instance_admins'` rule -> both succeed, red.
  assert.equal(call(anna, 'instance_settings_set', { key: 'instance.admins', value: [], idempotencyKey: 'l-1' }).error, 'last_instance_admin');
  assert.equal(call(anna, 'instance_settings_reset', { key: 'instance.admins', idempotencyKey: 'l-2' }).error, 'last_instance_admin');
  assert.equal(isInstanceAdmin(deps.store, anna.actor, { identitySource: 'served_subject' }), true);
  // A handover is allowed: anna names beat and leaves.
  assert.equal(call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['beat@beta.example'], idempotencyKey: 'l-3' }).ok, true);
  assert.equal(isInstanceAdmin(deps.store, anna.actor, { identitySource: 'served_subject' }), false);
  const reset = call(deps, 'instance_settings_reset', { key: 'instance.admins', idempotencyKey: 'l-4' });
  assert.equal(reset.ok, true);
  assert.deepEqual(reset.value, []);
});

test('bite, no self-permissioning: an agent never writes the table; it is an instance admin only when a person names it', () => {
  const { deps, alpha } = instance();
  // The local agent seat (governed): refused person_only on a write, permission_denied on a read.
  const agent = { ...deps, actor: 'agent' };
  // Mutant: drop the governed check in personDoor (rights.ts) -> the local agent (it holds the grant: `till mcp`) writes, red.
  const w = call(agent, 'instance_settings_set', { key: 'instance.admins', value: ['agent@alpha.example'], idempotencyKey: 's-1' });
  assert.equal(w.error, 'human_only');
  assert.equal(w.reason, 'person_only');
  assert.equal(call(agent, 'instance_settings_list', {}).error, 'permission_denied');
  assert.equal(rows(deps, 'instance_setting'), 0);
  // A served member of kind agent.
  const inv = call(deps, 'invite_member', { workspaceId: alpha, email: 'bot@alpha.example', role: 'bookkeeper', kind: 'agent', idempotencyKey: 's-inv' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  call(served(deps, 'bot@alpha.example'), 'accept_invite', { token: inv.token });
  const bot = served(deps, 'bot@alpha.example');
  // Forced into the row behind the verbs' back (no person named it as an agent), it holds nothing and the list marks
  // the entry void (mutant: drop the namedAgents rule in admin.ts -> the bot reads, red).
  deps.store.db.prepare("INSERT INTO instance_setting (key, value_json, updated_at, updated_by) VALUES ('instance.admins', ?, 'x', 'x')").run(JSON.stringify(['bot@alpha.example']));
  assert.equal(isInstanceAdmin(deps.store, bot.actor, { identitySource: 'served_subject' }), false);
  const forced = call(deps, 'instance_settings_get', { key: 'instance.admins' }).setting.entries;
  assert.deepEqual(forced, [{ email: 'bot@alpha.example', kind: 'agent', void: 'agent_seat' }]);
  deps.store.db.prepare('DELETE FROM instance_setting').run();
  // D304 point 3: a PERSON names it. The write is the person's, audited with the person as actor and the agent named.
  const named = call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'bot@alpha.example'], idempotencyKey: 's-2' });
  assert.equal(named.ok, true, JSON.stringify(named));
  const log = call(deps, 'instance_settings_history', { key: 'instance.admins' }).changes[0];
  assert.deepEqual([log.actor, log.adminBy, log.namedAgents], ['studio', 'file_holder', ['bot@alpha.example']]);
  assert.deepEqual(call(deps, 'instance_settings_get', { key: 'instance.admins' }).setting.entries, [
    { email: 'anna@alpha.example', kind: 'human' },
    { email: 'bot@alpha.example', kind: 'agent' },
  ]);
  // The named agent reads as an instance admin ...
  assert.equal(instanceAdminRight(deps.store, bot.actor, { identitySource: 'served_subject' }), 'instance_admins');
  assert.equal(call(bot, 'instance_settings_list', {}).ok, true);
  // ... and never writes: it cannot add itself again, add another agent, remove a person or reset (mutant: drop the
  // governed check in personDoor (rights.ts) -> red).
  for (const [verb, input] of /** @type {[string, Record<string, unknown>][]} */ ([
    ['instance_settings_set', { key: 'instance.admins', value: ['bot@alpha.example'] }],
    ['instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'bot@alpha.example', 'bot2@alpha.example'] }],
    ['instance_settings_reset', { key: 'instance.admins' }],
  ])) {
    const r = call(bot, verb, { ...input, idempotencyKey: `s-bot-${verb}-${JSON.stringify(input).length}` });
    assert.equal(r.error, 'human_only', JSON.stringify(r));
  }
  assert.equal(rows(deps, 'instance_setting_change'), 1);
  // A served admin may not hand the instance to agents only: an agent reads, it never writes (last_instance_admin).
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'bot@alpha.example'], idempotencyKey: 's-3' });
  const anna = served(deps, 'anna@alpha.example');
  assert.equal(call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['bot@alpha.example'], idempotencyKey: 's-4' }).error, 'last_instance_admin');
  // A personal API token of a listed person is a machine too.
  assert.equal(isInstanceAdmin(deps.store, 'token:tok_1', { identitySource: 'served_subject' }), false);
});

test('bite, the served stranger and a pending invitee hold nothing', () => {
  const { deps, alpha } = instance();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['carla@alpha.example'], idempotencyKey: 'p-0' });
  // carla is invited (her e-mail is listed) but never accepted: her subject resolves to the stranger.
  call(deps, 'invite_member', { workspaceId: alpha, email: 'carla@alpha.example', role: 'viewer', idempotencyKey: 'p-inv' });
  const stranger = served(deps, 'carla@alpha.example');
  assert.equal(call(stranger, 'instance_settings_get', { key: 'instance.admins' }).error, 'permission_denied');
});

test('§H-TENANT: the instance table is not tenant data; no workspace verb reads or writes it, no tenant row moves', () => {
  const { deps, alpha, beta, anna } = instance();
  const a0 = tenantSnapshot(deps.store, alpha);
  const b0 = tenantSnapshot(deps.store, beta);
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 't-0' });
  call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'beat@beta.example'], idempotencyKey: 't-1' });
  assert.deepEqual(tenantSnapshot(deps.store, alpha), a0, 'no row of Alpha moved');
  assert.deepEqual(tenantSnapshot(deps.store, beta), b0, 'no row of Beta moved');
  for (const table of ['instance_setting', 'instance_setting_change', 'instance_idempotency']) {
    const cols = deps.store.db.prepare(`PRAGMA table_info(${table})`).all().map((/** @type {any} */ c) => c.name);
    assert.equal(cols.includes('workspace_id'), false, `${table} carries no workspace_id`);
  }
  // A workspace's own settings verbs never resolve an instance key, in either company.
  for (const ws of [alpha, beta]) {
    assert.equal(call(deps, 'settings_get', { workspaceId: ws, key: 'instance.admins' }).error, 'unknown_setting');
    const write = call(deps, 'settings_set', { workspaceId: ws, key: 'instance.admins', value: 'x@y.example', idempotencyKey: `t-ws-${ws}` });
    assert.equal(write.ok, false);
    const listed = call(deps, 'settings_list', { workspaceId: ws });
    assert.equal(listed.settings.some((/** @type {any} */ s) => s.key.startsWith('instance.')), false);
  }
  // An owner of one company gains nothing over the instance from that seat (beat owns Beta and is not listed... yet).
  const beat = served(deps, 'beat@beta.example');
  call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 't-2' });
  assert.equal(call(beat, 'instance_settings_list', {}).error, 'permission_denied');
});

test('error: unknown key, bad value, bad history cursor', () => {
  const { deps } = instance();
  assert.equal(call(deps, 'instance_settings_get', { key: 'instance.nope' }).error, 'unknown_setting');
  assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: 'anna@alpha.example', idempotencyKey: 'e-1' }).error, 'invalid_setting_value');
  assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['a@b.example', 'A@B.example '], idempotencyKey: 'e-2' }).value.length, 1);
  assert.equal(call(deps, 'instance_settings_history', { before: 'ichg_none' }).error, 'invalid_input');
  assert.equal(call(deps, 'instance_settings_history', { limit: 0 }).error, 'invalid_input');
  assert.equal(rows(deps, 'instance_setting_change'), 1);
});

test('explain: the door the run asks is the door explain_permission asks', () => {
  const { deps, anna } = instance();
  const set = action('instance_settings_set');
  assert.equal(typeof set.door, 'function');
  assert.equal(set.door({ ...deps, actor: 'agent' }, {}).error, 'human_only');
  assert.equal(set.door(anna, {}).error, 'permission_denied');
  assert.equal(set.door(deps, {}), undefined);
});

test('bite, a plugin call is never an instance admin, even running as a listed person', () => {
  const { deps, anna } = instance();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'pl-0' });
  assert.equal(isInstanceAdmin(deps.store, anna.actor, { identitySource: 'served_subject' }), true);
  // Mutant: admin.ts without isGovernedSeat (the user.kind check alone) -> the plugin passes as anna, red.
  withinPluginCall(anna.actor, () => {
    assert.equal(isInstanceAdmin(deps.store, anna.actor, { identitySource: 'served_subject' }), false);
    assert.equal(call(anna, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'x@y.example'], idempotencyKey: 'pl-1' }).error, 'human_only');
  });
});
