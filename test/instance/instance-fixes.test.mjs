// @ts-check
/**
 * M01 (D278.7, D304): the instance table after its critic (report `docs/planning/critics/instance-table-code-critic.md`).
 * One bite per guarantee the fix claims: M1 (the file holder is named positively), M2 (no company owner turns a named
 * admin into an agent; a void entry is marked), D304 point 3 (an agent is an instance admin only when a person names
 * it, and it never writes, by any face) and L2 (the engine's own same-key check). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { localFileGrantFor } from '../../dist/api/up.js';
import { runInstanceCli } from '../../dist/api/instance-cli.js';
import { instanceAdminRight, instanceSettingsSet, isInstanceFileHolder, isNamedInstanceAdmin } from '../../dist/core/instance/index.js';
import { openAccessGate } from '../../dist/core/access/accessGate.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { asFileHolder, withoutHostGrant } from './support.mjs';

/** @param {string} name @returns {any} */
const action = (name) => {
  const a = getAction(name);
  assert.ok(a !== undefined, `${name} is registered`);
  return a;
};
/** @param {any} deps @param {string} name @param {Record<string, unknown>} input @returns {any} */
const call = (deps, name, input) => action(name).run(deps, input);
const count = (/** @type {any} */ deps, /** @type {string} */ table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function served(/** @type {any} */ deps, /** @type {string} */ subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...withoutHostGrant(deps), actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** Alpha (the Studio's) with anna as a bound owner and bot as a bound agent identity; Beta owned by carla. */
function world() {
  const deps = asFileHolder(freshDeps());
  const alpha = String(mintWorkspace(deps, 'Alpha Fix GmbH', 'ws-a').workspaceId);
  const beta = String(mintWorkspace(deps, 'Beta Fix AG', 'ws-b').workspaceId);
  /** @type {[string, string, string, string][]} */
  const people = [
    [alpha, 'anna@alpha.example', 'owner', 'human'],
    [alpha, 'bot@alpha.example', 'bookkeeper', 'agent'],
    [beta, 'carla@beta.example', 'owner', 'human'],
  ];
  for (const [ws, email, role, kind] of people) {
    const inv = call(deps, 'invite_member', { workspaceId: ws, email, role, kind, idempotencyKey: `inv-${email}` });
    assert.equal(inv.ok, true, JSON.stringify(inv));
    assert.equal(call(served(deps, email), 'accept_invite', { token: inv.token }).ok, true, email);
  }
  return { deps, alpha, beta, anna: served(deps, 'anna@alpha.example'), bot: served(deps, 'bot@alpha.example'), carla: served(deps, 'carla@beta.example') };
}

// --- M1: the file holder is named positively ---------------------------------------------------------------------

test('M1: only a local_client face holding the local-file grant is the file holder; absence proves nothing', () => {
  const { deps } = world();
  const studio = (/** @type {Record<string, unknown>} */ extra) => ({ ...withoutHostGrant(deps), actor: 'studio', ...extra });
  // The loopback Studio of a local `till up` (both legs): the file holder.
  assert.equal(call(studio({ identitySource: 'local_client', localFiles: { home: tmpdir() } }), 'instance_settings_list', {}).viewer.adminBy, 'file_holder');
  // A LAN-paired Studio: `till up` on a non-loopback bind hands out no grant (`localFileGrantFor`), so the paired
  // browser is the Studio seat with `local_client` and nothing more. Mutant: drop `fileHolder === true` -> red.
  assert.equal(localFileGrantFor({ served: false, host: '0.0.0.0', home: tmpdir() }), undefined);
  assert.equal(call(studio({ identitySource: 'local_client' }), 'instance_settings_list', {}).error, 'permission_denied');
  assert.equal(call(studio({ identitySource: 'local_client' }), 'instance_settings_set', { key: 'instance.admins', value: ['lan@x.example'], idempotencyKey: 'lan' }).error, 'permission_denied');
  // No identity at all (an embedder, a harness): unknown, never local. Mutant: `identitySource !== 'served_subject'`.
  assert.equal(call(studio({ localFiles: { home: tmpdir() } }), 'instance_settings_list', {}).error, 'permission_denied');
  assert.equal(count(deps, 'instance_setting'), 0);
});

test('M1: an internal replay is never the file holder, even inside the loopback host with the grant', () => {
  const { deps, anna } = world();
  // Mutant: drop `replay !== true` in isInstanceFileHolder -> the replayed Studio actor writes, red.
  const replayed = { ...deps, replay: true };
  assert.equal(call(replayed, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'rp-1' }).error, 'permission_denied');
  assert.equal(isInstanceFileHolder(deps.store, 'studio', { identitySource: 'local_client', fileHolder: true, replay: true }), false);
  // A member's actor replayed in the host's process (identity and grant carried over): judged by the list.
  const memberReplay = { ...deps, actor: anna.actor, replay: true };
  assert.equal(call(memberReplay, 'instance_settings_list', {}).error, 'permission_denied');
  assert.equal(instanceAdminRight(deps.store, anna.actor, { identitySource: 'local_client', fileHolder: true }), null);
  assert.equal(count(deps, 'instance_setting'), 0);
  // Once anna is listed, her actor is an instance admin whatever identity source a path carries (mutant: judge only a
  // served_subject by the list -> a replayed or unmarked member falls to the file-holder rule and is refused, red).
  assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'rp-2' }).ok, true);
  for (const who of /** @type {any[]} */ ([{}, { identitySource: 'local_client' }, { identitySource: 'local_client', fileHolder: true }, { replay: true }])) {
    assert.equal(instanceAdminRight(deps.store, anna.actor, who), 'instance_admins', JSON.stringify(who));
  }
  // A governed seat holding both legs (the local agent under `till mcp`) is never the file holder, asked directly
  // (mutant: drop the governed leg of isInstanceFileHolder -> red).
  assert.equal(isInstanceFileHolder(deps.store, 'agent', { identitySource: 'local_client', fileHolder: true }), false);
  assert.equal(isInstanceFileHolder(deps.store, 'studio', { identitySource: 'local_client', fileHolder: true }), true);
});

