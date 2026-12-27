// @ts-check
/**
 * NON-AUTHOR CRITIC PROBES, ROUND 3, for the instance table (D278.7, M01 US-M01.9 / US-M01.10, branch
 * `claude/build-instance-table`, reviewed heads `6d7ea0597` and `6199fb499`). Report: `docs/planning/critics/instance-table-code-critic-3.md`.
 *
 * Synthetic by construction: every company, address and value below is invented here.
 *
 * A plain test asserts a guarantee the slice keeps on the reviewed head, or documents a finding on it (named so). A
 * `todo` test asserts what a finding asks for: node:test reports a failing todo without failing the run, and the todo
 * passes once the finding is fixed (then drop the `todo` option and the matching "documents" test).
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
import { envCreate, envCopy } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { openAccessGate } from '../../dist/core/access/accessGate.js';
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
const AT = '2026-01-01T00:00:00.000Z';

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

/** Alpha with anna (person, owner) and bot (agent identity) served; Beta owned by carla; anna is the instance admin. */
function world() {
  const deps = asFileHolder(freshDeps());
  const alpha = String(mintWorkspace(deps, 'Alpha Probe GmbH', 'ws-a').workspaceId);
  const beta = String(mintWorkspace(deps, 'Beta Probe AG', 'ws-b').workspaceId);
  const anna = seat(deps, alpha, 'anna@alpha.example', 'owner', 'human');
  const bot = seat(deps, alpha, 'bot@alpha.example', 'bookkeeper', 'agent');
  const carla = seat(deps, beta, 'carla@beta.example', 'owner', 'human');
  assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'w-0' }).ok, true);
  return { deps, alpha, beta, anna, bot, carla };
}

// --- re-check: round 2 L-B and M-A, inverted now that they are fixed ----------------------------------------------

test('r2 L-B re-check: a served admin cannot hand the list only to an address nobody holds', () => {
  const { anna } = world();
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['niemand@nirgends.example'], idempotencyKey: 'g-1' }).error, 'last_instance_admin');
  assert.equal(call(anna, 'instance_settings_list', {}).ok, true);
});

test('I59 x Unicode: a look-alike address (Cyrillic a) or a case variant never counts as the bound person', () => {
  const { anna } = world();
  // A Cyrillic "а" in place of the Latin "a": nobody holds it, so the floor refuses.
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['\u0430nna@alpha.example'], idempotencyKey: 'u-1' }).error, 'last_instance_admin');
  // A case and whitespace variant of her own address is her own address.
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: [' ANNA@Alpha.Example '], idempotencyKey: 'u-2' }).ok, true);
  assert.equal(call(anna, 'instance_settings_list', {}).ok, true);
});

test('I59: the floor is not dodged by a named agent or a void agent seat', () => {
  const { deps, anna } = world();
  // bot is an agent identity: named by anna it reads, but it is no bound person.
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['bot@alpha.example'], idempotencyKey: 'a-1' }).error, 'last_instance_admin');
  // A void agent seat (an address a person named, now held by an agent identity) is planted, and anna tries to leave
  // it as the only entry.
  const close = openAccessGate(deps.store, 'test_fixture');
  try {
    deps.store.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-bot2', 'member:u-bot2', 'bot2@alpha.example', NULL, 'agent', ?)").run(AT);
  } finally {
    close();
  }
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['bot2@alpha.example'], idempotencyKey: 'a-2' }).error, 'last_instance_admin');
  assert.equal(count(deps, 'instance_setting_change'), 1);
});

// --- N1: the I59 floor counts an invitee who has not redeemed ----------------------------------------------------

/** anna invites zoe into Alpha (she owns it) and hands the instance over before zoe redeems. */
function pendingHandover() {
  const w = world();
  const inv = call(w.anna, 'invite_member', { workspaceId: w.alpha, email: 'zoe@alpha.example', role: 'viewer', idempotencyKey: 'inv-zoe' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const r = call(w.anna, 'instance_settings_set', { key: ADMINS, value: ['zoe@alpha.example'], idempotencyKey: 'n1' });
  return { ...w, inv, r };
}

test('N1 (fixed at 6199fb499): a handover keeps the leaving admin until the successor has REDEEMED (I59)', () => {
  const { deps, anna, r, inv } = pendingHandover();
  assert.equal(r.error, 'last_instance_admin', JSON.stringify(r));
  assert.equal(call(anna, 'instance_settings_list', {}).ok, true);
  // Once zoe redeems, the same handover passes and zoe holds the instance.
  const zoe = served(deps, 'zoe@alpha.example');
  const acc = call(zoe, 'accept_invite', { token: inv.token });
  assert.equal(acc.ok, true, JSON.stringify(acc));
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['zoe@alpha.example'], idempotencyKey: 'n1-2' }).ok, true);
  assert.equal(call(served(deps, 'zoe@alpha.example'), 'instance_settings_list', {}).ok, true);
});

