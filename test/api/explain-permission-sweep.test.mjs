// @ts-nocheck
/**
 * D213 (R10, critic of 20.11.2026): `explain_permission` against the real governed call for EVERY conformance
 * write scenario, under three seats: the dial as shipped, every family at auto (force-ask stays ask), and the
 * agent narrowed to a custom role holding `post` only. The prediction must equal what happened, and the ask
 * must draft nothing. The one known difference is listed by name: `accept_invite` (an invitee is not a member
 * yet, and explain answers a non-member only `permission_denied`, failing closed).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { DIAL_CAPABILITIES } from '../../dist/core/agent/index.js';
import { SCENARIOS, fixture } from './conformance-contract.mjs';

const mcp = (deps, name, args) => JSON.parse(callTool(deps, name, args).content[0].text);
const KNOWN = new Set(['accept_invite']);

function sweep(mode) {
  const wrong = [];
  for (const [verb, make] of Object.entries(SCENARIOS)) {
    const fx = fixture();
    const input = make(fx);
    const deps = fx.deps;
    const studio = { ...deps, actor: 'studio' };
    if (mode === 'auto') {
      for (const cap of DIAL_CAPABILITIES) mcp(studio, 'set_agent_dial', { workspaceId: fx.workspaceId, capability: cap, level: 'auto', idempotencyKey: `auto-${cap}` });
    }
    if (mode === 'onecap') {
      const role = mcp(studio, 'define_role', { workspaceId: fx.workspaceId, name: 'Nur Buchen', capabilities: ['post'], idempotencyKey: 'sw-role' }).roleId;
      assert.equal(mcp(studio, 'invite_member', { workspaceId: fx.workspaceId, email: 'sw@muster.ch', role, idempotencyKey: 'sw-inv' }).ok, true);
      const seat = mcp(studio, 'list_members', { workspaceId: fx.workspaceId }).members.find((m) => m.actorId === 'agent');
      assert.equal(mcp(studio, 'set_role', { workspaceId: fx.workspaceId, memberId: seat.memberId, role, idempotencyKey: 'sw-narrow' }).ok, true);
    }
    const { workspaceId: ws, ...rest } = input;
    const drafts = () => deps.store.db.prepare('SELECT count(*) AS n FROM agent_action').get().n;
    const before = drafts();
    const asked = mcp(deps, 'explain_permission', { workspaceId: ws ?? fx.workspaceId, verb, input: rest });
    if (drafts() !== before) wrong.push(`${verb}: the ask drafted a Vorschlag`);
    const real = mcp(deps, verb, input);
    const happened = real.ok === false ? 'refuse' : real.drafted === true ? 'draft' : 'execute';
    const predicted = asked.ok ? asked.verdict : 'refuse';
    // A decision (approve or reject a Vorschlag) answers `decide_per_vorschlag` when the seat may decide: the
    // Vorschlag itself then decides the outcome, so any outcome matches it. Its up-front refusals are held to the
    // engine by `test/api/decision-call.test.mjs`.
    if (predicted !== 'decide_per_vorschlag' && predicted !== happened && !KNOWN.has(verb)) wrong.push(`${verb}: predicted ${predicted} (${asked.reason ?? asked.error}), happened ${happened} (${real.error ?? real.reason ?? ''})`);
    deps.store.close();
  }
  return wrong;
}

for (const mode of ['default', 'auto', 'onecap']) {
  test(`explain_permission equals the real call for every write scenario (${mode})`, () => {
    assert.deepEqual(sweep(mode), []);
  });
}
