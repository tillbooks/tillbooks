// @ts-check
/**
 * NON-AUTHOR CRITIC PROBES, ROUND 2 (carried into round 3 with L-B and M-A inverted: both fixed at `6d7ea0597`), for the instance table (D278.7, M01 US-M01.9 / US-M01.10, branch
 * `claude/build-instance-table`). Report: `docs/planning/critics/instance-table-code-critic-2.md`.
 *
 * Synthetic by construction: every company, address and value below is invented here.
 *
 * A plain test asserts a guarantee the slice keeps on the reviewed head. A `todo` test asserts what a finding asks
 * for: node:test reports a failing todo without failing the run, and the todo passes once the finding is fixed (then
 * drop the `todo` option). Each names its finding id from the report.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { runInstanceCli } from '../../dist/api/instance-cli.js';
import { envCreate, envCopy } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';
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
const ADMINS = 'instance.admins';

function served(/** @type {any} */ deps, /** @type {string} */ subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...withoutHostGrant(deps), actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** Invite and redeem `email` into `ws` as a served identity of `kind`. */
function seat(/** @type {any} */ deps, /** @type {string} */ ws, /** @type {string} */ email, /** @type {string} */ role, /** @type {string} */ kind) {
  const inv = call(deps, 'invite_member', { workspaceId: ws, email, role, kind, idempotencyKey: `inv-${email}-${ws}` });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  assert.equal(call(served(deps, email), 'accept_invite', { token: inv.token }).ok, true, email);
  return served(deps, email);
}

/** Alpha (the Studio's), with anna (person) and bot (agent identity) bound and served; Beta owned by carla. */
function world() {
  const deps = asFileHolder(freshDeps());
  const alpha = String(mintWorkspace(deps, 'Alpha Kritik GmbH', 'ws-a').workspaceId);
  const beta = String(mintWorkspace(deps, 'Beta Kritik AG', 'ws-b').workspaceId);
  const anna = seat(deps, alpha, 'anna@alpha.example', 'owner', 'human');
  const bot = seat(deps, alpha, 'bot@alpha.example', 'bookkeeper', 'agent');
  const carla = seat(deps, beta, 'carla@beta.example', 'owner', 'human');
  return { deps, alpha, beta, anna, bot, carla };
}

// --- D304 points 2 and 3 ---------------------------------------------------------------------------------------

test('D304.3: the history shows the PERSON as actor and the agent named; the agent reads and never writes', () => {
  const { deps, anna, bot } = world();
  assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'h-0' }).ok, true);
  // A served person (anna) names the agent: the change records anna as actor, her right, and the agent.
  const named = call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'BOT@alpha.example '], reason: 'Lesezugriff', idempotencyKey: 'h-1' });
  assert.equal(named.ok, true, JSON.stringify(named));
  const top = call(bot, 'instance_settings_history', { key: ADMINS }).changes[0];
  assert.equal(top.actor, anna.actor);
  assert.equal(top.adminBy, 'instance_admins');
  assert.deepEqual(top.namedAgents, ['bot@alpha.example']);
  assert.equal(top.reason, 'Lesezugriff');
  // The agent reads (list, get, history) through the verb, REST and the governed MCP seam ...
  assert.equal(call(bot, 'instance_settings_list', {}).viewer.adminBy, 'instance_admins');
  assert.equal(handleRest('instance_settings_get', { key: ADMINS }, bot).body.ok, true);
  assert.equal(runGoverned(bot, action('instance_settings_history'), {}).ok, true);
  // ... and never writes, not even to drop itself or to reset.
  const before = count(deps, 'instance_setting_change');
  for (const [verb, input] of /** @type {[string, any][]} */ ([
    ['instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'w-1' }],
    ['instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'bot@alpha.example', 'bot2@alpha.example'], idempotencyKey: 'w-2' }],
    ['instance_settings_reset', { key: ADMINS, idempotencyKey: 'w-3' }],
  ])) {
    const r = call(bot, verb, input);
    assert.equal(r.error, 'human_only', `${verb}: ${JSON.stringify(r)}`);
  }
  assert.equal(count(deps, 'instance_setting_change'), before);
});

test('D304.2: a served admin cannot leave the list empty or agents-only, by set or reset; the file holder can', () => {
  const { deps, anna } = world();
  call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'bot@alpha.example'], idempotencyKey: 'l-0' });
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: [], idempotencyKey: 'l-1' }).error, 'last_instance_admin');
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['bot@alpha.example'], idempotencyKey: 'l-2' }).error, 'last_instance_admin');
  assert.equal(call(anna, 'instance_settings_reset', { key: ADMINS, idempotencyKey: 'l-3' }).error, 'last_instance_admin');
  // A refusal spends no key: the same key succeeds with a legal value.
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'l-2' }).ok, true);
  assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['bot@alpha.example'], idempotencyKey: 'l-4' }).ok, true, 'the file holder may');
  assert.equal(call(deps, 'instance_settings_reset', { key: ADMINS, idempotencyKey: 'l-5' }).ok, true, 'the file holder may');
});

