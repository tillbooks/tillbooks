// @ts-nocheck
/**
 * D234 W4, A12 US-A12.23 (chg-history): `get_recurring_schedule.history` answers who changed a Serie, what kind of
 * change and when, oldest first, from the audit chain (A03); the tick's own acts (a pending change applied) name the
 * tick's actor. Tenant-scoped: another workspace's rows never show. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, tick } from './w2-support.mjs';

test('the history lists the creation, an edit, a planned change, a pause, a resume and the end, in order', () => {
  const w = world('ch1');
  const s = serie(w, { name: 'Gartenpflege', anchorDate: '2026-09-01' });
  const fresh = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.deepEqual(fresh.history.map((h) => h.action), ['recurring_schedule_created'], 'a never-edited Serie shows its creation only');
  assert.equal(typeof fresh.history[0].at, 'string');

  assert.equal(call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { dueDays: 20 } }).ok, true);
  const planned = call(w.deps, 'update_recurring_schedule', {
    workspaceId: w.workspaceId,
    scheduleId: s.id,
    patch: { lines: [{ description: 'Gartenpflege', quantityMilli: 1000, unitPriceMinor: 45000, taxCode: s.lines[0].taxCode }] },
    effectiveFrom: '2027-01-01',
  });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(call(w.deps, 'pause_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).ok, true);
  assert.equal(call(w.deps, 'pause_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).ok, true, 'a replayed pause');
  assert.equal(call(w.deps, 'resume_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).ok, true);
  assert.equal(call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).ok, true);

  const got = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.deepEqual(
    got.history.map((h) => h.action),
    [
      'recurring_schedule_created',
      'recurring_schedule_updated',
      // The seat of these tests is the agent's: a new price with nobody asked leaves its mark.
      'recurring_agent_alone',
      'recurring_change_planned',
      'recurring_schedule_paused',
      'recurring_schedule_resumed',
      'recurring_schedule_ended',
    ],
    'a replayed pause writes no second row',
  );
  for (const h of got.history) assert.ok(h.actor === null || typeof h.actor === 'string');
});

test('a change the tick applies is in the history; another workspace sees none of it', () => {
  const w = world('ch2');
  const s = serie(w, { anchorDate: '2026-07-01' });
  call(w.deps, 'update_recurring_schedule', {
    workspaceId: w.workspaceId,
    scheduleId: s.id,
    patch: { lines: [{ description: 'Neu', quantityMilli: 1000, unitPriceMinor: 50000, taxCode: s.lines[0].taxCode }] },
    effectiveFrom: '2026-08-01',
  });
  tick(w, '2026-08-16');
  const got = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.ok(got.history.some((h) => h.action === 'recurring_pending_change_applied'), JSON.stringify(got.history));

  const other = world('ch2b');
  const foreign = call(other.deps, 'get_recurring_schedule', { workspaceId: other.workspaceId, scheduleId: s.id });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error, 'not_found');
});
