/**
 * Critic probes for start-1 (claude/ui87-admin-start-c at 5d9196a35), written by a non-author.
 *
 * RED: a page the menu hides from a person whose rights make a part of that page work. `PAGE_READS` can name several
 * ways into a page (`anyOf`, used for `agent` and `operations`); these rows name one. GREEN: what was attacked and held.
 * Synthetic by construction (muster.example).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pageCapabilities } from '../../dist/core/access/pageReads.js';
import { withinPluginCall } from '../../dist/core/plugins/callScope.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor, resolveServedRequest } from '../../dist/api/session.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const run = (d, verb, input = {}) => getAction(verb).run(d, { workspaceId, ...input });
  const served = (subject) => {
    const id = resolveServedActor(deps.store, subject);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  let n = 0;
  const seat = (by, role, extra = {}) => {
    n += 1;
    const email = `k${n}@muster.example`;
    const invited = run(by, 'invite_member', { email, role, idempotencyKey: `i${n}`, ...extra });
    assert.equal(invited.ok, true, JSON.stringify(invited));
    const accepted = run(served(email), 'accept_invite', { token: invited.token, idempotencyKey: `a${n}` });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    return served(email);
  };
  const owner = seat({ ...deps, actor: 'studio' }, 'owner');
  const withRights = (capabilities) => {
    n += 1;
    const role = run(owner, 'define_role', { name: `Rolle ${n}`, capabilities, idempotencyKey: `r${n}` });
    assert.equal(role.ok, true, JSON.stringify(role));
    return seat(owner, role.roleId);
  };
  return { deps, workspaceId, run, served, seat, owner, withRights };
}

const n0 = (r) => assert.equal(r.ok, true, JSON.stringify(r));

const opens = (navId, rights) => {
  const ways = pageCapabilities(navId);
  return ways === null || ways.some((needs) => needs.every((c) => rights.includes(c)));
};

/** [page, the rights, the read behind the part of the page that works, its input]. */
const HIDDEN_BUT_USABLE = [
  ['export', ['export', 'read_vat'], 'export_vat', { period: '2026-Q3', format: 'csv' }],
  ['asset-reports', ['read_books'], 'asset_schedule_report', { year: '2026' }],
  // develop 9c89f0ed4 moved the revaluation from Fremdwährung (now Wechselkurse, rates only) into Abschluss.
  ['periods', ['read_books'], 'fx_revaluation', { periodEnd: '2026-07-31' }],
  ['customization', ['deals.read', 'manage_custom_fields'], 'list_field_defs', { entityKind: 'deal' }],
];

for (const [navId, rights, verb, input] of HIDDEN_BUT_USABLE) {
  test(`RED ${navId}: ${rights.join(' + ')} makes ${verb} answer, so the menu may not hide the page`, () => {
    const w = world();
    const vat = w.run(w.owner, 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'v' });
    assert.equal(vat.ok, true, JSON.stringify(vat));
    const res = w.run(w.withRights(rights), verb, input);
    assert.notEqual(res.error, 'permission_denied', 'the engine lets this person read it');
    assert.equal(res.ok, true, JSON.stringify(res).slice(0, 300));
    assert.equal(opens(navId, rights), true, `${navId} is left out of this person's menu`);
  });
}

// L3, as ruled: the pages stay open to everyone, and the table and its test now say what the first read does. The red
// banner a clerk gets on Einstellungen is its own task (A5, the 23 pages), so this probe holds the facts, not the banner.
test('RED settings-home and my-settings: the first read refuses a clerk, her own preferences on the same page answer', () => {
  const w = world();
  const clerk = w.withRights(['time.read', 'time.write', 'hr.read', 'spesen.submit']);
  assert.equal(w.run(clerk, 'settings_list').error, 'permission_denied');
  assert.equal(w.run(clerk, 'prefs_list').ok, true);
  for (const navId of ['settings-home', 'my-settings']) assert.equal(pageCapabilities(navId), null);
});

