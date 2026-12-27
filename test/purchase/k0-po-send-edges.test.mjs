// @ts-nocheck
/**
 * K0 critic H2 and L1 (G24 K0 `fix-po-edges`).
 *
 * H2: listing `closed -> sent` in the shared PO transition table (it is `po_reopen`'s edge, behind
 * `purchasing.allow_reopen`, a reason and the open-quantity check) let `po_send` reopen a closed order, because the
 * send admitted any source the table allowed. The send now admits only its own sources (`draft`, and `received` as
 * before K0); a closed or cancelled order answers `invalid_transition` and nothing moves.
 *
 * L1: the one PO status helper refuses an edge the table does not list (`edge_not_allowed`) and writes nothing. No
 * caller reaches it with such an edge today (each pre-checks its own source), so this is the direct proof.
 *
 * Synthetic by construction: the conformance fixture's invented supplier and item.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { tryMovePoStatus } from '../../dist/core/purchase/poStatusWrite.js';
import { fixture, SCENARIOS } from '../api/conformance-contract.mjs';

const rowOf = (fx, poId) => fx.deps.store.db.prepare('SELECT status, sent_at, updated_at FROM purchase_order WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, poId);
const send = (fx, poId, key) => getAction('po_send').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, poId, idempotencyKey: key });

test('H2: po_send on a closed order is invalid_transition, and the order stays closed with its send stamp', () => {
  const fx = fixture();
  const { poId } = SCENARIOS.po_close_short(fx);
  fx.call('po_close_short', { poId, idempotencyKey: 'k0h2-close' });
  const before = rowOf(fx, poId);
  assert.equal(before.status, 'closed');
  const res = send(fx, poId, 'k0h2-send');
  assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
  assert.equal(res.error, 'invalid_transition');
  assert.equal(res.from, 'closed');
  assert.deepEqual({ ...rowOf(fx, poId) }, { ...before }, 'nothing written');
});

test('H2: po_send on a cancelled order is invalid_transition', () => {
  const fx = fixture();
  const { poId } = SCENARIOS.po_cancel(fx);
  fx.call('po_cancel', { poId, reason: 'falsch bestellt', idempotencyKey: 'k0h2-cx' });
  assert.equal(rowOf(fx, poId).status, 'cancelled');
  const res = send(fx, poId, 'k0h2-send-cx');
  assert.equal(res.error, 'invalid_transition', JSON.stringify(res).slice(0, 200));
  assert.equal(rowOf(fx, poId).status, 'cancelled');
});

test('H2 control: po_send still sends a draft', () => {
  const fx = fixture();
  const input = SCENARIOS.po_send(fx);
  const res = send(fx, input.poId, 'k0h2-draft');
  assert.equal(res.ok, true, JSON.stringify(res).slice(0, 200));
  assert.equal(rowOf(fx, input.poId).status, 'sent');
});

test('L1: the PO status helper refuses an edge outside the table (cancelled -> sent) and writes nothing', () => {
  const fx = fixture();
  const { poId } = SCENARIOS.po_cancel(fx);
  fx.call('po_cancel', { poId, reason: 'doppelt', idempotencyKey: 'k0l1-cx' });
  const before = rowOf(fx, poId);
  const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids });
  assert.deepEqual(tryMovePoStatus(ctx, { poId, from: 'cancelled', to: 'sent' }), { moved: false, why: 'edge_not_allowed' });
  assert.deepEqual({ ...rowOf(fx, poId) }, { ...before });
  // And a listed edge from a status the row no longer carries is `status_changed`, nothing written.
  assert.deepEqual(tryMovePoStatus(ctx, { poId, from: 'draft', to: 'sent' }), { moved: false, why: 'status_changed' });
  assert.deepEqual({ ...rowOf(fx, poId) }, { ...before });
});
