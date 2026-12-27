/**
 * G23 US-G23.20 (D278.3, choice 11): `access.profile_hint`, one pointer to the Team profile when a second person joins.
 *
 * THE GUARANTEES, one line each (every one has its test below, named by its id):
 *  P1  The default is `once`, and a one-person book never sees the notice (no invite, or only an agent invited).
 *  P2  Once a second human is invited, the owner who holds `manage_settings` reads `whoami.profileHint: true`, and so
 *      does the agent seat (so it can mention it).
 *  P3  Closing it (`prefs_set access.profile_hint_seen true`) ends it for that person in that workspace, for good; the
 *      agent stops reading it once no settings person has it open.
 *  P4  `off` shows it to nobody.
 *  P5  A revoked pending invite still counted as the one trigger: revoking and re-inviting never shows it again to a
 *      person who closed it.
 *  P6  A book that applied `team` (every key the profile names follows it) sees no notice.
 *  P7  A member without `manage_settings` never reads it.
 *  P8  The notice changes nothing: reading whoami while it is due writes no setting and no audit row.
 *  P9  The setting is findable by its exact label in both locales (`get_api_catalog`, the Studio's own matcher), and
 *      every change of it writes one audit row; changing it is a `manage_settings` act.
 *
 * Synthetic by construction: invented books and addresses (muster.example).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { presentationOf } from '../../dist/core/settings/presentation.js';
import { prefDef } from '../../dist/core/customization/prefDefs/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const KEY = 'access.profile_hint';
const SEEN = 'access.profile_hint_seen';
let n = 0;
const k = (p) => `ph-${p}-${++n}`;
const call = (deps, verb, input) => getAction(verb).run(deps, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 500)}`);
  return r;
}

function world() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Muster Beratung GmbH', k('ws'));
  const as = (actor, extra = {}) => ({ ...deps, actor, ...extra });
  const hint = (d = deps) => must(call(d, 'whoami', { workspaceId }), 'whoami').profileHint;
  const invite = (email, extra = {}) => must(call(deps, 'invite_member', { workspaceId, email, role: 'viewer', idempotencyKey: k('inv'), ...extra }), `invite ${email}`);
  const done = () => deps.store.close();
  return { deps, workspaceId, as, hint, invite, done };
}

test('P1: once by default; a one-person book, and one that invited only an agent, never sees it', () => {
  const w = world();
  try {
    assert.equal(settingDef(KEY).default, 'once');
    assert.deepEqual(settingDef(KEY).schema, { type: 'enum', values: ['once', 'off'] });
    assert.equal(w.hint(), undefined, 'a fresh book');
    w.invite('agent@muster.example', { kind: 'agent' });
    assert.equal(w.hint(), undefined, 'the owner and an agent member are one person');
    assert.equal(w.hint(w.as('agent')), undefined, 'nor for the agent');
  } finally {
    w.done();
  }
});

test('P2: a second human invited: the owner and the agent read profileHint true', () => {
  const w = world();
  try {
    w.invite('eva@muster.example');
    assert.equal(w.hint(), true, 'the owner');
    assert.equal(w.hint(w.as('agent')), true, 'the agent, so it can mention it');
  } finally {
    w.done();
  }
});

test('P3: closing it ends it for that person for good; the agent stops once no settings person has it open', () => {
  const w = world();
  try {
    w.invite('eva@muster.example');
    must(call(w.deps, 'prefs_set', { workspaceId: w.workspaceId, key: SEEN, value: true }), 'seen');
    assert.equal(w.hint(), undefined, 'closed for the owner');
    assert.equal(w.hint(w.as('agent')), undefined, 'the agent has nobody left to mention it to');
    w.invite('urs@muster.example');
    assert.equal(w.hint(), undefined, 'a third person does not bring it back');
    // Idempotent: a second close writes nothing new and answers the same.
    must(call(w.deps, 'prefs_set', { workspaceId: w.workspaceId, key: SEEN, value: true }), 'seen again');
    assert.equal(prefDef(SEEN).scope, 'workspace', 'per person and workspace');
  } finally {
    w.done();
  }
});

test('P4: off shows it to nobody', () => {
  const w = world();
  try {
    must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: KEY, value: 'off', idempotencyKey: k('off') }), 'off');
    w.invite('eva@muster.example');
    assert.equal(w.hint(), undefined);
    assert.equal(w.hint(w.as('agent')), undefined);
  } finally {
    w.done();
  }
});

test('P5: a revoked pending invite was the one trigger; revoke and re-invite never bring it back once closed', () => {
  const w = world();
  try {
    const inv = w.invite('eva@muster.example');
    const memberId = inv.memberId ?? w.deps.store.db.prepare("SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE u.email = 'eva@muster.example'").get().id;
    must(call(w.deps, 'revoke_member', { workspaceId: w.workspaceId, memberId }), 'revoke');
    assert.equal(w.hint(), true, 'still the one trigger after the revoke');
    must(call(w.deps, 'prefs_set', { workspaceId: w.workspaceId, key: SEEN, value: true }), 'seen');
    w.invite('eva@muster.example');
    assert.equal(w.hint(), undefined, 'the re-invite does not trigger it a second time');
  } finally {
    w.done();
  }
});

test('P6: a book that applied team sees no notice', () => {
  const w = world();
  try {
    w.invite('eva@muster.example');
    assert.equal(w.hint(), true);
    const team = must(call(w.deps, 'config_standards', { workspaceId: w.workspaceId }), 'standards').standards.find((s) => s.meta.id === 'team');
    const diff = must(call(w.deps, 'config_diff', { workspaceId: w.workspaceId, package: team }), 'diff');
    must(call(w.deps, 'config_apply', { workspaceId: w.workspaceId, package: team, expectPreviewSha256: diff.previewSha256, idempotencyKey: k('apply') }), 'apply');
    assert.equal(w.hint(), undefined, 'team applied');
    // One key taken back: the book no longer follows team on every key, so the notice is due again (not yet closed).
    must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'time.four_eyes', value: 'off', idempotencyKey: k('back') }), 'one key back');
    assert.equal(w.hint(), true);
  } finally {
    w.done();
  }
});

test('P7: a member without manage_settings never reads it', () => {
  const w = world();
  try {
    const inv = w.invite('eva@muster.example');
    const id = resolveServedActor(w.deps.store, 'eva@muster.example');
    const eva = { ...w.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
    must(call(eva, 'accept_invite', { token: inv.token }), 'accept');
    const evaNow = { ...eva, ...(() => { const r = resolveServedActor(w.deps.store, 'eva@muster.example'); return { actor: r.actor, subject: r.subject, identitySource: r.identitySource }; })() };
    const who = must(call(evaNow, 'whoami', { workspaceId: w.workspaceId }), 'eva whoami');
    assert.equal(who.isMember, true, JSON.stringify(who));
    assert.equal(who.capabilities.includes('manage_settings'), false);
    assert.equal(who.profileHint, undefined, 'a viewer');
    assert.equal(w.hint(), true, 'while the owner still reads it');
  } finally {
    w.done();
  }
});

test('P8: reading it changes nothing: no setting, no audit row', () => {
  const w = world();
  try {
    w.invite('eva@muster.example');
    const count = (sql) => w.deps.store.db.prepare(sql).get(w.workspaceId).n;
    const settings = count('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?');
    const audit = count('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?');
    for (let i = 0; i < 3; i++) assert.equal(w.hint(), true);
    assert.equal(count('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ?'), settings);
    assert.equal(count('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?'), audit);
  } finally {
    w.done();
  }
});

test('P9: found by its exact label in both locales; a change is audited; owned by manage_settings', () => {
  const w = world();
  try {
    const p = presentationOf(KEY);
    assert.equal(p.area, 'zugriff');
    for (const locale of ['de-CH', 'en']) {
      const body = must(call(w.deps, 'get_api_catalog', { query: p.label[locale] }), `catalog ${locale}`);
      assert.equal(body.hits[0]?.key, KEY, `${locale} "${p.label[locale]}": ${JSON.stringify(body.hits.slice(0, 3))}`);
    }
    assert.equal(settingDef(KEY).owningCapability, 'manage_settings');
    must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: KEY, value: 'off', idempotencyKey: k('a') }), 'off');
    const rows = w.deps.store.db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace_setting' AND entity_id = ?")
      .get(w.workspaceId, KEY).n;
    assert.equal(rows, 1);
  } finally {
    w.done();
  }
});