test('HELD whoami: an expired seat, a seat in another book and a former member learn no area', () => {
  const w = world();
  const clerk = w.withRights(['time.read']);
  const { memberId } = w.run(clerk, 'whoami');
  assert.ok(Array.isArray(w.run(clerk, 'whoami').areas));
  assert.equal(w.run(w.owner, 'set_member_expiry', { memberId, expiresOn: '2020-01-01' }).ok, true);
  const lapsed = w.run(clerk, 'whoami');
  assert.equal(lapsed.expired, true);
  assert.equal('areas' in lapsed || 'lockedPages' in lapsed, false);
  assert.equal(w.run(w.owner, 'set_member_expiry', { memberId, expiresOn: null }).ok, true);
  assert.equal(w.run(w.owner, 'revoke_member', { memberId, idempotencyKey: 'rev' }).ok, true);
  assert.equal('areas' in w.run(clerk, 'whoami'), false);
  const other = mintWorkspace(w.deps, 'Zweite Muster GmbH', 'ws2').workspaceId;
  assert.equal('areas' in getAction('whoami').run(w.owner, { workspaceId: other }), false);
});

test('HELD whoami: a token and a plugin call read what their person reads, never another book, REST alike', () => {
  const w = world();
  const clerk = w.withRights(['time.read']);
  const minted = w.run(clerk, 'mint_api_token', { label: 'Muster', expiresInDays: 5, idempotencyKey: 't' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const headers = { authorization: `Bearer ${minted.token}` };
  const id = resolveServedRequest(w.deps.store, headers, { enabled: true, headerName: 'till-authenticated-subject' }, new Date().toISOString());
  const token = { ...w.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  const mine = w.run(clerk, 'whoami');
  const its = w.run(token, 'whoami');
  assert.deepEqual([its.areas, its.capabilities, its.lockedPages], [mine.areas, mine.capabilities, undefined]);
  assert.deepEqual(handleRest('whoami', { workspaceId: w.workspaceId }, token).body, its);
  const other = mintWorkspace(w.deps, 'Dritte Muster GmbH', 'ws3').workspaceId;
  assert.equal('areas' in getAction('whoami').run(token, { workspaceId: other }), false);
  const plugin = withinPluginCall(clerk.actor, () => w.run(clerk, 'whoami'));
  assert.deepEqual([plugin.areas, plugin.capabilities], [mine.areas, mine.capabilities]);
});

test('HELD hiding is not protecting: the clerk is refused the first read of hidden pages, in both settings, REST alike', () => {
  const w = world();
  const clerk = w.withRights(['time.read']);
  for (const value of ['hide', 'padlock']) {
    assert.equal(w.run(w.owner, 'settings_set', { key: 'access.menu_by_role', value, idempotencyKey: value }).ok, true);
    for (const verb of ['list_accounts', 'list_journal', 'list_documents', 'list_contacts', 'export_journal', 'list_members']) {
      assert.equal(w.run(clerk, verb, { period: '2026-07' }).error, 'permission_denied', verb);
      assert.equal(handleRest(verb, { workspaceId: w.workspaceId, period: '2026-07' }, clerk).body.error, 'permission_denied', verb);
    }
  }
  assert.equal(w.run(clerk, 'settings_set', { key: 'access.menu_by_role', value: 'hide', idempotencyKey: 'x' }).error, 'permission_denied');
});

test('HELD action_rights: a block of the first read never shows as a right, and the engine still refuses the read', () => {
  const w = world();
  n0(w.run(w.owner, 'settings_set', { key: 'access.action_rights', value: 'on', idempotencyKey: 'on' }));
  const role = w.run(w.owner, 'define_role', { name: 'Ohne Journal', capabilities: ['read_books'], idempotencyKey: 'r' });
  n0(w.run(w.owner, 'set_role_action_rights', { roleId: role.roleId, blocked: ['list_journal'], idempotencyKey: 'b' }));
  const seat = w.seat(w.owner, role.roleId);
  assert.deepEqual(w.run(seat, 'whoami').capabilities, ['read_books']);
  assert.equal(w.run(seat, 'list_journal').error, 'permission_denied');
  assert.equal(w.run(seat, 'list_accounts').ok, true);
});

test('HELD whoami: an unprovisioned book names no area to the local owner, a served stranger or an agent', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  for (const actor of ['studio', 'agent:muster']) {
    const answer = getAction('whoami').run({ ...deps, actor }, { workspaceId });
    assert.equal('areas' in answer || 'lockedPages' in answer, false, actor);
  }
  const id = resolveServedActor(deps.store, 'fremd@muster.example');
  assert.equal('areas' in getAction('whoami').run({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, { workspaceId }), false);
});