test('N1b (fixed in R1): an identity a local actor redeemed (no served subject) is no bound person either', () => {
  const { deps, anna, alpha } = world();
  const inv = call(anna, 'invite_member', { workspaceId: alpha, email: 'lokal@alpha.example', role: 'viewer', idempotencyKey: 'inv-lokal' });
  assert.equal(inv.ok, true);
  // Redeemed by a local session actor (no subject): the identity binds to a local actor, never to a served one.
  assert.equal(call({ ...deps, actor: 'lokal-sitzung' }, 'accept_invite', { token: inv.token }).ok, true);
  const r = call(anna, 'instance_settings_set', { key: ADMINS, value: ['lokal@alpha.example'], idempotencyKey: 'n1-b' });
  assert.equal(r.error, 'last_instance_admin', JSON.stringify(r));
});

// --- N2: the list answers who is an instance admin to every company owner ----------------------------------------

test('N2 (fixed in R1, lane I71): a company owner who is no instance admin learns that an address cannot be this kind, not how it is listed', () => {
  const { deps, alpha, beta, carla, anna } = world();
  // Two listed addresses nobody holds yet: one as a person, one named as an agent (the log records it).
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'chefin@hoster.example'], idempotencyKey: 'o-1' }).ok, true);
  assert.equal(call(carla, 'instance_settings_list', {}).error, 'permission_denied', 'carla may not read the list');
  const listed = call(carla, 'invite_member', { workspaceId: beta, email: 'chefin@hoster.example', role: 'viewer', kind: 'agent', idempotencyKey: 'o-2' });
  assert.equal(listed.error, 'instance_admin_address');
  assert.equal('named' in listed, false, 'how the instance lists the address is not said');
  assert.equal(call(anna, 'invite_member', { workspaceId: alpha, email: 'chefin@hoster.example', role: 'viewer', kind: 'agent', idempotencyKey: 'o-4' }).named, 'person', 'an instance admin is told');
  const unlisted = call(carla, 'invite_member', { workspaceId: beta, email: 'fremd@hoster.example', role: 'viewer', kind: 'agent', idempotencyKey: 'o-3' });
  assert.equal(unlisted.ok, true, 'an unlisted address is minted: the two answers differ');
  assert.equal(count(deps, 'instance_setting_change') >= 2, true);
});

// --- N3: a person seat on a named agent's address turns into a writer on the next save ---------------------------

