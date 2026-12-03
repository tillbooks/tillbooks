// @ts-check
/**
 * D213 (R11 of the MCP-first audit): one refusal shape on both doors. `retryable` on every refusal, `fix`
 * where TILL knows one, and `approveAt` only when the call names a Vorschlag.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { RETRYABLE_REFUSALS, shapeRefusal } from '../../dist/api/refusal-shape.js';

test('a success passes through unchanged', () => {
  const ok = { ok: true, drafted: true, actionId: 'a1' };
  assert.equal(shapeRefusal({}, /** @type {any} */ (ok)), ok);
});

test('retryable is true only for the codes whose same call may succeed later', () => {
  for (const code of RETRYABLE_REFUSALS) assert.equal(shapeRefusal({}, /** @type {any} */ ({ ok: false, error: code })).retryable, true, code);
  for (const code of ['permission_denied', 'invalid_input', 'stale_review', 'unknown_action']) {
    assert.equal(shapeRefusal({}, /** @type {any} */ ({ ok: false, error: code })).retryable, false, code);
  }
});

test('ownerCanGrant becomes fix.setting and fix.value; its own fields stay', () => {
  const out = /** @type {any} */ (shapeRefusal({}, /** @type {any} */ ({ ok: false, error: 'agent_not_granted', ownerCanGrant: { setting: 'agent.x', value: 'on' } })));
  assert.deepEqual(out.fix, { setting: 'agent.x', value: 'on' });
  assert.deepEqual(out.ownerCanGrant, { setting: 'agent.x', value: 'on' }, 'nothing is removed');
});

test('approveAt stays only when the call names a Vorschlag; otherwise it moves to fix.where', () => {
  const refusal = { ok: false, error: 'permission_denied', approveAt: { surface: 'vorschlaege' } };
  const deciding = /** @type {any} */ (shapeRefusal({ actionId: 'a1' }, /** @type {any} */ ({ ...refusal })));
  assert.deepEqual(deciding.approveAt, refusal.approveAt);
  assert.deepEqual(deciding.fix.approveAt, refusal.approveAt);
  const dialling = /** @type {any} */ (shapeRefusal({ capability: 'post', level: 'auto' }, /** @type {any} */ ({ ...refusal })));
  assert.equal(dialling.approveAt, undefined, 'no Vorschlag waits, so no pointer to one');
  assert.deepEqual(dialling.fix.where, refusal.approveAt);
});

test('a refusal with nothing to fix carries no fix', () => {
  const out = /** @type {any} */ (shapeRefusal({}, /** @type {any} */ ({ ok: false, error: 'invalid_input', field: 'x' })));
  assert.equal(out.fix, undefined);
  assert.equal(out.field, 'x');
});
