// @ts-check
/**
 * Author pins for the round 2 critic of the instance table (D278.7, M01 US-M01.9 / US-M01.10):
 * `docs/planning/critics/instance-table-code-critic-2.md` on `claude/critic-instance-table-2`.
 *
 * - M-A: an address a person named AS an agent never comes back as a writer after an instance rebuild drops the
 *   agent identity: an invite mints it only as an agent, a person seat on it is void, and a later save of the list
 *   keeps it named as an agent.
 * - L-B (ruling I59): a served admin's write keeps at least one entry a person identity holds now.
 *
 * Synthetic by construction: every company, address and value below is invented here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { runInstanceCli } from '../../dist/api/instance-cli.js';
import { envCreate, envCopy } from '../../dist/core/landscape/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { createWorkspace } from '../../dist/core/setup/workspace.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { openAccessGate } from '../../dist/core/access/accessGate.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { withMaskedCopiesOn } from '../landscape/masked-copies-support.mjs';
import { asFileHolder, withoutHostGrant } from './support.mjs';

const ADMINS = 'instance.admins';
const AT = '2026-01-01T00:00:00.000Z';

/** @param {any} deps @param {string} name @param {Record<string, unknown>} input @returns {any} */
const call = (deps, name, input) => {
  const a = getAction(name);
  assert.ok(a !== undefined, name);
  return a.run(deps, input);
};

function served(/** @type {any} */ deps, /** @type {string} */ subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...withoutHostGrant(deps), actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** Invite and redeem `email` into `ws` as a served identity of `kind`; returns the invite answer and the seat. */
function seat(/** @type {any} */ deps, /** @type {string} */ ws, /** @type {string} */ email, /** @type {string} */ kind) {
  const inv = call(deps, 'invite_member', { workspaceId: ws, email, role: 'viewer', kind, idempotencyKey: `inv-${email}-${kind}` });
  if (inv.ok !== true) return { inv, seat: null };
  assert.equal(call(served(deps, email), 'accept_invite', { token: inv.token }).ok, true, email);
  return { inv, seat: served(deps, email) };
}

/** A target environment where a person named `bot@ziel.example` AS an agent, rebuilt by an instance-scope copy. */
function copiedTarget(/** @type {string} */ dir) {
  const seedSrc = (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Quelle Muster AG' });
    if (!c.ok) throw new Error('seed');
    store.close();
  };
  const seedDst = (/** @type {string} */ path) => {
    const store = new SqliteStore({ location: path });
    const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Ziel Muster AG' });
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
  const dir = mkdtempSync(join(tmpdir(), 'till-if2-'));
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

test('M-A: after an instance rebuild, an address named as an agent is minted as an agent again, never as a person', () => {
  inCopiedTarget(({ deps, ws }) => {
    assert.deepEqual(call(deps, 'instance_settings_history', { key: ADMINS }).changes[0].namedAgents, ['bot@ziel.example']);
    const asPerson = seat(deps, ws, 'bot@ziel.example', 'human');
    assert.equal(asPerson.inv.error, 'instance_admin_address', JSON.stringify(asPerson.inv));
    assert.equal(asPerson.inv.named, 'agent');
    const asAgent = seat(deps, ws, 'bot@ziel.example', 'agent');
    assert.equal(asAgent.inv.ok, true, JSON.stringify(asAgent.inv));
    const entry = call(deps, 'instance_settings_get', { key: ADMINS }).setting.entries.find((/** @type {any} */ e) => e.email === 'bot@ziel.example');
    assert.deepEqual(entry, { email: 'bot@ziel.example', kind: 'agent' });
  });
});

test('M-A: a later save of the list for another reason keeps an unheld address named as an agent', () => {
  inCopiedTarget(({ deps }) => {
    const r = call(deps, 'instance_settings_set', { key: ADMINS, value: ['ines@ziel.example', 'bot@ziel.example', 'jon@ziel.example'], idempotencyKey: 'more' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(call(deps, 'instance_settings_history', { key: ADMINS }).changes[0].namedAgents, ['bot@ziel.example']);
    // Taken off and named again while nobody holds it, it is named as a person (a person's knowing act).
    assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['ines@ziel.example'], idempotencyKey: 'off' }).ok, true);
    assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['ines@ziel.example', 'bot@ziel.example'], idempotencyKey: 'on' }).ok, true);
    assert.deepEqual(call(deps, 'instance_settings_history', { key: ADMINS }).changes[0].namedAgents, []);
  });
});