test('M1: the two internal replay paths mark their calls (the automation invoker, the scheduler write)', () => {
  const registry = readFileSync(new URL('../../src/api/registry.ts', import.meta.url), 'utf8');
  const scheduler = readFileSync(new URL('../../src/api/scheduler.ts', import.meta.url), 'utf8');
  const invoker = registry.slice(registry.indexOf('function invokerFor('), registry.indexOf('class FiringRolledBack'));
  // G24 K6b: the call may also carry the origin its caller named; the exact spread is pinned, so nothing after the
  // marker can take it back.
  assert.match(invoker, /action\.run\(\{ \.\.\.deps, actor: asActor, clock, replay: true, \.\.\.\(origin !== undefined \? \{ origin \} : \{\}\) \}/);
  const write = scheduler.slice(scheduler.indexOf('function registryWrite('), scheduler.indexOf('function holdsPost('));
  // The backup step names the day it runs for: one named field, never an open spread that could overrule the marker.
  assert.match(write, /action\.run\(\{ \.\.\.deps, actor, replay: true, \.\.\.\(origin !== undefined \? \{ origin \} : \{\}\), \.\.\.\(backupDueOn !== undefined \? \{ backupDueOn \} : \{\}\) \}/);
  // A forged copy without the marker is caught (the guard concludes from presence, never silence).
  assert.doesNotMatch(invoker.replace(', replay: true', ''), /replay: true/);
});

test('M1: till instance on the host is the file holder by the positive rule, and records it', () => {
  const { deps } = world();
  const out = runInstanceCli(['set', 'instance.admins', 'anna@alpha.example'], withoutHostGrant(deps));
  assert.equal(out.code, 0, out.out);
  assert.equal(deps.store.db.prepare('SELECT admin_by FROM instance_setting_change').get().admin_by, 'file_holder');
});

// --- M2: a company owner cannot turn a named admin into an agent -------------------------------------------------

test('M2: an address named in instance.admins is never minted as an agent; an existing agent identity still joins', () => {
  const { deps, alpha, beta, carla } = world();
  assert.equal(runInstanceCli(['set', 'instance.admins', 'ines@install.example'], withoutHostGrant(deps)).code, 0);
  assert.equal(isNamedInstanceAdmin(deps.store, 'INES@install.example '), true);
  // Mutant: drop the guard in accessWrite (member.invite) -> the invite is ok, red.
  const trap = call(carla, 'invite_member', { workspaceId: beta, email: 'Ines@Install.example', role: 'viewer', kind: 'agent', idempotencyKey: 'trap' });
  assert.equal(trap.error, 'instance_admin_address', JSON.stringify(trap));
  assert.equal(deps.store.db.prepare("SELECT COUNT(*) AS n FROM user WHERE email = 'ines@install.example'").get().n, 0, 'no identity minted');
  // The same address as a person is fine, and an unlisted agent address is untouched.
  assert.equal(call(carla, 'invite_member', { workspaceId: beta, email: 'ines@install.example', role: 'viewer', idempotencyKey: 'ok-h' }).ok, true);
  assert.equal(call(carla, 'invite_member', { workspaceId: beta, email: 'tool@beta.example', role: 'viewer', kind: 'agent', idempotencyKey: 'ok-a' }).ok, true);
  // An agent identity a person named knowingly can still be invited into another company (its kind is fixed).
  assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['ines@install.example', 'bot@alpha.example'], idempotencyKey: 'm2-n' }).ok, true);
  assert.equal(call(carla, 'invite_member', { workspaceId: beta, email: 'bot@alpha.example', role: 'viewer', kind: 'agent', idempotencyKey: 'ok-b' }).ok, true);
  void alpha;
});

