// @ts-nocheck
// D296 (A24 US-A24.9, critic 18.12.2026 F6): A REPLAY NEVER RETURNS A FIELD THE REPLAYING CALLER'S OWN CALL WOULD
// WITHHOLD. The idempotency memo is keyed by book, verb and key, not by caller, so the registry re-applies the payroll
// field map for the CALLING caller on every write outcome (`registry.ts`, the write dispatch). Caller A (owner, holds
// `hr.payroll`) posts a wage journal with a reason; caller B (`bookkeeper`: `post`, no `hr.payroll`) replays the same
// key and arguments and gets the reason withheld, while A's own replay still reads it whole.
//
// SYNTHETIC BY CONSTRUCTION: the book, the member and the reason are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { capabilityFor } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function provisioned() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Replay GmbH', 'rm-w');
  // `invite_member` performs the provisioning flip that seats `studio` and `agent` as owners.
  assert.equal(getAction('invite_member').run(deps, { workspaceId, email: 'b@muster.example', role: 'bookkeeper', idempotencyKey: 'rm-i' }).ok, true);
  const seat = getAction('list_members').run(deps, { workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.equal(getAction('set_role').run(deps, { workspaceId, memberId: seat.memberId, role: 'bookkeeper' }).ok, true);
  assert.equal(capabilityFor(deps.store, workspaceId, 'agent', 'post'), true, 'B may post');
  assert.equal(capabilityFor(deps.store, workspaceId, 'agent', 'hr.payroll'), false, 'B lacks hr.payroll');
  return { deps, workspaceId };
}

test('caller B (post only) replaying caller A\'s wage journal gets the reason withheld; A still reads it whole', () => {
  const { deps, workspaceId } = provisioned();
  const input = {
    workspaceId,
    entryDate: '2026-07-25',
    lines: [{ accountNumber: '5000', debitMinor: 100000 }, { accountNumber: '2270', creditMinor: 100000 }],
    runKind: 'bonus',
    runKindReason: 'Bonus für eine erfundene Person',
    confirm: true,
    idempotencyKey: 'rm-wjp',
  };
  const a = getAction('wage_journal_post').run({ ...deps, actor: 'studio' }, input);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.runKindReason, 'Bonus für eine erfundene Person');
  assert.equal(a.withheld, undefined);

  const b = getAction('wage_journal_post').run({ ...deps, actor: 'agent' }, input);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.entryId, a.entryId, 'the same stored answer: a replay, nothing posted twice');
  assert.equal(b.runKindReason, null, 'the reason is withheld from a caller without hr.payroll');
  assert.deepEqual(b.withheld, { fields: ['runKindReason'], capability: 'hr.payroll' });
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = ?').get(workspaceId, 'import').n, 1);

  const again = getAction('wage_journal_post').run({ ...deps, actor: 'studio' }, input);
  assert.equal(again.runKindReason, 'Bonus für eine erfundene Person', 'the stored answer stays whole for a holder');
});
