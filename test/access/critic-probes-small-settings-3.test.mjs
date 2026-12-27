/**
 * Small-settings code critic, round 3 (21.12.2026), probes. Fresh non-author critic. Each probe asserts the secure or
 * the ruled answer, so a red probe is a finding.
 *
 *  CR3-1  Ruling S1 ("an agent restore never widens the agent") over the agent-widening SETTINGS the bundle carries:
 *         the owner narrows `agent.settings_sections` after the backup; in the agent's copy the older, wider area grant
 *         must not be live for the agent (the copy seats the owner who wrote it, so the carried row would count).
 *  CR3-2  The same, end to end: an agent `settings_set` in that area drafts (or refuses) in the source and must not
 *         apply at once in the copy.
 *  CR3-3  The agent dial is never carried (A35/D103): the copy starts at `ask` for the agent (control for CR3-1).
 *  CR3-4  The copy's seats: the agent stays a governed seat, never as owner when it is not one in the source,
 *         and the seating change is unreachable from any verb (no `system.seat_agent_restore` through a tool).
 *  CR3-5  `access.profile_hint` widens nothing: the agent's `off` and `once` change no right and no other setting.
 *  CR3-6  A G23 config package carrying `access.agent_restore: on`, applied by the agent, never stores it.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction, ACTIONS } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { capabilityFor, isGovernedSeat } from '../../dist/core/access/capability.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { liveSettingsAreaGrant } from '../../dist/core/settings/settings.js';
import { mintWorkspace, AT } from '../api/support.mjs';

const KEY = 'access.agent_restore';
let keys = 0;
const key = (p) => `cr3-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
const viaMcp = (deps, actor, verb, input) => JSON.parse(callTool({ ...deps, actor }, verb, input).content[0].text);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-cr3-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const w = { dir, deps, store, b, backup: '' };
  w.takeBackup = () => (w.backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup of B').artifactRef);
  w.set = (ws, k, value, actor = 'studio') => run(deps, actor, 'settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key('set') });
  w.agentRestore = () => run(deps, 'agent', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen' });
  w.ctx = (ws, actor = 'agent') => makeContext(store, { workspaceId: ws, actor, clock: deps.clock, ids: deps.ids });
  w.rights = (ws, actor) => CAPABILITY_IDS.filter((c) => capabilityFor(store, ws, actor, c));
  w.done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return w;
}

/** The owner opens an area to the agent, the agent backs up, the owner closes it again. */
function narrowedAfterBackup(w) {
  must(w.set(w.b, KEY, 'on'), 'on');
  must(w.set(w.b, 'agent.settings_sections', 'darstellung'), 'open Darstellung to the agent');
  w.takeBackup();
  must(run(w.deps, 'studio', 'settings_reset', { workspaceId: w.b, key: 'agent.settings_sections', idempotencyKey: key('rs') }), 'close it again');
  assert.equal(liveSettingsAreaGrant(w.ctx(w.b)), null, 'control: no live area grant in the source');
}

test('CR3-1: S1 over carried settings: an area the owner closed after the backup is not live for the agent in its copy', () => {
  const w = world();
  try {
    narrowedAfterBackup(w);
    const r = must(w.agentRestore(), 'agent restore');
    const grant = liveSettingsAreaGrant(w.ctx(r.workspaceId));
    assert.equal(grant, null, `the agent's copy carries a live area grant the owner withdrew: ${JSON.stringify(grant)}`);
  } finally {
    w.done();
  }
});

test('CR3-2: S1 end to end: an agent settings_set in the closed area never applies at once in its copy', () => {
  const w = world();
  try {
    narrowedAfterBackup(w);
    const inSource = viaMcp(w.deps, 'agent', 'settings_set', { workspaceId: w.b, key: 'dashboard.cash_scope', value: 'bank_only', idempotencyKey: key('s') });
    const inSourceRow = w.store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'dashboard.cash_scope'").get(w.b);
    assert.equal(inSourceRow, undefined, `control: the source applies it at once too: ${JSON.stringify(inSource).slice(0, 300)}`);
    const r = must(w.agentRestore(), 'agent restore');
    const inCopy = viaMcp(w.deps, 'agent', 'settings_set', { workspaceId: r.workspaceId, key: 'dashboard.cash_scope', value: 'bank_only', idempotencyKey: key('c') });
    const stored = w.store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'dashboard.cash_scope'").get(r.workspaceId);
    assert.equal(stored, undefined, `applied at once in the copy under the withdrawn area grant: ${JSON.stringify(inCopy).slice(0, 300)}`);
  } finally {
    w.done();
  }
});

test('CR3-3: control: the agent dial is never carried, the copy starts at ask', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    w.takeBackup();
    const r = must(w.agentRestore(), 'agent restore');
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM agent_dial WHERE workspace_id = ?').get(r.workspaceId).n, 0);
  } finally {
    w.done();
  }
});

test('CR3-4: the copy seats the agent as an agent, never as a human, and no verb builds the seating change', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    w.takeBackup();
    const r = must(w.agentRestore(), 'agent restore');
    const seated = w.store.db
      .prepare('SELECT u.actor_id AS actor, u.kind FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY u.actor_id')
      .all(r.workspaceId)
      .map((x) => [x.actor, isGovernedSeat(w.store, x.actor)]);
    assert.deepEqual(seated, [['agent', true], ['studio', false]], 'the agent stays a governed seat in the copy');
    assert.deepEqual(w.rights(r.workspaceId, 'agent'), w.rights(w.b, 'agent'), 'the agent holds in the copy what it holds in the source');
    assert.equal(capabilityFor(w.store, r.workspaceId, 'agent', 'manage_agent_dial'), false, 'never its own dial');
    const tools = ACTIONS.map((a) => a.name);
    for (const t of tools) assert.ok(!/seat_agent_restore/.test(t), `a verb builds the seating: ${t}`);
  } finally {
    w.done();
  }
});

test('CR3-5: access.profile_hint widens nothing: the agent moving it changes no right and no other setting', () => {
  const w = world();
  try {
    const before = { rights: w.rights(w.b, 'agent'), rows: w.store.db.prepare("SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? AND key <> 'access.profile_hint' ORDER BY key").all(w.b) };
    viaMcp(w.deps, 'agent', 'settings_set', { workspaceId: w.b, key: 'access.profile_hint', value: 'off', idempotencyKey: key('h') });
    viaMcp(w.deps, 'agent', 'settings_set', { workspaceId: w.b, key: 'access.profile_hint', value: 'once', idempotencyKey: key('h') });
    const after = { rights: w.rights(w.b, 'agent'), rows: w.store.db.prepare("SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? AND key <> 'access.profile_hint' ORDER BY key").all(w.b) };
    assert.deepEqual(after, before);
  } finally {
    w.done();
  }
});

test('CR3-6: a config package carrying access.agent_restore on, by the agent, never stores it', () => {
  const w = world();
  try {
    const pkg = { format: 'till-config', version: 1, settings: { [KEY]: 'on' } };
    for (const verb of ['config_apply', 'config_import']) {
      try {
        viaMcp(w.deps, 'agent', verb, { workspaceId: w.b, package: pkg, confirmed: true, idempotencyKey: key('cfg') });
      } catch {
        /* an unknown verb or a thrown refusal stores nothing either */
      }
    }
    const row = w.store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.b, KEY);
    assert.equal(row, undefined, `stored by the agent through a package: ${JSON.stringify(row)}`);
  } finally {
    w.done();
  }
});
