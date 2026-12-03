// @ts-nocheck
/**
 * D234 W3, A12 US-A12.16 (ser-duplicate, ser-delete): `duplicate_recurring_schedule` copies name, positions, cadence
 * and terms to a NEW active Serie for the contact named, fresh (counter 0, no end), auto-issue always off;
 * `delete_recurring_schedule` removes a Serie with no run row and refuses one that ran (`invalid_state`, wayOut
 * `end_recurring_schedule`). Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, tick } from './w2-support.mjs';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';

test('a duplicate copies positions, cadence and terms for another customer, fresh and without auto-issue', () => {
  const w = world('dd1');
  const other = call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'customer', name: 'Bäckerei Sonnenberg', idempotencyKey: 'dd1-c2' });
  const s = serie(w, { name: 'Gartenpflege', interval: 'quarterly', dueDays: 20, autoIssue: true, endDate: '2027-12-31', billingTiming: 'arrears' });
  tick(w, '2026-07-16');
  const copy = call(w.deps, 'duplicate_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, contactId: other.contact.id, idempotencyKey: 'dd1-dup' });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  const c = copy.schedule;
  assert.notEqual(c.id, s.id);
  assert.deepEqual(
    [c.name, c.contactId, c.interval, c.dueDays, c.billingTiming, c.autoIssue, c.endDate, c.occurrencesDone, c.status, c.anchorDate],
    ['Gartenpflege', other.contact.id, 'quarterly', 20, 'arrears', false, null, 0, 'active', '2026-08-01'],
  );
  assert.deepEqual(c.lines, s.lines);
  assert.equal(copy.duplicatedFrom, s.id);
  const again = call(w.deps, 'duplicate_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, contactId: other.contact.id, idempotencyKey: 'dd1-dup' });
  assert.equal(again.schedule.id, c.id, 'the key replays the same copy');
});

test('delete removes a Serie that never ran; one with a run refuses and points to end', () => {
  const w = world('dd2');
  const never = serie(w, { anchorDate: '2026-09-01' });
  const ran = serie(w, { anchorDate: '2026-07-01' });
  tick(w, '2026-07-16');
  const del = call(w.deps, 'delete_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: never.id, idempotencyKey: 'dd2-del' });
  assert.equal(del.ok, true, JSON.stringify(del));
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM recurring_schedule WHERE id = ?').get(never.id).n, 0);
  const refused = call(w.deps, 'delete_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: ran.id, idempotencyKey: 'dd2-del2' });
  assert.deepEqual([refused.error, refused.reason, refused.wayOut], ['invalid_state', 'has_runs', 'end_recurring_schedule']);
  assert.equal(call(w.deps, 'delete_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: never.id, idempotencyKey: 'dd2-del' }).deleted, true, 'the replay answers the delete');
  assert.equal(call(w.deps, 'delete_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: never.id, idempotencyKey: 'dd2-del3' }).error, 'not_found');
});

test('a rule may not duplicate a Serie (the automation denylist, as create)', () => {
  assert.equal(isNotAutomatable('duplicate_recurring_schedule'), true);
  assert.equal(isNotAutomatable('create_recurring_schedule'), true);
});