test('D304.2 (finding L-B, fixed at 6d7ea0597, ruling I59): a served admin cannot hand the list to an address nobody holds', () => {
  const { deps, anna } = world();
  call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'g-0' });
  const r = call(anna, 'instance_settings_set', { key: ADMINS, value: ['niemand@nirgends.example'], idempotencyKey: 'g-1' });
  assert.equal(r.error, 'last_instance_admin', JSON.stringify(r));
  assert.equal(call(anna, 'instance_settings_list', {}).ok, true);
  // The file holder is not bound by it.
  assert.equal(runInstanceCli(['set', ADMINS, 'niemand@nirgends.example'], withoutHostGrant(deps)).code, 0);
});

// --- M1: who is the file holder -----------------------------------------------------------------------------------

test('M1: the LAN Studio seat (local_client, no grant) is no file holder on any face; till instance on the host is', () => {
  const { deps, alpha } = world();
  const lan = { ...withoutHostGrant(deps), actor: 'studio', identitySource: 'local_client' };
  assert.equal(call(lan, 'instance_settings_list', {}).error, 'permission_denied');
  assert.equal(handleRest('instance_settings_set', { key: ADMINS, value: ['lan@x.example'], idempotencyKey: 'lan-1' }, lan).body.error, 'permission_denied');
  assert.equal(runGoverned(lan, action('instance_settings_reset'), { key: ADMINS, idempotencyKey: 'lan-2' }).error, 'permission_denied');
  // The explain door agrees with the run.
  const ex = call(lan, 'explain_permission', { workspaceId: alpha, verb: 'instance_settings_set', input: { key: ADMINS, value: ['lan@x.example'] } });
  assert.deepEqual([ex.verdict, ex.reason, ex.refusal?.role], ['refuse', 'permission_denied', null], JSON.stringify(ex));
  assert.equal(count(deps, 'instance_setting'), 0);
  const out = runInstanceCli(['list'], withoutHostGrant(deps));
  assert.equal(out.code, 0, out.out);
  assert.equal(JSON.parse(out.out).viewer.adminBy, 'file_holder');
});

test('M1: a served member replayed inside the host (grant and local_client carried) is judged by the list', () => {
  const { deps, carla } = world();
  const replay = { ...deps, actor: carla.actor, replay: true };
  const unmarked = { ...deps, actor: carla.actor };
  for (const d of [replay, unmarked]) {
    assert.equal(call(d, 'instance_settings_set', { key: ADMINS, value: ['carla@beta.example'], idempotencyKey: `r-${d.replay === true}` }).error, 'permission_denied');
  }
  assert.equal(count(deps, 'instance_setting'), 0);
});

// --- self-permissioning, other routes ------------------------------------------------------------------------------

test('routes: the local agent seat and a personal API token never read or write (plugin calls: instance-settings.test.mjs)', () => {
  const { deps } = world();
  call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'rt-0' });
  for (const actor of ['agent', 'token:tok_kritik']) {
    const d = { ...deps, actor };
    assert.equal(call(d, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'x@y.example'], idempotencyKey: `rt-${actor}` }).error, 'human_only', actor);
    assert.equal(call(d, 'instance_settings_list', {}).ok, false, actor);
  }
  // A Vorschlag cannot carry it: the agent with a workspace id is refused and drafts nothing.
  const alpha = String(deps.store.db.prepare("SELECT id FROM workspace WHERE name = 'Alpha Kritik GmbH'").get().id);
  const drafts = count(deps, 'agent_action');
  const g = runGoverned({ ...deps, actor: 'agent' }, action('instance_settings_set'), { workspaceId: alpha, key: ADMINS, value: ['x@y.example'], idempotencyKey: 'rt-v' });
  assert.equal(g.ok, false, JSON.stringify(g));
  assert.equal(count(deps, 'agent_action'), drafts);
});

test('memo: the same key from two seats never shares an answer; each memo row names its own seat', () => {
  const { deps, anna } = world();
  call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'same' });
  const second = call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'same' });
  assert.equal(second.ok, true);
  assert.equal(second.changed, false, 'a fresh call on the value in force, not the file holder\'s replayed answer');
  const seats = deps.store.db.prepare("SELECT seat FROM instance_idempotency WHERE key = 'same' ORDER BY seat").all().map((/** @type {any} */ r) => r.seat);
  assert.deepEqual(seats, [anna.actor, 'studio'].sort());
});

