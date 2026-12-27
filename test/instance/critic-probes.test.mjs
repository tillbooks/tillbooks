// @ts-check
/**
 * NON-AUTHOR CRITIC PROBES for the instance table (D278.7, M01 US-M01.9 / US-M01.10, branch
 * `claude/build-instance-table`). Report: `docs/planning/critics/instance-table-code-critic.md`.
 *
 * Synthetic by construction: every company, address and value below is invented here.
 *
 * Two kinds of test:
 *  - a plain test asserts a guarantee the slice keeps (it passed on the reviewed head);
 *  - a `todo` test asserts the behaviour a finding asks for. node:test reports a failing todo without failing the
 *    run, so the suite stays green while the finding is open, and the todo passes once it is fixed (then drop the
 *    `todo` option). Each names its finding id from the report.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { runInstanceCli, HOST_ACTOR } from '../../dist/api/instance-cli.js';
import { instanceAdminRight } from '../../dist/core/instance/index.js';
import { NOT_AUTOMATABLE } from '../../dist/core/automation/denylist.js';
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
/** Through the transport seam an MCP or REST call takes (the dial, the trace, the draft). @returns {any} */
const governed = (/** @type {any} */ deps, /** @type {string} */ name, /** @type {Record<string, unknown>} */ input) => runGoverned(deps, action(name), input);
const count = (/** @type {any} */ deps, /** @type {string} */ table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function served(/** @type {any} */ deps, /** @type {string} */ subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...withoutHostGrant(deps), actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** Two companies on one store; carla owns Beta as a bound served person; Alpha is the studio's. */
function world() {
  // The local Studio on loopback: the file holder by the positive rule (clause 5), since the M1 fix.
  const deps = asFileHolder(freshDeps());
  const alpha = String(mintWorkspace(deps, 'Alpha Probe GmbH', 'ws-a').workspaceId);
  const beta = String(mintWorkspace(deps, 'Beta Probe AG', 'ws-b').workspaceId);
  const inv = call(deps, 'invite_member', { workspaceId: beta, email: 'carla@beta.example', role: 'owner', idempotencyKey: 'inv-c' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  assert.equal(call(served(deps, 'carla@beta.example'), 'accept_invite', { token: inv.token }).ok, true);
  return { deps, alpha, beta, carla: served(deps, 'carla@beta.example') };
}

// --- (1) self-permissioning through the dispatchers ------------------------------------------------------------

test('probe 1a: call_tool never dispatches an instance write, for the agent or for a person', () => {
  const { deps } = world();
  for (const actor of ['agent', 'studio']) {
    const r = governed(asFileHolder(deps, actor), 'call_tool', { name: 'instance_settings_set', args: { key: 'instance.admins', value: ['x@y.example'], idempotencyKey: `ct-${actor}` } });
    assert.deepEqual([r.error, r.reason], ['call_tool_not_dispatchable', 'human_only'], `${actor}: ${JSON.stringify(r)}`);
  }
  assert.equal(count(deps, 'instance_setting'), 0);
  assert.equal(count(deps, 'instance_setting_change'), 0);
});

test('probe 1b: the agent through the governed transport is refused person_only and leaves no Vorschlag', () => {
  const { deps, alpha } = world();
  const before = count(deps, 'agent_action');
  for (const verb of ['instance_settings_set', 'instance_settings_reset']) {
    const r = governed({ ...deps, actor: 'agent' }, verb, { key: 'instance.admins', value: ['agent@alpha.example'], idempotencyKey: `g-${verb}`, workspaceId: alpha });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, 'human_only', JSON.stringify(r));
  }
  assert.equal(count(deps, 'agent_action'), before, 'no Vorschlag a person could approve into an instance write');
  assert.equal(count(deps, 'instance_setting'), 0);
});

test('probe 1c: a personal API token of a person is refused on read and write', () => {
  const { deps } = world();
  const tok = { ...deps, actor: 'token:tok_probe', identitySource: 'served_subject' };
  assert.equal(call(tok, 'instance_settings_list', {}).error, 'permission_denied');
  assert.equal(call(tok, 'instance_settings_set', { key: 'instance.admins', value: ['carla@beta.example'], idempotencyKey: 't-1' }).error, 'human_only');
});

test('probe 1d: no automation rule can carry an instance write, directly or wrapped in call_tool', () => {
  const { deps, alpha, beta, carla } = world();
  assert.ok(NOT_AUTOMATABLE.has('instance_settings_set') && NOT_AUTOMATABLE.has('instance_settings_reset'));
  for (const [who, ws] of [[deps, alpha], [carla, beta]]) {
    for (const tool of ['instance_settings_set', 'call_tool']) {
      const r = call(who, 'create_automation_rule', {
        workspaceId: ws,
        name: 'Probe',
        trigger: { event: 'invoice.issued' },
        action: { tool, inputTemplate: tool === 'call_tool' ? { name: 'instance_settings_set', args: { key: 'instance.admins', value: ['carla@beta.example'] } } : { key: 'instance.admins', value: ['carla@beta.example'] } },
        idempotencyKey: `rule-${tool}-${ws}`,
      });
      assert.equal(r.error, 'action_not_automatable', `${tool} in ${ws}: ${JSON.stringify(r)}`);
    }
  }
});

test('probe 1e: a served owner of one company holds nothing over the instance, by any verb', () => {
  const { deps, carla } = world();
  for (const verb of ['instance_settings_list', 'instance_settings_get', 'instance_settings_history']) {
    assert.equal(call(carla, verb, { key: 'instance.admins' }).error, 'permission_denied', verb);
  }
  for (const verb of ['instance_settings_set', 'instance_settings_reset']) {
    assert.equal(call(carla, verb, { key: 'instance.admins', value: ['carla@beta.example'], idempotencyKey: `own-${verb}` }).error, 'permission_denied', verb);
  }
  assert.equal(count(deps, 'instance_setting'), 0);
});

// --- M1: who counts as the file holder -------------------------------------------------------------------------

test('probe M1: a served member\'s actor without its served marker is never answered as the file holder', () => {
  const { carla } = world();
  // Every internal replay path (the automation invoker, the scheduler's registryWrite, a composed engine call)
  // runs `{ ...deps, actor }` with no identitySource. A served member's actor id reaching the door that way is
  // judged the file holder: only the G01 denylist stands between a stored rule of carla's and the instance.
  assert.equal(instanceAdminRight(carla.store, carla.actor, {}), null);
  assert.equal(instanceAdminRight(carla.store, carla.actor, { identitySource: 'local_client' }), null);
  // Even holding the grant (a replay inside the loopback host's process), a member is judged by the list.
  assert.equal(instanceAdminRight(carla.store, carla.actor, { identitySource: 'local_client', fileHolder: true }), null);
});

test('probe M1b: the same member actor, with its served marker, is refused (control for M1)', () => {
  const { carla } = world();
  assert.equal(instanceAdminRight(carla.store, carla.actor, { identitySource: 'served_subject' }), null);
});

// --- M2: the bootstrap window: a company owner can pre-empt the named instance admin ---------------------------

test('probe M2: a company owner who invites the named admin\'s e-mail as an agent cannot strip the admin', () => {
  const { deps, beta, carla } = world();
  // The host names the installer before the installer redeems any invite (US-M01.9, `till instance set`).
  assert.equal(runInstanceCli(['set', 'instance.admins', 'ines@install.example'], deps).code, 0);
  // carla, owner of Beta only, invites that e-mail into HER company as an agent identity.
  const trap = call(carla, 'invite_member', { workspaceId: beta, email: 'ines@install.example', role: 'viewer', kind: 'agent', idempotencyKey: 'trap' });
  // The fix refuses the invite (re-critic checklist: "probe M2 passes, or the invite is refused").
  assert.equal(trap.ok, false, JSON.stringify(trap));
  assert.equal(trap.error, 'instance_admin_address');
  // Ines now redeems the invite the host makes for her in Alpha (the story's binding step).
  const alpha = String(deps.store.db.prepare("SELECT id FROM workspace WHERE name = 'Alpha Probe GmbH'").get().id);
  const inv = call(deps, 'invite_member', { workspaceId: alpha, email: 'ines@install.example', role: 'owner', idempotencyKey: 'inv-i' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  call(served(deps, 'ines@install.example'), 'accept_invite', { token: inv.token });
  const ines = served(deps, 'ines@install.example');
  // The instance admin the file holder named must be one.
  assert.equal(call(ines, 'instance_settings_list', {}).ok, true, 'the named installer is an instance admin');
});

// --- (4) the log, the memo and the CLI ------------------------------------------------------------------------

test('probe 4a: the instance log refuses UPDATE and DELETE even inside a transaction, and survives a reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-iprobe-'));
  try {
    const path = join(dir, 'till.db');
    let store = new SqliteStore({ location: path });
    const deps = asFileHolder({ ...freshDeps(), store });
    assert.equal(call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['a@b.example'], idempotencyKey: 'l-1' }).ok, true);
    assert.throws(() => store.db.transaction(() => store.db.prepare('DELETE FROM instance_setting_change').run())(), /append_only/);
    store.close();
    store = new SqliteStore({ location: path });
    assert.throws(() => store.db.prepare("UPDATE instance_setting_change SET reason = 'x'").run(), /append_only/);
    assert.equal(/** @type {any} */ (store.db.prepare('SELECT COUNT(*) AS n FROM instance_setting_change').get()).n, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probe 4b: the memo is per seat: the same key from another admin is a fresh call, not a replay', () => {
  const { deps, carla } = world();
  call(deps, 'instance_settings_set', { key: 'instance.admins', value: ['carla@beta.example'], idempotencyKey: 'shared' });
  const r = call(carla, 'instance_settings_set', { key: 'instance.admins', value: ['carla@beta.example', 'dora@beta.example'], idempotencyKey: 'shared' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.changed, true);
});

test('probe 4c: a refusal at the door writes no memo row and no log row', () => {
  const { deps, carla } = world();
  const before = [count(deps, 'instance_idempotency'), count(deps, 'instance_setting_change')];
  call(carla, 'instance_settings_set', { key: 'instance.admins', value: ['carla@beta.example'], idempotencyKey: 'd-1' });
  call({ ...deps, actor: 'agent' }, 'instance_settings_set', { key: 'instance.admins', value: ['x@y.example'], idempotencyKey: 'd-2' });
  assert.deepEqual([count(deps, 'instance_idempotency'), count(deps, 'instance_setting_change')], before);
});

test('probe 4d: till instance acts as the host, the file holder, and records it', () => {
  const { deps } = world();
  const out = runInstanceCli(['set', 'instance.admins', 'Ines@Install.example, beat@install.example', '--reason', 'Erstinstallation'], deps);
  assert.equal(out.code, 0, out.out);
  const row = deps.store.db.prepare('SELECT actor, admin_by, reason FROM instance_setting_change').get();
  assert.deepEqual({ ...row }, { actor: HOST_ACTOR, admin_by: 'file_holder', reason: 'Erstinstallation' });
  assert.equal(runInstanceCli(['set', 'instance.admins'], deps).code, 2, 'a malformed command is exit 2');
});

// --- (2) §H-TENANT: a landscape copy and the instance table ----------------------------------------------------

const AT = '2026-01-01T00:00:00.000Z';
const seedWith = (/** @type {string[]} */ admins) => (/** @type {string} */ path) => {
  const store = new SqliteStore({ location: path });
  const c = createWorkspace({ store, clock: { now: () => AT }, ids: systemIdGen, actor: 'seed' }, { name: 'Probe Quelle AG' });
  if (!c.ok) throw new Error('seed');
  const deps = asFileHolder({ store, clock: { now: () => AT }, ids: systemIdGen });
  const r = call(deps, 'instance_settings_set', { key: 'instance.admins', value: admins, idempotencyKey: 'seed' });
  if (!r.ok) throw new Error(JSON.stringify(r));
  store.close();
};

function copyWorld(/** @type {string} */ dir) {
  const deps = withMaskedCopiesOn({
    supportDir: dir,
    environmentsRoot: join(dir, 'environments'),
    mainDbPath: join(dir, 'main', 'till.db'),
    actor: 'owner',
    now: () => AT,
    seeders: { src: seedWith(['prod.admin@source.example']), dst: seedWith(['test.admin@target.example']) },
    ids: systemIdGen,
    clock: { now: () => AT },
  });
  assert.equal(envCreate(deps, { name: 'src', policy: 'synthetic', seed: 'src', tierRank: 250, confirmed: true }).ok, true);
  assert.equal(envCreate(deps, { name: 'dst', policy: 'synthetic', seed: 'dst', tierRank: 40, confirmed: true }).ok, true);
  return deps;
}
const instanceRows = (/** @type {string} */ path) => {
  const s = new SqliteStore({ location: path });
  try {
    return { setting: s.db.prepare('SELECT value_json FROM instance_setting').all().map((/** @type {any} */ r) => r.value_json), log: /** @type {any} */ (s.db.prepare('SELECT COUNT(*) AS n FROM instance_setting_change').get()).n };
  } finally {
    s.close();
  }
};

test('probe 2a: a copy never carries the source\'s instance admins into the target', () => {
  for (const scope of ['instance', 'mandate']) {
    const dir = mkdtempSync(join(tmpdir(), 'till-icopy-'));
    try {
      const deps = copyWorld(dir);
      const srcPath = join(dir, 'environments', 'src', 'till.db');
      const s = new SqliteStore({ location: srcPath });
      const ws = /** @type {any} */ (s.db.prepare('SELECT id FROM workspace LIMIT 1').get()).id;
      s.close();
      const r = envCopy(deps, { source: 'src', target: 'dst', scope: scope === 'mandate' ? `mandate:${ws}` : 'instance', sanitize: 'raw', confirmed: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      const rows = instanceRows(join(dir, 'environments', 'dst', 'till.db'));
      assert.equal(rows.setting.some((/** @type {string} */ v) => v.includes('prod.admin')), false, scope);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('probe 2b: an instance-scope copy keeps the target\'s own instance table and log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-icopy-'));
  try {
    const deps = copyWorld(dir);
    const dst = join(dir, 'environments', 'dst', 'till.db');
    const before = instanceRows(dst);
    assert.equal(before.log, 1);
    assert.equal(envCopy(deps, { source: 'src', target: 'dst', scope: 'instance', sanitize: 'raw', confirmed: true }).ok, true);
    assert.deepEqual(instanceRows(dst), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probe 2c: a mandate-scope copy leaves the target\'s instance table and log as they were', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-icopy-'));
  try {
    const deps = copyWorld(dir);
    const dst = join(dir, 'environments', 'dst', 'till.db');
    const before = instanceRows(dst);
    const s = new SqliteStore({ location: join(dir, 'environments', 'src', 'till.db') });
    const ws = /** @type {any} */ (s.db.prepare('SELECT id FROM workspace LIMIT 1').get()).id;
    s.close();
    assert.equal(envCopy(deps, { source: 'src', target: 'dst', scope: `mandate:${ws}`, sanitize: 'raw', confirmed: true }).ok, true);
    assert.deepEqual(instanceRows(dst), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- (1) a workspace configuration package cannot carry an instance key ----------------------------------------

test('probe 1f: config_diff / config_apply never write an instance.* key from a workspace package', () => {
  const { deps, beta, carla } = world();
  const pkg = { format: 'till.config', formatVersion: 1, layers: { settings: { 'instance.admins': ['carla@beta.example'] }, forms: {}, fields: {}, plugins: [] } };
  const diff = call(carla, 'config_diff', { workspaceId: beta, package: pkg });
  assert.equal(diff.ok, true, JSON.stringify(diff));
  // The preview refuses the key and offers nothing to apply.
  assert.deepEqual(diff.items, []);
  assert.ok(diff.refusals.some((/** @type {any} */ r) => r.path === 'settings.instance.admins'), JSON.stringify(diff.refusals));
  call(carla, 'config_apply', { workspaceId: beta, package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'cfg-i' });
  assert.equal(count(deps, 'instance_setting'), 0);
  assert.equal(count(deps, 'instance_setting_change'), 0);
  assert.equal(deps.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE key LIKE 'instance.%'").get().n, 0);
});

// --- H1: `till instance` must not upgrade an older book with no copy ----------------------------------------------

test('probe H1: bin/till.mjs opens the book for till instance naming beforeUpgrade', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../bin/till.mjs', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf("case 'instance':"), src.indexOf("case 'help':"));
  assert.match(block, /new SqliteStore\(\{[^}]*beforeUpgrade:/, 'the instance command names what happens before an upgrade');
});
