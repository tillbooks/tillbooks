/**
 * D14.2, the MCP conformance gate, part b: rule 7, the faces agree. The rules are stated in `conformance.test.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, actionInputTypeMismatch } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { missingKeyRefusal } from '../../dist/api/idempotency-contract.js';
import { unknownFieldRefusal, unknownNestedFields } from '../../dist/api/input-boundary.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from './support.mjs';
import { fixture } from './conformance-contract.mjs';
import { collector, hostileInputs } from './conformance-support.mjs';

// --- Rule 7, the faces agree -------------------------------------------------------------------

test('conformance: registry, MCP callTool and REST return the identical Result for the same call', () => {
  const c = collector();
  for (const a of ACTIONS) {
    // Three IDENTICAL worlds, one per face, because a call mutates and the faces must not share a
    // store. `freshDeps` pins the clock and the id sequence, so all three mint the same workspace id
    // and the same input is genuinely the same input on all three.
    const fx = fixture();
    const rest = freshDeps();
    const restWs = mintWorkspace(rest).workspaceId;
    const mcp = freshDeps();
    const mcpWs = mintWorkspace(mcp).workspaceId;
    assert.equal(restWs, fx.workspaceId, 'the three faces must be given identical worlds');
    assert.equal(mcpWs, fx.workspaceId, 'the three faces must be given identical worlds');

    for (const [label, input] of hostileInputs(a, fx.workspaceId)) {
      const where = `${a.name} [${label}]`;
      // D213 (R12): both doors refuse a keyless agent write before the dispatch (`refuseKeylessAgentCall`); that
      // rule is part of the face, so the registry side is held to it too.
      // So is an unknown field inside a line or a nested object (`mcp.unknown_nested_fields`, refuse by default): the
      // doors name it, unless a field of the wrong type is told first.
      const nested = actionInputTypeMismatch(a.inputSchema, input) === undefined ? unknownNestedFields(a.inputSchema, input, a.dispatches === true ? ['items', 'args'] : []) : [];
      const viaRegistry =
        missingKeyRefusal(fx.deps, a, input) ?? (nested.length > 0 ? unknownFieldRefusal(a.name, nested) : a.run(fx.deps, input));
      const viaRest = handleRest(a.name, input, rest);
      const call = callTool(mcp, a.name, input);
      const viaMcp = JSON.parse(call.content[0].text);

      c.check(
        JSON.stringify(viaRest.body.ok) === JSON.stringify(viaRegistry.ok),
        `${where}: REST and the registry disagree on the outcome`,
      );
      c.check(viaRest.body.error === viaRegistry.error, `${where}: REST error ${viaRest.body.error} vs ${viaRegistry.error}`);
      c.check(viaMcp.ok === viaRegistry.ok, `${where}: MCP and the registry disagree on the outcome`);
      c.check(viaMcp.error === viaRegistry.error, `${where}: MCP error ${viaMcp.error} vs ${viaRegistry.error}`);
      // A domain rejection is a normal result the agent reads, not a protocol failure (no throw, no JSON-RPC
      // error). Since D213 (R11) the tool result says isError: true, the MCP mark of a tool execution error,
      // and the body carries the one refusal shape (`retryable`, `fix`) on both doors.
      c.check(call.isError === (viaRegistry.ok ? undefined : true), `${where}: isError does not match the outcome`);
      c.check(viaMcp.ok || typeof viaMcp.retryable === 'boolean', `${where}: an MCP refusal without retryable`);
      c.check(viaRest.body.ok || typeof viaRest.body.retryable === 'boolean', `${where}: a REST refusal without retryable`);
      c.check(call.content.length === 1 && call.content[0].type === 'text', `${where}: not a single JSON text block`);
      // The REST status mapping is part of the contract too.
      c.check(
        viaRest.status === (viaRegistry.ok ? 200 : 422),
        `${where}: REST status ${viaRest.status} does not match the outcome`,
      );
    }
    fx.deps.store.close();
    rest.store.close();
    mcp.store.close();
  }
  c.done('face parity');
});