// --- L1 x M2: a named agent after an instance env_copy (finding M-A) -----------------------------------------------

const AT = '2026-01-01T00:00:00.000Z';

function copiedTarget(/** @type {string} */ dir) {
  const seedSrc = (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Quelle Kritik AG' });
    if (!c.ok) throw new Error('seed');
    store.close();
  };
  const seedDst = (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Ziel Kritik AG' });
    if (!c.ok) throw new Error('seed');
    const deps = asFileHolder({ store, clock: { now: () => AT }, ids: systemIdGen });
    const ws = String(/** @type {any} */ (store.db.prepare('SELECT id FROM workspace LIMIT 1').get()).id);
    // A person names the agent identity knowingly: it exists as an agent first, then the list names it.
    const inv = call(deps, 'invite_member', { workspaceId: ws, email: 'bot@ziel.example', role: 'viewer', kind: 'agent', idempotencyKey: 'i-bot' });
    if (!inv.ok) throw new Error(JSON.stringify(inv));
    const r = call(deps, 'instance_settings_set', { key: ADMINS, value: ['ines@ziel.example', 'bot@ziel.example'], idempotencyKey: 'seed' });
    if (!r.ok) throw new Error(JSON.stringify(r));
    store.close();
  };
  const ldeps = withMaskedCopiesOn({
    supportDir: dir,
    environmentsRoot: join(dir, 'environments'),
    mainDbPath: join(dir, 'main', 'till.db'),
    actor: 'owner',
    now: () => AT,
    seeders: { src: seedSrc, dst: seedDst },
    ids: systemIdGen,
    clock: { now: () => AT },
  });
  assert.equal(envCreate(ldeps, { name: 'src', policy: 'synthetic', seed: 'src', tierRank: 250, confirmed: true }).ok, true);
  assert.equal(envCreate(ldeps, { name: 'dst', policy: 'synthetic', seed: 'dst', tierRank: 40, confirmed: true }).ok, true);
  const r = envCopy(ldeps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  const store = new SqliteStore({ location: join(dir, 'environments', 'dst', 'till.db') });
  const deps = asFileHolder({ store, clock: { now: () => AT }, ids: systemIdGen });
  const ws = String(/** @type {any} */ (store.db.prepare('SELECT id FROM workspace LIMIT 1').get()).id);
  return { deps, ws, store };
}

test('M-A (fixed at 6d7ea0597, ruling I67): after an instance env_copy the address of the named agent is never minted as a person', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ic2-'));
  try {
    const { deps, ws, store } = copiedTarget(dir);
    try {
      // L1 kept the list and its record that a person named bot AS AN AGENT, but the rebuild dropped every user.
      assert.equal(count(deps, 'user'), 0);
      assert.deepEqual(call(deps, 'instance_settings_history', { key: ADMINS }).changes[0].namedAgents, ['bot@ziel.example']);
      // The address is minted only as an agent again, never as a person (the default kind).
      const asPerson = call(deps, 'invite_member', { workspaceId: ws, email: 'bot@ziel.example', role: 'viewer', idempotencyKey: 'again-p' });
      assert.equal(asPerson.error, 'instance_admin_address', JSON.stringify(asPerson));
      assert.equal(call(deps, 'invite_member', { workspaceId: ws, email: 'bot@ziel.example', role: 'viewer', kind: 'agent', idempotencyKey: 'again' }).ok, true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M-A (was todo, passes at 6d7ea0597): an address a person named as an AGENT never writes, whatever kind it is re-seated as', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ic2-'));
  try {
    const { deps, ws, store } = copiedTarget(dir);
    try {
      const again = call(deps, 'invite_member', { workspaceId: ws, email: 'bot@ziel.example', role: 'viewer', kind: 'human', idempotencyKey: 'again-h' });
      // Round 3: the guard now refuses the person mint, so the body below is reached only if it regresses.
      assert.equal(again.ok, false, JSON.stringify(again));
      if (again.ok) {
        const bot = served(deps, 'bot@ziel.example');
        call(bot, 'accept_invite', { token: again.token });
        const w = call(served(deps, 'bot@ziel.example'), 'instance_settings_set', { key: ADMINS, value: ['bot@ziel.example', 'bot2@ziel.example'], idempotencyKey: 'esc-2' });
        assert.equal(w.ok, false, `the named agent's address writes: ${JSON.stringify(w)}`);
        const entry = call(deps, 'instance_settings_get', { key: ADMINS }).setting.entries.find((/** @type {any} */ e) => e.email === 'bot@ziel.example');
        assert.ok(entry.void !== undefined, `a person seat on a named agent's address is marked void: ${JSON.stringify(entry)}`);
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
