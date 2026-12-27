/**
 * start-1 (22.12.2026): `whoami` names the areas the book's menu shows, for a seated person only.
 *
 * A person without `read_master_data` cannot read `settings_list`, so the Studio fell back to a fixed menu: Bank to
 * Stammdaten as padlock pages, and never the Projekte group the book had switched on. The names ride on the one read
 * every session makes. Everyone who holds nothing here reads exactly what they read before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_BOOK_AREAS } from '../../dist/core/settings/bookAreas.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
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
  const invite = (by, email, role) => {
    const res = run(by, 'invite_member', { email, role, idempotencyKey: `i:${email}` });
    assert.equal(res.ok, true, JSON.stringify(res));
    return res;
  };
  const seat = (by, email, role) => {
    const res = invite(by, email, role);
    assert.equal(run(served(email), 'accept_invite', { token: res.token }).ok, true);
    return served(email);
  };
  return { deps, workspaceId, run, served, invite, seat };
}

/** A clerk with time and expenses only: no right to read the settings. */
function clerkOf(w, owner) {
  const role = w.run(owner, 'define_role', { name: 'Zeit und Spesen', capabilities: ['time.read', 'time.write', 'hr.read', 'spesen.submit'], idempotencyKey: 'role' });
  assert.equal(role.ok, true, JSON.stringify(role));
  return w.seat(owner, 'mia@muster.example', role.roleId);
}

test('a person who cannot read the settings reads the names of the areas the book shows', () => {
  const w = world();
  const owner = w.seat({ ...w.deps, actor: 'studio' }, 'inhaber@muster.example', 'owner');
  const clerk = clerkOf(w, owner);
  assert.equal(w.run(clerk, 'settings_list').error, 'permission_denied', 'the clerk may not read the settings');
  assert.deepEqual(w.run(clerk, 'whoami').areas, [...DEFAULT_BOOK_AREAS]);

  for (const [key, value] of [['areas.projekte', true], ['areas.personal', true], ['areas.kasse', false]]) {
    assert.equal(w.run(owner, 'settings_set', { key, value, idempotencyKey: key }).ok, true);
  }
  const after = w.run(clerk, 'whoami');
  assert.ok(after.areas.includes('projekte') && after.areas.includes('personal') && !after.areas.includes('kasse'), after.areas.join(', '));
  assert.ok(after.areas.every((a) => typeof a === 'string' && !a.includes('.')), 'names, never setting keys or values');
  assert.equal('lockedPages' in after, false, 'absent under the default');

  assert.equal(w.run(owner, 'settings_set', { key: 'access.menu_by_role', value: 'padlock', idempotencyKey: 'show' }).ok, true);
  assert.equal(w.run(clerk, 'whoami').lockedPages, 'show');
});

test('REST and the shared registry (MCP) answer alike', () => {
  const w = world();
  const owner = w.seat({ ...w.deps, actor: 'studio' }, 'inhaber@muster.example', 'owner');
  const clerk = clerkOf(w, owner);
  const rest = handleRest('whoami', { workspaceId: w.workspaceId }, clerk);
  assert.equal(rest.status, 200);
  assert.deepEqual(rest.body, w.run(clerk, 'whoami'));
});

test('whoever holds nothing here learns no area: stranger, non-member, pending, paused, and an unprovisioned book', () => {
  const w = world();
  const local = w.run({ ...w.deps, actor: 'studio' }, 'whoami');
  assert.equal(local.provisioned, false);
  assert.equal('areas' in local, false, 'an unprovisioned book answers as before');
  assert.equal('areas' in w.run(w.served('fremd@muster.example'), 'whoami'), false, 'a stranger, unprovisioned');

  const owner = w.seat({ ...w.deps, actor: 'studio' }, 'inhaber@muster.example', 'owner');
  const other = mintWorkspace(w.deps, 'Zweite GmbH', 'ws2').workspaceId;
  assert.equal('areas' in getAction('whoami').run(owner, { workspaceId: other }), false, 'a member of another book');
  assert.equal('areas' in w.run(w.served('fremd@muster.example'), 'whoami'), false, 'a stranger, provisioned');
  w.invite(owner, 'lateer@muster.example', 'bookkeeper');
  assert.equal('areas' in w.run(w.served('lateer@muster.example'), 'whoami'), false, 'an invite not accepted yet');

  const clerk = clerkOf(w, owner);
  const { memberId } = w.run(clerk, 'whoami');
  const paused = w.run(owner, 'set_member_suspended', { memberId, suspended: true });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  const answer = w.run(clerk, 'whoami');
  assert.equal(answer.suspended, true);
  assert.equal('areas' in answer, false, 'a paused person');
});
