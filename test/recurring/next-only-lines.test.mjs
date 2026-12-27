// @ts-nocheck
/**
 * D234 W2, A12 US-A12.10 (row use-oneoff): one-off lines ride the next BILLED period only. A discarded period
 * leaves them waiting; a catch-up puts them on the first drafted period only; a registered book refuses a one-off
 * line without a VAT code (US-A12.5). Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, tick, settled, linesOf } from './w2-support.mjs';

/** How many one-off lines are free, and the drafts the others went with. */
const waits = (w, s) => {
  const { schedule } = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  return [schedule.nextOnly.length, schedule.nextOnlyInDraft.map((d) => d.documentId)];
};

const oneOff = [{ description: 'Einrichtung', unitPriceMinor: 15000, taxCode: 'UST81' }];

test('the lines bill once, on the first drafted period of a catch-up', () => {
  const w = world('no1');
  const s = serie(w, { anchorDate: '2026-07-01' });
  const upd = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, nextOnly: oneOff });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.schedule.nextOnly.length, 1);
  tick(w, '2026-09-16'); // July, August, September
  const rows = settled(w, s.id);
  assert.deepEqual(rows.map((r) => linesOf(w, r.document_id).length), [2, 1, 1]);
  assert.equal(linesOf(w, rows[0].document_id)[1].description, 'Einrichtung', 'no period words on a one-off line');
  assert.equal(linesOf(w, rows[0].document_id)[1].supply_date, '2026-07-01');
  assert.equal(JSON.parse(rows[0].note).nextOnlyLines, 1, 'the run row records what it consumed');
  assert.deepEqual(waits(w, s), [0, [rows[0].document_id]], 'none is free, and the draft that carries it is named');
});

test('a discarded period leaves them waiting for the next billed one', () => {
  const w = world('no2');
  const s = serie(w, { anchorDate: '2026-07-01', autoIssue: true });
  call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, nextOnly: oneOff });
  // July is locked, so the auto-issue keeps its draft open; a person cancels it, and the period is discarded.
  assert.equal(call(w.deps, 'close_month', { workspaceId: w.workspaceId, period: '2026-07', idempotencyKey: 'no2-close' }).ok, true);
  const first = tick(w, '2026-07-16');
  assert.notEqual(first.results[0].outcome, 'drafted');
  const documentId = first.results[0].documentId;
  assert.ok(documentId, JSON.stringify(first));
  assert.equal(call(w.deps, 'transition_document', { workspaceId: w.workspaceId, documentId, to: 'cancelled', idempotencyKey: 'no2-cancel' }).ok, true);
  assert.equal(call(w.deps, 'reopen_month', { workspaceId: w.workspaceId, period: '2026-07', idempotencyKey: 'no2-open' }).ok, true);
  assert.equal(tick(w, '2026-07-16').results[0].outcome, 'discarded');
  assert.deepEqual(waits(w, s), [1, []], 'still waiting');
  w.deps.store.db.prepare('UPDATE recurring_schedule SET auto_issue = 0 WHERE id = ?').run(s.id);
  const august = tick(w, '2026-08-16');
  assert.equal(linesOf(w, august.results[0].documentId).length, 2, 'August carries them');
  assert.deepEqual(waits(w, s), [0, [august.results[0].documentId]]);
});

test('an empty list clears them; a registered book refuses a one-off line without a code', () => {
  const w = world('no3', { registered: true });
  const s = serie(w, { anchorDate: '2026-07-01' });
  const bad = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, nextOnly: [{ description: 'Extra', unitPriceMinor: 100 }] });
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.field, 'nextOnly[1].taxCode');
  call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, nextOnly: oneOff });
  const cleared = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: {}, nextOnly: [] });
  assert.deepEqual(cleared.schedule.nextOnly, []);
});