test('M2: an entry whose address became an agent after a person named it is void, marked, and names nobody', () => {
  const { deps, bot } = world();
  // Named as a person by hand while it was one (simulated: the row and its log written as the verb writes them, with
  // no agent recorded), then found to be an agent identity.
  assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['pending@alpha.example'], idempotencyKey: 'v-0' }).ok, true);
  // No verb mints it any more (M2): an older book, or an identity path outside invite_member, is simulated through
  // the access gate the writers use.
  const close = openAccessGate(deps.store, 'test_fixture');
  try {
    deps.store.db.prepare("UPDATE user SET email = 'pending@alpha.example' WHERE email = 'bot@alpha.example'").run();
  } finally {
    close();
  }
  const entries = call(deps, 'instance_settings_list', {}).settings.find((/** @type {any} */ s) => s.key === 'instance.admins').entries;
  assert.deepEqual(entries, [{ email: 'pending@alpha.example', kind: 'agent', void: 'agent_seat' }]);
  assert.equal(call(bot, 'instance_settings_list', {}).error, 'permission_denied');
  // A person who saves the same list again now names it knowingly: a change, recorded with the agent named.
  const again = call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['pending@alpha.example'], idempotencyKey: 'v-1' });
  assert.equal(again.changed, true, JSON.stringify(again));
  assert.equal(call(bot, 'instance_settings_list', {}).ok, true);
  // A pending address (nobody holds it yet) is listed with kind null and is not void.
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['pending@alpha.example', 'new@x.example'], idempotencyKey: 'v-2' });
  assert.deepEqual(call(deps, 'instance_settings_get', { key: 'instance.admins' }).setting.entries[1], { email: 'new@x.example', kind: null });
});

// --- D304 point 3: an agent never names itself or another agent, by any face -------------------------------------