function copiedTarget(/** @type {string} */ dir) {
  const seedSrc = (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Quelle Probe AG' });
    if (!c.ok) throw new Error('seed');
    store.close();
  };
  const seedDst = (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Ziel Probe AG' });
    if (!c.ok) throw new Error('seed');
    const deps = asFileHolder({ store, clock: { now: () => AT }, ids: systemIdGen });
    const ws = String(/** @type {any} */ (store.db.prepare('SELECT id FROM workspace LIMIT 1').get()).id);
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

/** @param {(t: { deps: any, ws: string }) => void} body */
function inCopiedTarget(body) {
  const dir = mkdtempSync(join(tmpdir(), 'till-ic3-'));
  try {
    const { deps, ws, store } = copiedTarget(dir);
    try {
      body({ deps, ws });
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function plantPersonSeat(/** @type {any} */ deps) {
  const close = openAccessGate(deps.store, 'test_fixture');
  try {
    deps.store.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-planted', 'member:u-planted', 'bot@ziel.example', NULL, 'human', ?)").run(AT);
  } finally {
    close();
  }
  return { ...withoutHostGrant(deps), actor: 'member:u-planted', identitySource: 'served_subject' };
}

test('r2 M-A re-check: after the rebuild the address is minted only as an agent, and a planted person seat is void', () => {
  inCopiedTarget(({ deps, ws }) => {
    const again = call(deps, 'invite_member', { workspaceId: ws, email: 'bot@ziel.example', role: 'viewer', kind: 'human', idempotencyKey: 'again-h' });
    assert.equal(again.error, 'instance_admin_address');
    const planted = plantPersonSeat(deps);
    assert.equal(call(planted, 'instance_settings_list', {}).error, 'permission_denied');
    assert.equal(handleRest('instance_settings_set', { key: ADMINS, value: ['bot@ziel.example', 'x@ziel.example'], idempotencyKey: 'p-1' }, planted).body.ok, false);
    assert.equal(runGoverned(planted, action('instance_settings_reset'), { key: ADMINS, idempotencyKey: 'p-2' }).ok, false);
  });
});

test('N3 (fixed at 6199fb499): a save that keeps a named agent address on the list keeps it named as an agent, held or not', () => {
  inCopiedTarget(({ deps }) => {
    const planted = plantPersonSeat(deps);
    assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['ines@ziel.example', 'bot@ziel.example', 'jon@ziel.example'], idempotencyKey: 'more' }).ok, true);
    assert.deepEqual(call(deps, 'instance_settings_history', { key: ADMINS }).changes[0].namedAgents, ['bot@ziel.example']);
    const entry = call(deps, 'instance_settings_get', { key: ADMINS }).setting.entries.find((/** @type {any} */ e) => e.email === 'bot@ziel.example');
    assert.equal(entry.void, 'person_seat');
    assert.equal(call(planted, 'instance_settings_set', { key: ADMINS, value: ['bot@ziel.example', 'jon@ziel.example'], idempotencyKey: 'esc' }).ok, false);
    // The planted person seat is no bound person: a served admin leaving it as the only person entry is refused.
  });
});

// --- self-permissioning: the named agent and other seats, every face ----------------------------------------------

test('routes: the named agent reads but never writes through call_tool, explain_permission, REST, runGoverned or a Vorschlag', () => {
  const { deps, alpha, anna, bot } = world();
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'bot@alpha.example'], idempotencyKey: 'r-0' }).ok, true);
  const before = count(deps, 'instance_setting_change');
  const drafts = count(deps, 'agent_action');
  const input = { key: ADMINS, value: ['anna@alpha.example', 'bot@alpha.example', 'evil@alpha.example'], idempotencyKey: 'r-1' };
  assert.equal(call(bot, 'instance_settings_set', input).error, 'human_only');
  assert.equal(handleRest('instance_settings_set', input, bot).body.ok, false);
  assert.equal(runGoverned(bot, action('instance_settings_set'), { ...input, workspaceId: alpha }).ok, false);
  const ct = call(bot, 'call_tool', { name: 'instance_settings_set', args: input });
  assert.deepEqual([ct.error, ct.reason], ['call_tool_not_dispatchable', 'human_only'], JSON.stringify(ct));
  const ex = call(bot, 'explain_permission', { workspaceId: alpha, verb: 'instance_settings_set', input });
  assert.deepEqual([ex.verdict, ex.reason], ['refuse', 'human_only'], JSON.stringify(ex));
  // A replay marker or a host grant on the agent's deps changes nothing: governed is judged first.
  assert.equal(call({ ...deps, actor: bot.actor }, 'instance_settings_set', input).error, 'human_only');
  assert.equal(count(deps, 'instance_setting_change'), before);
  assert.equal(count(deps, 'agent_action'), drafts);
});

test('routes: a served stranger, a pending invitee and a company owner who is not listed hold nothing', () => {
  const { deps, alpha, anna, carla } = world();
  const inv = call(anna, 'invite_member', { workspaceId: alpha, email: 'pia@alpha.example', role: 'owner', idempotencyKey: 'inv-pia' });
  assert.equal(inv.ok, true);
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'pia@alpha.example'], idempotencyKey: 's-0' }).ok, true);
  for (const who of [served(deps, 'fremd@nirgends.example'), served(deps, 'pia@alpha.example'), carla]) {
    assert.equal(call(who, 'instance_settings_list', {}).error, 'permission_denied', who.actor);
    assert.equal(call(who, 'instance_settings_set', { key: ADMINS, value: ['carla@beta.example'], idempotencyKey: `s-${who.actor}` }).error, 'permission_denied', who.actor);
  }
  // A served caller carrying the host grant on a forged identity source is still judged by the list.
  const forged = { ...deps, actor: carla.actor, identitySource: 'local_client' };
  assert.equal(call(forged, 'instance_settings_set', { key: ADMINS, value: ['carla@beta.example'], idempotencyKey: 's-f' }).error, 'permission_denied');
});

test('I59 x I67: a void person seat on a named agent address is no bound person for the floor', () => {
  inCopiedTarget(({ deps, ws }) => {
    plantPersonSeat(deps);
    // ines, a served person, redeems; she is listed since before the rebuild.
    const inv = call(deps, 'invite_member', { workspaceId: ws, email: 'ines@ziel.example', role: 'owner', idempotencyKey: 'inv-ines' });
    assert.equal(inv.ok, true, JSON.stringify(inv));
    assert.equal(call(served(deps, 'ines@ziel.example'), 'accept_invite', { token: inv.token }).ok, true);
    const ines = served(deps, 'ines@ziel.example');
    assert.equal(call(ines, 'instance_settings_list', {}).ok, true);
    const r = call(ines, 'instance_settings_set', { key: ADMINS, value: ['bot@ziel.example'], idempotencyKey: 'f-1' });
    assert.equal(r.error, 'last_instance_admin', JSON.stringify(r));
  });
});
