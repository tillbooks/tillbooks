// @ts-check
/**
 * D213 (R10, the P8 re-cut): `explain_permission` for a DECISION verb answers up front only what holds for every
 * Vorschlag (no authority, the word switched off: `test/api/decision-call.test.mjs` holds those to the engine), and
 * otherwise `decide_per_vorschlag`: it never claims what one Vorschlag will do. The release of an ordinary draft is
 * read with the engine's own exclusions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { freshDeps, mintWorkspace, manualPost } from './support.mjs';

const mcp = (deps, name, args) => JSON.parse(/** @type {any} */ (callTool(deps, name, args).content[0]).text);
const studio = (d) => ({ ...d, actor: 'studio' });

/** Ask about a decision on one Vorschlag: the answer is per Vorschlag; the call itself still answers as it does. */
function perVorschlag(deps, workspaceId, verb, input) {
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb, input });
  assert.equal(asked.verdict, 'decide_per_vorschlag', `${verb}: ${JSON.stringify(asked).slice(0, 200)}`);
  return { asked, real: mcp(deps, verb, { ...input, workspaceId }) };
}

function setting(deps, workspaceId, key, value) {
  assert.equal(mcp(studio(deps), 'settings_set', { workspaceId, key, value, reason: 'probe', idempotencyKey: `s-${key}-${value}` }).ok, true);
}

test('under an authority, a decision is answered per Vorschlag: explain never claims what one row will do', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const d = mcp(deps, 'post_entry', { ...manualPost(accId, 'xd-1', 100), workspaceId });
  setting(deps, workspaceId, 'agent.decide_proposals', 'decide');
  // A non-bank Vorschlag is outside the grant: the CALL says so, explain does not pretend to know the row.
  const { real } = perVorschlag(deps, workspaceId, 'approve_drafted_action', { actionId: d.actionId });
  assert.equal(real.reason, 'outside_grant', JSON.stringify(real));
  deps.store.close();
});

test('without an authority the seat is refused up front, and the fix names the grant', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const d = mcp(deps, 'post_entry', { ...manualPost(accId, 'xd-2', 100), workspaceId });
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'reject_drafted_action', input: { actionId: d.actionId } });
  assert.equal(asked.verdict, 'refuse');
  assert.ok(asked.fixes.some((f) => f.setting === 'agent.decide_proposals'), JSON.stringify(asked.fixes));
  const real = mcp(deps, 'reject_drafted_action', { workspaceId, actionId: d.actionId, idempotencyKey: 'xd-2r' });
  assert.equal(real.ok, false);
  deps.store.close();
});

test('the release of a draft is read with the engine\'s own exclusions (the paper critic\'s three cases)', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  setting(deps, workspaceId, 'agent.decide_proposals', 'decide');
  setting(deps, workspaceId, 'agent.approve_on_owner_word', 'on');
  const releaseOf = (verb, input) => mcp(deps, 'explain_permission', { workspaceId, verb, input }).release ?? [];
  // confirm_statement_gap is a person's act: never released on the owner's word, and no grant verb.
  const gap = releaseOf('confirm_statement_gap', {});
  assert.ok(!gap.includes('owner_word') && !gap.includes('grant'), JSON.stringify(gap));
  // post_entry is not a bank decision: no grant.
  assert.ok(!releaseOf('post_entry', manualPost(accId, 'xd-3', 100)).includes('grant'));
  deps.store.close();
});

test('critic r3: a reject under the grant that also carries an ownerWord field is still answered per Vorschlag', () => {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const d = mcp(deps, 'post_entry', { ...manualPost(accId, 'xd-4', 100), workspaceId });
  setting(deps, workspaceId, 'agent.decide_proposals', 'reject');
  const { real } = perVorschlag(deps, workspaceId, 'reject_drafted_action', { actionId: d.actionId, ownerWord: { quote: 'ja', saidAt: '2026-07-16T00:00:00.000Z' }, idempotencyKey: 'xd-4r' });
  assert.equal(real.ok, true, JSON.stringify(real));
  deps.store.close();
});

test('critic r5 F2: a Vorschlag drafted for an opened area\'s strong default is released like any draft, not click-only', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  setting(deps, workspaceId, 'agent.settings_sections', 'agent');
  setting(deps, workspaceId, 'agent.approve_on_owner_word', 'on');
  const input = { key: 'agent.batch_max_items', value: 999, reason: 'probe', idempotencyKey: 'xd-f2' };
  const asked = mcp(deps, 'explain_permission', { workspaceId, verb: 'settings_set', input });
  assert.equal(asked.verdict, 'draft', JSON.stringify(asked));
  assert.ok(asked.release.includes('owner_word'), `released on the owner's word too: ${JSON.stringify(asked.release)}`);
  const drafted = mcp(deps, 'settings_set', { ...input, workspaceId });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const approved = mcp(deps, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId, ownerWord: { quote: 'ja', saidAt: '2026-07-16T00:00:00.000Z' } });
  assert.equal(approved.ok, true, `the owner's word releases it, as explain said: ${JSON.stringify(approved).slice(0, 200)}`);
  // A protected setting stays click-only.
  const guarded = mcp(deps, 'explain_permission', { workspaceId, verb: 'settings_set', input: { key: 'agent.decide_proposals', value: 'decide', reason: 'p', idempotencyKey: 'xd-f2b' } });
  assert.deepEqual(guarded.release, ['click']);
  deps.store.close();
});

test('critic r5 F1: a person\'s decision is answered per Vorschlag too, and a person carrying ownerWord is refused up front', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const person = studio(deps);
  const asked = mcp(person, 'explain_permission', { workspaceId, verb: 'approve_drafted_action', input: { actionId: 'agent_action_nope' } });
  assert.equal(asked.verdict, 'decide_per_vorschlag', JSON.stringify(asked));
  const word = mcp(person, 'explain_permission', { workspaceId, verb: 'approve_drafted_action', input: { actionId: 'agent_action_nope', ownerWord: { quote: 'ja', saidAt: '2026-07-16T00:00:00.000Z' } } });
  assert.deepEqual([word.verdict, word.reason], ['refuse', 'invalid_input']);
  deps.store.close();
});