test('M-A: a person identity on an address the log names as an agent is void and never reads or writes', () => {
  inCopiedTarget(({ deps }) => {
    // No verb mints a person on it any more (the test above), so an identity path outside invite_member is
    // simulated through the access gate the writers use, then judged.
    const close = openAccessGate(deps.store, 'test_fixture');
    try {
      deps.store.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-planted', 'member:planted', 'bot@ziel.example', NULL, 'human', ?)").run(AT);
    } finally {
      close();
    }
    const entry = call(deps, 'instance_settings_get', { key: ADMINS }).setting.entries.find((/** @type {any} */ e) => e.email === 'bot@ziel.example');
    assert.deepEqual(entry, { email: 'bot@ziel.example', kind: 'human', void: 'person_seat' });
    const planted = { ...withoutHostGrant(deps), actor: 'member:planted', identitySource: 'served_subject' };
    assert.equal(call(planted, 'instance_settings_list', {}).error, 'permission_denied');
    const w = call(planted, 'instance_settings_set', { key: ADMINS, value: ['bot@ziel.example', 'bot2@ziel.example'], idempotencyKey: 'esc' });
    assert.equal(w.ok, false, JSON.stringify(w));
  });
});

test('L-B (I59): a served admin cannot hand the list only to addresses nobody holds; a handover keeps her until the successor redeems', () => {
  const deps = asFileHolder(freshDeps());
  const ws = String(mintWorkspace(deps, 'Alpha Muster GmbH', 'ws-a').workspaceId);
  const anna = /** @type {any} */ (seat(deps, ws, 'anna@alpha.example', 'human').seat);
  assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example'], idempotencyKey: 'h-0' }).ok, true);
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['niemand@nirgends.example'], idempotencyKey: 'h-1' }).error, 'last_instance_admin');
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['anna@alpha.example', 'ben@alpha.example'], idempotencyKey: 'h-2' }).ok, true);
  const ben = /** @type {any} */ (seat(deps, ws, 'ben@alpha.example', 'human').seat);
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['ben@alpha.example'], idempotencyKey: 'h-3' }).ok, true);
  assert.equal(call(ben, 'instance_settings_list', {}).ok, true);
  // The file holder is not bound by it (today's behaviour on the host).
  assert.equal(runInstanceCli(['set', ADMINS, 'niemand@nirgends.example'], withoutHostGrant(deps)).code, 0);
});

test('M01 r6 L1: a full admin re-saving the list unchanged keeps a named agent address an agent; a person on it stays void', () => {
  inCopiedTarget(({ deps }) => {
    const close = openAccessGate(deps.store, 'test_fixture');
    try {
      deps.store.db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-planted', 'member:planted', 'bot@ziel.example', NULL, 'human', ?)").run(AT);
    } finally {
      close();
    }
    const again = call(deps, 'instance_settings_set', { key: ADMINS, value: ['ines@ziel.example', 'bot@ziel.example'], idempotencyKey: 'resave' });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.changed, false, 'the same list with the same agent named records nothing');
    const entry = call(deps, 'instance_settings_get', { key: ADMINS }).setting.entries.find((/** @type {any} */ e) => e.email === 'bot@ziel.example');
    assert.deepEqual(entry, { email: 'bot@ziel.example', kind: 'human', void: 'person_seat' });
    const planted = { ...withoutHostGrant(deps), actor: 'member:planted', identitySource: 'served_subject' };
    assert.equal(call(planted, 'instance_settings_set', { key: ADMINS, value: ['bot@ziel.example'], idempotencyKey: 'esc-r' }).ok, false);
  });
});

test('M01 r6 L2 (I59): an invited but unredeemed successor does not count as a bound person', () => {
  const deps = asFileHolder(freshDeps());
  const ws = String(mintWorkspace(deps, 'Gamma Muster GmbH', 'ws-g').workspaceId);
  const anna = /** @type {any} */ (seat(deps, ws, 'anna@gamma.example', 'human').seat);
  assert.equal(call(deps, 'instance_settings_set', { key: ADMINS, value: ['anna@gamma.example'], idempotencyKey: 'u-0' }).ok, true);
  const inv = call(deps, 'invite_member', { workspaceId: ws, email: 'ben@gamma.example', role: 'viewer', kind: 'human', idempotencyKey: 'inv-ben-u' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['ben@gamma.example'], idempotencyKey: 'u-1' }).error, 'last_instance_admin');
  assert.equal(call(served(deps, 'ben@gamma.example'), 'accept_invite', { token: inv.token }).ok, true);
  assert.equal(call(anna, 'instance_settings_set', { key: ADMINS, value: ['ben@gamma.example'], idempotencyKey: 'u-2' }).ok, true);
});