test('D304.3: a named agent reads, and is refused every instance write through verbs, REST, MCP, call_tool', () => {
  const { deps, bot } = world();
  assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'bot@alpha.example'], idempotencyKey: 'd-0' }).ok, true);
  assert.equal(call(bot, 'instance_settings_list', {}).viewer.adminBy, 'instance_admins');
  const before = [count(deps, 'instance_setting_change'), count(deps, 'agent_action'), count(deps, 'instance_idempotency')];
  const add = { key: 'instance.admins', value: ['anna@alpha.example', 'bot@alpha.example', 'bot2@alpha.example'] };
  const self = { key: 'instance.admins', value: ['bot@alpha.example'] };
  /** @type {[string, () => any][]} */
  const faces = [
    ['verb set (another agent)', () => call(bot, 'instance_settings_set', { ...add, idempotencyKey: 'f-1' })],
    ['verb set (itself only)', () => call(bot, 'instance_settings_set', { ...self, idempotencyKey: 'f-2' })],
    ['verb reset', () => call(bot, 'instance_settings_reset', { key: 'instance.admins', idempotencyKey: 'f-3' })],
    ['REST', () => handleRest('instance_settings_set', { ...add, idempotencyKey: 'f-4' }, bot).body],
    ['MCP (governed transport)', () => runGoverned(bot, action('instance_settings_set'), { ...add, idempotencyKey: 'f-5' })],
    ['call_tool', () => runGoverned(bot, action('call_tool'), { name: 'instance_settings_set', args: { ...add, idempotencyKey: 'f-6' } })],
    ['local agent through MCP', () => runGoverned({ ...deps, actor: 'agent' }, action('instance_settings_set'), { ...self, idempotencyKey: 'f-7' })],
  ];
  for (const [face, run] of faces) {
    const r = run();
    assert.equal(r.error, face === 'call_tool' ? 'call_tool_not_dispatchable' : 'human_only', `${face}: ${JSON.stringify(r)}`);
    assert.equal(r.reason, face === 'call_tool' ? 'human_only' : 'person_only', face);
  }
  assert.deepEqual([count(deps, 'instance_setting_change'), count(deps, 'agent_action'), count(deps, 'instance_idempotency')], before, 'no change, no Vorschlag, no memo');
});

test('D304.3: no automation rule, Vorschlag or configuration package carries an agent into instance.admins', () => {
  const { deps, alpha, bot } = world();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['anna@alpha.example', 'bot@alpha.example'], idempotencyKey: 'a-0' });
  for (const [who, label] of [[bot, 'bot'], [deps, 'studio']]) {
    for (const tool of ['instance_settings_set', 'call_tool']) {
      const inputTemplate = { key: 'instance.admins', value: ['bot2@alpha.example'] };
      const r = call(who, 'create_automation_rule', {
        workspaceId: alpha,
        name: 'Fix',
        trigger: { event: 'invoice.issued' },
        action: { tool, inputTemplate: tool === 'call_tool' ? { name: 'instance_settings_set', args: inputTemplate } : inputTemplate },
        idempotencyKey: `rule-${label}-${tool}`,
      });
      assert.equal(r.ok, false, `${label} ${tool}: ${JSON.stringify(r)}`);
    }
  }
  const pkg = { format: 'till.config', formatVersion: 1, layers: { settings: { 'instance.admins': ['bot2@alpha.example'] }, forms: {}, fields: {}, plugins: [] } };
  const diff = call(bot, 'config_diff', { workspaceId: alpha, package: pkg });
  if (diff.ok) assert.deepEqual(diff.items, [], JSON.stringify(diff));
  assert.equal(count(deps, 'instance_setting_change'), 1);
  assert.deepEqual(JSON.parse(deps.store.db.prepare('SELECT value_json FROM instance_setting').get().value_json), ['anna@alpha.example', 'bot@alpha.example']);
});

// --- L2: the engine's own same-key check, reached directly ---------------------------------------------------------

test('L2: the engine memo refuses other arguments under the same key, without the registry claim in front', () => {
  const { deps } = world();
  /** @type {any} */
  const caller = { store: deps.store, actor: 'studio', identitySource: 'local_client', fileHolder: true, clock: deps.clock, ids: deps.ids, governed: false };
  const first = instanceSettingsSet(caller, { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'eng-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  // Mutant MU8 (the replay ignores different arguments) -> the second call answers the first result, red.
  const other = instanceSettingsSet(caller, { key: 'instance.admins', value: ['carla@beta.example'], idempotencyKey: 'eng-1' });
  assert.equal(/** @type {any} */ (other).error, 'idempotency_key_conflict');
  assert.deepEqual(instanceSettingsSet(caller, { key: 'instance.admins', value: ['anna@alpha.example'], idempotencyKey: 'eng-1' }), first);
  assert.equal(count(deps, 'instance_setting_change'), 1);
});
