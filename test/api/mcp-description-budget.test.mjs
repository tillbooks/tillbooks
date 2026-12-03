// @ts-check
/**
 * D213 (R16 of the MCP-first audit): every advertised tool description fits the budget, keeps its
 * CONSEQUENCE sentence whole, and points at `till://verb/{name}`, which hands back the whole text.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { DESCRIPTION_BUDGET, fullDescription, readVerbResource, toolDescription, toolFor } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';

test('every advertised description is within the budget and keeps its consequence whole', () => {
  const over = [];
  const lostConsequence = [];
  for (const a of ACTIONS) {
    const d = toolDescription(a);
    if (d.length > DESCRIPTION_BUDGET) over.push(`${a.name}: ${d.length}`);
    if (a.consequence !== undefined && !d.includes(`CONSEQUENCE: ${a.consequence}`)) lostConsequence.push(a.name);
    assert.equal(toolFor(a).description, d, `${a.name}: toolFor advertises the budgeted text`);
  }
  assert.deepEqual(over, [], 'shorten the consequence of these verbs, or their summary will not fit');
  assert.deepEqual(lostConsequence, []);
});

test('a cut description points at its verb resource; a whole one is advertised unchanged', () => {
  let cut = 0;
  for (const a of ACTIONS) {
    const whole = fullDescription(a);
    const d = toolDescription(a);
    if (whole.length <= DESCRIPTION_BUDGET) {
      assert.equal(d, whole, `${a.name}: a fitting description is not touched`);
      continue;
    }
    cut += 1;
    assert.ok(d.endsWith(` Full text: till://verb/${a.name}`), `${a.name}: no pointer to the whole text`);
  }
  assert.ok(cut > 0, 'the budget cuts at least one verb (else this test proves nothing)');
});

test('till://verb/{name} returns the whole description and the input schema', () => {
  const long = ACTIONS.find((a) => fullDescription(a).length > DESCRIPTION_BUDGET);
  assert.ok(long);
  const res = readVerbResource(`till://verb/${long.name}`);
  assert.ok(res);
  assert.equal(res.mimeType, 'application/json');
  const body = JSON.parse(res.text);
  assert.equal(body.name, long.name);
  assert.equal(body.description, fullDescription(long));
  assert.deepEqual(body.inputSchema, /** @type {any} */ (toolFor(long)).inputSchema, 'the schema as tools/list advertises it');
  assert.equal(readVerbResource('till://workspace/x/brief'), undefined, 'another resource is not a verb');
  assert.throws(() => readVerbResource('till://verb/no_such_verb'), /unknown_resource/);
});
