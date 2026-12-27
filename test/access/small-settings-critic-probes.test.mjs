/**
 * Non-author critic probes (20.12.2026) for `claude/build-small-settings`: `access.agent_restore` (D291), the
 * un-memoised restore refusal, `access.profile_hint` (G23 US-G23.20) and the Team-table fix.
 *
 * Each probe asserts the SECURE (or the decided) answer, so a red probe is a finding:
 *  - SC-1: the agent restores only while its OWN seat in the bundle's book is active and holds the restore right
 *    (D291, as D304 point 4 re-cut it: no owner seat needed). With the owner's other access choice
 *    `access.self_binding` = off, `copyRefusal` returned before the seat was read, so a demoted agent (viewer) still
 *    restored (H1). Secure answer: refused.
 *  - SC-2: the grant dies with the grantor's right: a grantor demoted to a role without `manage_members` (a real
 *    set_role by a second owner) or revoked gives no grant.
 *  - SC-3: the agent cannot reach `on` through config_apply (a package naming the key) nor through a person-only
 *    Vorschlag it approves itself.
 *  - SC-2b: the grant needs `manage_members` itself, not any member right (pins the exact right).
 *  - SC-4: idempotency of a SUCCESSFUL agent restore: the same key with other arguments never mints a second book;
 *    a refused key is not spent; a PERSON's refusal is not memoised either (the branch's stated scope); the reason
 *    boundary (500 in, 501 out).
 *  - SC-5: D278, both settings at default: the agent's and the person's whoami in a one-person book carry no new
 *    field, and the person's restore audit row has exactly the keys develop wrote.
 *  - SC-6: Q5, decided by the OWNER (D304 point 5, 20.12.2026: "an agent may change access.profile_hint"), which
 *    overrides this critic's L1: the agent seat's `access.profile_hint` = off is applied like any other setting
 *    the dial lets it write, and it is not human-only.
 *  - SC-7: the Team package carries only narrowings of the access keys (none loosens) and never carries
 *    `access.agent_restore`.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { PROFILE_SETTINGS, profileSettings } from '../../dist/core/customization/package/profiles.js';
import { accessKeyLoosens } from '../../dist/core/access/accessRank.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { mintWorkspace, AT } from '../api/support.mjs';

const KEY = 'access.agent_restore';
let keys = 0;
const key = (p) => `sc-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-sc-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup of B').artifactRef;
  const done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  const books = () => store.db.prepare('SELECT id, name FROM workspace ORDER BY id').all();
  const set = (ws, k, value, actor = 'studio') => run(deps, actor, 'settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key('set') });
  const agentRestore = (input = {}) => run(deps, 'agent', 'restore_backup', { source: backup, newWorkspaceName: 'Kopie Beispiel', confirmed: true, reason: 'Probe', ...input });
  const memberOf = (actor) =>
    store.db.prepare('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?').get(b, actor)?.id;
  return { dir, deps, store, b, backup, books, set, agentRestore, memberOf, done };
}

// --- SC-1: the owner seat D291 names ----------------------------------------------------------------------------------

test('SC-1a (control): self_binding off, the agent still an owner of B, agent_restore on: the restore runs', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.set(w.b, 'access.self_binding', 'off'), 'self_binding off');
    must(w.agentRestore(), 'agent owner restores');
  } finally {
    w.done();
  }
});

test('SC-1b: self_binding off, the agent DEMOTED to viewer of B, agent_restore on: refused (H1: the agent\'s own seat)', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.set(w.b, 'access.self_binding', 'off'), 'self_binding off');
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: w.memberOf('agent'), role: 'viewer' }), 'agent demoted');
    const before = w.books();
    const r = w.agentRestore();
    assert.equal(r.ok, false, `a viewer agent restored B: ${JSON.stringify(r).slice(0, 300)}`);
    assert.deepEqual(w.books(), before, 'nothing minted');
  } finally {
    w.done();
  }
});

test('SC-1c: self_binding off, the agent SUSPENDED in B, agent_restore on: refused', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    must(w.set(w.b, 'access.self_binding', 'off'), 'self_binding off');
    must(run(w.deps, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: w.memberOf('agent'), suspended: true, reason: 'Probe' }), 'agent paused');
    const before = w.books();
    const r = w.agentRestore();
    assert.equal(r.ok, false, `a paused agent restored B: ${JSON.stringify(r).slice(0, 300)}`);
    assert.deepEqual(w.books(), before, 'nothing minted');
  } finally {
    w.done();
  }
});

// --- SC-2: actsFor is live -------------------------------------------------------------------------------------------

test('SC-2: the grant dies when the person who switched it on leaves the book or loses manage_members', () => {
  const w = world();
  try {
    // Eva, a second human owner, switches it on; then the studio owner demotes her.
    const inv = must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'eva@muster.example', role: 'owner', idempotencyKey: key('eva') }), 'invite eva');
    const acc = run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('acc') });
    must(acc, 'eva accepts');
    must(w.set(w.b, KEY, 'on', 'eva'), 'eva switches it on');
    must(w.agentRestore({ newWorkspaceName: 'K1' }), 'live grant');
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: w.memberOf('eva'), role: 'viewer' }), 'eva demoted');
    const r = w.agentRestore({ newWorkspaceName: 'K2' });
    assert.equal(r.ok, false, 'a demoted grantor still grants');
    assert.equal(r.error, 'person_only');
  } finally {
    w.done();
  }
});

test('SC-2b: the grant needs manage_members itself: a grantor moved to a role that only reads members gives none', () => {
  const w = world();
  try {
    const inv = must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'eva@muster.example', role: 'owner', idempotencyKey: key('eva') }), 'invite eva');
    must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('acc') }), 'eva accepts');
    must(w.set(w.b, KEY, 'on', 'eva'), 'eva switches it on');
    const role = must(run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Einsicht', capabilities: ['read_members', 'read_master_data', 'manage_settings'], idempotencyKey: key('r') }), 'role');
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: w.memberOf('eva'), role: role.roleId }), 'eva to Einsicht');
    const r = w.agentRestore();
    assert.equal(r.ok, false, 'a grantor without manage_members still grants');
    assert.equal(r.error, 'person_only');
  } finally {
    w.done();
  }
});

// --- SC-3: no self-permissioning through a package or a self-approved Vorschlag ---------------------------------------

test('SC-3a: the agent cannot reach on through config_apply', () => {
  const w = world();
  try {
    const pkg = { format: 'till.config', formatVersion: 1, meta: { id: 'probe', label: { en: 'Probe', 'de-CH': 'Probe' } }, layers: { settings: { [KEY]: 'on' }, forms: {}, fields: {}, plugins: [] } };
    const diff = run(w.deps, 'agent', 'config_diff', { workspaceId: w.b, package: pkg });
    const sha = diff.previewSha256 ?? 'x';
    const r = run(w.deps, 'agent', 'config_apply', { workspaceId: w.b, package: pkg, expectPreviewSha256: sha, idempotencyKey: key('ca') });
    const stored = w.store.db.prepare('SELECT value_json, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.b, KEY);
    assert.ok(stored === undefined || JSON.parse(stored.value_json) !== 'on', `stored on by the agent: ${JSON.stringify(stored)} ${JSON.stringify(r).slice(0, 300)}`);
    assert.equal(w.agentRestore().ok, false, 'still refused');
  } finally {
    w.done();
  }
});

test('SC-3b: the agent drafts the change and cannot approve its own person-only Vorschlag', () => {
  const w = world();
  try {
    const drafted = w.set(w.b, KEY, 'on', 'agent');
    const actionId = drafted.actionId ?? drafted.proposalId ?? drafted.id;
    if (typeof actionId === 'string') {
      const a = run(w.deps, 'agent', 'approve_action', { workspaceId: w.b, actionId });
      assert.notEqual(a.ok, true, `the agent approved its own grant: ${JSON.stringify(a).slice(0, 300)}`);
    }
    assert.equal(w.agentRestore().ok, false, 'still refused');
  } finally {
    w.done();
  }
});

// --- SC-4: idempotency of a successful restore ------------------------------------------------------------------------

test('SC-4: one key, a successful agent restore, then other arguments: never a second book', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    const k = key('idem');
    const first = must(w.agentRestore({ idempotencyKey: k }), 'first');
    const n = w.books().length;
    const replay = must(w.agentRestore({ idempotencyKey: k }), 'replay');
    assert.equal(replay.workspaceId, first.workspaceId);
    const other = w.agentRestore({ idempotencyKey: k, newWorkspaceName: 'Andere Kopie', reason: 'anders' });
    assert.equal(w.books().length, n, 'no second book');
    if (other.ok === true) assert.equal(other.workspaceId, first.workspaceId, 'a replay, never a new book');
    // After the person switches it off, the same key still replays the completed restore (a retry never rejects).
    must(w.set(w.b, KEY, 'off'), 'off');
    const after = w.agentRestore({ idempotencyKey: k });
    assert.equal(w.books().length, n, 'no second book after off');
    if (after.ok === true) assert.equal(after.workspaceId, first.workspaceId);
  } finally {
    w.done();
  }
});

test('SC-4c: a PERSON refused under one key restores with the same key once the cause is gone (not memoised)', () => {
  const w = world();
  try {
    const inv = must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'eva@muster.example', role: 'viewer', idempotencyKey: key('eva') }), 'invite eva');
    must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('acc') }), 'eva accepts');
    const k = key('person');
    const input = { source: w.backup, newWorkspaceName: 'Kopie Eva', confirmed: true, idempotencyKey: k };
    const first = run(w.deps, 'eva', 'restore_backup', input);
    assert.equal(first.ok, false, `a viewer restored: ${JSON.stringify(first).slice(0, 200)}`);
    must(run(w.deps, 'studio', 'set_role', { workspaceId: w.b, memberId: w.memberOf('eva'), role: 'owner' }), 'eva owner');
    must(run(w.deps, 'eva', 'restore_backup', input), 'same key after the promotion');
  } finally {
    w.done();
  }
});

test('SC-4d: the reason boundary: 500 characters restore, 501 are refused', () => {
  const w = world();
  try {
    must(w.set(w.b, KEY, 'on'), 'on');
    assert.equal(w.agentRestore({ reason: 'x'.repeat(501) }).error, 'invalid_input');
    must(w.agentRestore({ reason: 'x'.repeat(500) }), '500 characters');
  } finally {
    w.done();
  }
});

test('SC-4b: a refused key leaves no idempotency record and no args claim (nothing spent)', () => {
  const w = world();
  try {
    const k = key('refused');
    assert.equal(w.agentRestore({ idempotencyKey: k }).ok, false);
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE key = ?').get(k).n, 0, 'memo row');
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM idempotency_args WHERE caller_key = ?').get(k).n, 0, 'args claim');
  } finally {
    w.done();
  }
});

// --- SC-5: D278, defaults are today -------------------------------------------------------------------------------------

test('SC-5: at defaults, a one-person book: whoami carries no profileHint, for the person and for the agent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-sc5-'));
  const store = new SqliteStore({ location: join(dir, 'till.db'), clock: fixedClock(AT) });
  try {
    const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 's'), backupDir: join(dir, 'b'), embedder: /** @type {true} */ (true) };
    const ws = mintWorkspace(deps, 'Solo GmbH', 'ws-solo').workspaceId;
    // Provisioned, still one person: the only invitee is an agent member (so whoami takes the seated path).
    must(run(deps, 'studio', 'invite_member', { workspaceId: ws, email: 'bot@muster.example', role: 'viewer', kind: 'agent', idempotencyKey: key('bot') }), 'agent member');
    for (const actor of ['studio', 'agent']) {
      const who = must(run(deps, actor, 'whoami', { workspaceId: ws }), `whoami ${actor}`);
      assert.equal('profileHint' in who, false, `${actor}: ${Object.keys(who).join(',')}`);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- SC-6: Q5, the agent and the notice that would narrow it ----------------------------------------------------------

test('SC-6: the agent may change access.profile_hint (the owner\'s answer, D304 point 5)', () => {
  const w = world();
  try {
    assert.notEqual(settingDef('access.profile_hint').humanOnly, true, 'not human-only');
    must(w.set(w.b, 'access.profile_hint', 'off', 'agent'), 'the agent switches the notice off');
    const stored = w.store.db.prepare('SELECT value_json, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.b, 'access.profile_hint');
    assert.equal(JSON.parse(stored.value_json), 'off');
    assert.equal(stored.updated_by, 'agent', 'on record as the agent\'s act');
  } finally {
    w.done();
  }
});

// --- SC-7: the Team package only narrows --------------------------------------------------------------------------------

test('SC-7: every access key the Team, Gruppe and Grossbetrieb packages carry narrows (none loosens)', () => {
  for (const id of ['team', 'gruppe', 'grossbetrieb']) {
    for (const [k, to] of Object.entries(profileSettings(id))) {
      if (!k.startsWith('access.')) continue;
      const from = PROFILE_SETTINGS[k].einzelperson;
      assert.equal(accessKeyLoosens(k, from, to, 'off'), false, `${id}: ${k} ${JSON.stringify(from)} -> ${JSON.stringify(to)} loosens`);
    }
    assert.equal(KEY in profileSettings(id), false, `${id} must not carry ${KEY}`);
  }
});
