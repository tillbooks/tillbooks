/**
 * Lohn US-Q02.9 (D282), train critic M1 (21.12.2026): `payroll_claim_settle` is a person's act only.
 *
 * It was dial-governed under post, while its comment said the verb refuses a governed seat. It did not get the chance:
 * the dial drafted the agent's call without running the verb (it has no prevalidate), and the approval replayed it as
 * the approving person, so an agent's `payerConfirmed: true` and `reason` were recorded as the person's. The engine's own
 * text says an agent may only LIST claims. Now the verb is in NOT_DIAL_GOVERNED as human-only, its registry tag is
 * `human-only`, and an agent seat's call is refused `person_only` at the door: no Vorschlag, no draft card, no move.
 *
 * SYNTHETIC: the claim id is invented; no claim needs to exist, because the refusal comes before the claim is read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { DIAL_CAPABILITY_FOR_ACTION, NOT_DIAL_GOVERNED, APPROVAL_CONFIRMS_FIELD } from '../../dist/core/agent/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const VERB = 'payroll_claim_settle';
const count = (deps, table, workspaceId) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;

function input(workspaceId, key) {
  return {
    workspaceId,
    claimId: 'claim-synthetic-1',
    kind: 'paid_in',
    amountMinor: 8000,
    entryId: 'entry-synthetic-1',
    payerConfirmed: true,
    reason: 'the agent says the person paid',
    confirm: true,
    idempotencyKey: key,
  };
}

test('M1: payroll_claim_settle is human-only, not dial-governed (registry tag, NOT_DIAL_GOVERNED, no approval confirm field)', () => {
  assert.equal(DIAL_CAPABILITY_FOR_ACTION[VERB], undefined, 'no dial family governs it');
  assert.match(NOT_DIAL_GOVERNED[VERB], /^human-only \(Lohn US-Q02\.9, D282\): payrollClaimSettle .* refuses every governed seat .* person_only/);
  assert.equal(APPROVAL_CONFIRMS_FIELD[VERB], undefined, 'no approval replays it, so no approval sets its confirm');
  assert.equal(getAction(VERB).consequenceTag, 'human-only');
});

test('M1: an agent seat calling payroll_claim_settle is refused person_only at the door and leaves no draft card', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const cardsBefore = count(deps, 'agent_action', workspaceId);
  const viaRest = handleRest(VERB, input(workspaceId, 'm1-rest'), { ...deps, actor: 'agent' }).body;
  const viaMcp = JSON.parse(callTool({ ...deps, actor: 'agent' }, VERB, input(workspaceId, 'm1-mcp')).content[0].text);
  for (const [face, res] of [['REST', viaRest], ['MCP', viaMcp]]) {
    assert.equal(res.ok, false, `${face}: ${JSON.stringify(res)}`);
    assert.equal(res.drafted, undefined, `${face}: never drafted`);
    assert.equal(res.error, 'person_only', `${face}: refused at the door: ${JSON.stringify(res)}`);
  }
  assert.equal(count(deps, 'agent_action', workspaceId), cardsBefore, 'no Vorschlag a person could approve into the agent\'s settlement');
  assert.equal(count(deps, 'payroll_net_claim_moves', workspaceId), 0, 'no settlement recorded');
  deps.store.close();
});
