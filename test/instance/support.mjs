// @ts-check
/**
 * M01 (critic M1 on the instance table): the deps a FILE HOLDER's face builds. The house names the file holder
 * positively (clause 5, `isFileHolder`): an explicit `local_client` identity (the Studio's own door sets it,
 * `local-http.ts`) and the host's local-file grant (`till up` on a loopback, local bind: `localFileGrantFor`). A deps
 * without either is NOT the file holder, so a suite that wants one says so here.
 */
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { INSTANCE_TABLES } from '../../dist/core/instance/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** `deps` as the loopback Studio face of a local `till up` hands them to a verb. @param {any} deps @returns {any} */
export function asFileHolder(deps, actor = 'studio') {
  return { ...deps, actor, identitySource: 'local_client', localFiles: { home: tmpdir() } };
}

/** `deps` with the host's face fields removed, as a served request carries them. @param {any} deps @returns {any} */
export function withoutHostGrant(deps) {
  const { localFiles: _grant, identitySource: _source, ...rest } = deps;
  return rest;
}

// --- M01 R1: a served world for the instance roles (synthetic: every company, address and person is invented) -------

/** @param {any} deps @param {string} name @param {Record<string, unknown>} [input] @returns {any} */
export function call(deps, name, input = {}) {
  const action = getAction(name);
  assert.ok(action !== undefined, `${name} is registered`);
  return /** @type {any} */ (action).run(deps, input);
}

/** `call`, and the answer must be ok. @param {any} deps @param {string} name @param {Record<string, unknown>} [input] @returns {any} */
export function must(deps, name, input = {}) {
  const r = call(deps, name, input);
  assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
  return r;
}

let keys = 0;
/** A key nobody used yet. */
export const k = () => `k-${(keys += 1)}`;

/** The deps of a served request of `subject`. @param {any} deps @param {string} subject @returns {any} */
export function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...withoutHostGrant(deps), actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** Invite `email` into `ws` and redeem it at the door. @param {any} owner @param {any} deps @param {string} ws @param {string} email @returns {any} */
export function seat(owner, deps, ws, email, kind = 'human', role = 'viewer', displayName = /** @type {string | undefined} */ (undefined)) {
  const inv = must(owner, 'invite_member', { workspaceId: ws, email, role, kind, ...(displayName === undefined ? {} : { displayName }), idempotencyKey: k() });
  must(served(deps, email), 'accept_invite', { token: inv.token });
  return served(deps, email);
}

/**
 * Muster AG on a server: anna and beat are full instance admins, ivo and support hold no instance role yet, bot is an
 * agent identity. `host` is the file holder.
 */
export function rolesWorld() {
  const host = asFileHolder(freshDeps());
  const ws = String(mintWorkspace(host, 'Muster Probe AG', 'ws-roles').workspaceId);
  const who = (/** @type {string} */ name, kind = 'human', role = 'viewer') => seat(host, host, ws, `${name}@muster.example`, kind, role, name[0]?.toUpperCase() + name.slice(1));
  const anna = who('anna', 'human', 'owner');
  const beat = who('beat');
  const ivo = who('ivo');
  const support = who('support');
  const bot = who('bot', 'agent', 'bookkeeper');
  must(host, 'instance_settings_set', { key: 'instance.admins', value: ['anna@muster.example', 'beat@muster.example'], idempotencyKey: k() });
  return { host, ws, anna, beat, ivo, support, bot };
}

/** Define a role. @param {any} deps @param {string} name @param {string[]} rights @returns {string} */
export function role(deps, name, rights, more = {}) {
  return must(deps, 'instance_role_define', { name, rights, ...more, idempotencyKey: k() }).roleId;
}

/** Assign by e-mail. @param {any} deps @param {string} roleId @param {string} value @returns {any} */
export function assign(deps, roleId, value, more = {}) {
  return call(deps, 'instance_role_assign', { roleId, match: { by: 'email', value }, ...more, idempotencyKey: k() });
}

/** @param {any} deps @param {string} assignmentId @returns {any} */
export function unassign(deps, assignmentId, more = {}) {
  return call(deps, 'instance_role_unassign', { assignmentId, ...more, idempotencyKey: k() });
}

/** Every row of the six instance tables: what «nothing written» is compared by. @param {any} deps */
export function instanceState(deps) {
  return JSON.stringify(INSTANCE_TABLES.map((t) => deps.store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
}

/** `deps` must be refused with `expected`, and the instance tables stay byte for byte. @param {any} deps @param {string} name @param {Record<string, unknown>} input @param {Record<string, unknown>} expected */
export function refused(deps, name, input, expected) {
  const before = instanceState(deps);
  const r = call(deps, name, { ...input, ...('idempotencyKey' in input ? {} : { idempotencyKey: k() }) });
  assert.equal(r.ok, false, `${name} passed: ${JSON.stringify(r)}`);
  for (const [field, value] of Object.entries(expected)) assert.deepEqual(r[field], value, `${name}: ${JSON.stringify(r)}`);
  assert.equal(instanceState(deps), before, `${name}: a refusal wrote something`);
  return r;
}

/** Put a role or an entry straight into the tables: what no verb writes. */
export function plantRole(/** @type {any} */ deps, /** @type {string} */ id, /** @type {string[]} */ rights) {
  deps.store.db
    .prepare("INSERT INTO instance_role (id, name, rights_json, views_json, created_at, created_by, updated_at, updated_by) VALUES (?, ?, ?, NULL, '2026-01-01', 'x', '2026-01-01', 'x')")
    .run(id, id, JSON.stringify(rights));
}

export function plantEntry(/** @type {any} */ deps, /** @type {{ id: string, roleId: string, by: string, value: string, kind?: string, until?: string | null, assignedBy?: string }} */ e) {
  deps.store.db
    .prepare("INSERT INTO instance_role_assignment (id, role_id, match_by, match_value, kind, until, assigned_at, assigned_by) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01', ?)")
    .run(e.id, e.roleId, e.by, e.value, e.kind ?? 'human', e.until ?? null, e.assignedBy ?? 'file_holder');
}

/** The `user.id` of a served face. @param {any} deps */
export const userId = (deps) => String(deps.actor).slice('member:'.length);

/** A last day `days` from today in Zurich (negative: past). */
export function day(days = 0) {
  const at = new Date(Date.now() + days * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

export const FULL = { error: 'permission_denied', scope: 'instance', needs: 'full_admin' };
export const NONE = { error: 'permission_denied', scope: 'instance', role: null };
