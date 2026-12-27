// A44 step 1, critic M2 (20.12.2026): «Weg zeigen» names a requisition approver exactly as `requisition_approve` admits
// one. `requisitions.approvers` is matched against the ACTOR (`isRequisitionApprover`): a user id there names nobody in
// the preview, while the actor names that person. Every name and address is invented (synthetic by construction).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const viaMcp = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = (p) => `na-${p}-${(n += 1)}`;

function book() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Freigabe Muster AG', key('ws'));
  const studio = { ...deps, actor: 'studio' };
  const inv = viaMcp(studio, 'invite_member', { workspaceId, email: 'einkauf.muster@beispiel.example', role: 'bookkeeper', idempotencyKey: key('inv') });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const id = resolveServedActor(deps.store, 'einkauf.muster@beispiel.example');
  assert.equal(viaMcp({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }).ok, true);
  const actor = resolveServedActor(deps.store, 'einkauf.muster@beispiel.example').actor;
  const userId = deps.store.db.prepare('SELECT id FROM user WHERE actor_id = ?').get(actor).id;
  return { deps, workspaceId, studio, actor, userId };
}

const shown = (b) => {
  const p = viaMcp(b.studio, 'approval_route_preview', { workspaceId: b.workspaceId, kind: 'requisition', amountMinor: 5000 });
  assert.equal(p.ok, true, JSON.stringify(p));
  return p.preview.approvers.flatMap((s) => s.persons.map((x) => x.actor));
};

test('M2: a user id on requisitions.approvers names nobody in «Weg zeigen»; the actor names the person', () => {
  const b = book();
  assert.notEqual(b.userId, b.actor, 'precondition: the user id is not the actor');
  assert.equal(viaMcp(b.studio, 'settings_set', { workspaceId: b.workspaceId, key: 'requisitions.approvers', value: b.userId, idempotencyKey: key('s') }).ok, true);
  assert.deepEqual(shown(b), [], 'the site refuses that person not_an_approver, so the preview shows nobody');
  assert.equal(viaMcp(b.studio, 'settings_set', { workspaceId: b.workspaceId, key: 'requisitions.approvers', value: b.actor, idempotencyKey: key('s') }).ok, true);
  assert.deepEqual(shown(b), [b.actor], 'named by the actor, the person is the one approver');
});
