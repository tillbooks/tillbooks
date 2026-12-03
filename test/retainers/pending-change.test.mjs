// @ts-nocheck
/**
 * D234 W1, B04 US-B04.18 (row ret-from-date): a fee or hours change from a set period, ONE pending change per
 * Mandat. Every period from the key on bills at it; an earlier period billed late keeps its own terms; the
 * change becomes the record's terms once reached. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, mandat, linesOf } from './w0-support.mjs';

test('a step-up from September bills from September; July and August keep the old fee', () => {
  const w = w0World({ tag: 'pc1' });
  const id = mandat(w);
  const set = w.call('retainer_update', { retainerId: id, effectiveFrom: '2026-09', patch: { feeRappen: 300000, includedMinutes: 90 }, idempotencyKey: 'pc1-set' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(set.retainer.pendingChange, { effectiveFrom: '2026-09', feeRappen: 300000, includedMinutes: 90 });
  assert.equal(set.retainer.feeRappen, 250000, 'the record keeps its terms until then');
  w.state.t = '2026-10-05T09:00:00.000Z';
  const run = w.call('retainer_run_due', {});
  assert.deepEqual(run.generated.map((g) => g.periodKey), ['2026-06', '2026-07', '2026-08', '2026-09']);
  const fees = run.generated.map((g) => linesOf(w, g.invoiceId)[0].unit_price_minor);
  assert.deepEqual(fees, [250000, 250000, 250000, 300000]);
  const after = w.call('retainer_list', {}).retainers.find((r) => r.id === id);
  assert.equal(after.feeRappen, 300000, 'reached: the change is the record');
  assert.equal(after.includedMinutes, 90);
  assert.equal(after.pendingChange, null);
});

test('one pending change, never a list; a key before the running period or a bad patch refuses', () => {
  const w = w0World({ tag: 'pc2' });
  const id = mandat(w);
  assert.equal(w.call('retainer_update', { retainerId: id, effectiveFrom: '2027-01', patch: { feeRappen: 260000 }, idempotencyKey: 'pc2-a' }).ok, true);
  const second = w.call('retainer_update', { retainerId: id, effectiveFrom: '2027-02', patch: { feeRappen: 270000 }, idempotencyKey: 'pc2-b' });
  assert.equal(second.error, 'invalid_state');
  const w2 = w0World({ tag: 'pc2b' });
  const id2 = mandat(w2);
  const early = w2.call('retainer_update', { retainerId: id2, effectiveFrom: '2026-06', patch: { feeRappen: 260000 }, idempotencyKey: 'pc2-c' });
  assert.equal(early.error, 'invalid_period_key');
  const malformed = w2.call('retainer_update', { retainerId: id2, effectiveFrom: '2026-Q3', patch: { feeRappen: 260000 }, idempotencyKey: 'pc2-d' });
  assert.equal(malformed.error, 'invalid_period_key');
  const other = w2.call('retainer_update', { retainerId: id2, effectiveFrom: '2026-09', patch: { rollover: true }, idempotencyKey: 'pc2-e' });
  assert.equal(other.error, 'invalid_input');
  assert.equal(other.field, 'patch');
});
