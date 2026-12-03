// @ts-nocheck
/**
 * D234 W4, A12 US-A12.24 (life-notice, life-renew, life-end-reason): a notice period, a minimum term and a renewal
 * term on a Serie are SHOWN (the term running today, the last day to give notice) and REMINDED (a Pendenz within
 * `recurring.ending_soon_days`), never enforced: an end before the term asks `needs_confirmation` and `confirm` ends
 * it (OR Art. 404). The end reason is optional unless `recurring.end_reason_required`. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, setSetting } from './w2-support.mjs';
import { wiredContext } from '../../dist/api/registry.js';
import { currentTermEnd, contractView } from '../../dist/core/recurring/contract.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';

test('the term rolls on by the renewal; the last notice day is the term end minus the notice days', () => {
  const terms = { noticeDays: 90, minimumTermEnd: '2026-12-31', renewalMonths: 12 };
  assert.equal(currentTermEnd(terms, '2026-11-24'), '2026-12-31');
  assert.equal(currentTermEnd(terms, '2027-01-01'), '2027-12-31');
  assert.deepEqual(contractView(terms, '2026-11-24'), { ...terms, termEnd: '2026-12-31', lastNoticeDay: '2026-10-02' });
  assert.equal(currentTermEnd({ ...terms, renewalMonths: null }, '2027-06-01'), '2026-12-31', 'without a renewal the term stays');
  assert.equal(contractView({ noticeDays: null, minimumTermEnd: null, renewalMonths: null }, '2026-11-24').termEnd, null);
});

test('create and update take the terms (validated); get answers the term and the notice day', () => {
  const w = world('ct1');
  const bad = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 30000 }],
    interval: 'monthly',
    anchorDate: '2026-08-01',
    noticeDays: -1,
    idempotencyKey: 'ct1-bad',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.field, 'noticeDays');
  const s = serie(w, { anchorDate: '2026-08-01', noticeDays: 30, minimumTermEnd: '2027-07-31', renewalMonths: 12 });
  assert.deepEqual([s.noticeDays, s.minimumTermEnd, s.renewalMonths], [30, '2027-07-31', 12]);
  const got = call(w.deps, 'get_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(got.contract.termEnd, '2027-07-31');
  assert.equal(got.contract.lastNoticeDay, '2027-07-01');
  const upd = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { renewalMonths: null } });
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.schedule.renewalMonths, null);
  assert.equal(upd.schedule.noticeDays, 30, 'a member not named stays');
  assert.equal(call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { minimumTermEnd: '31.07.2027' } }).field, 'minimumTermEnd');
});

test('an end before the term asks, never refuses; confirm ends it and records the reason', () => {
  const w = world('ct2');
  const s = serie(w, { anchorDate: '2026-08-01', minimumTermEnd: '2027-07-31' });
  const asked = call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, reason: 'price' });
  assert.equal(asked.ok, false);
  assert.equal(asked.error, 'needs_confirmation');
  assert.equal(asked.termEnd, '2027-07-31');
  const ended = call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, reason: 'price', confirm: true });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  assert.equal(ended.schedule.status, 'ended');
  assert.equal(ended.schedule.endReason, 'price');
  const again = call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(again.ok, true, 'a replayed end settles to the same answer');
  assert.equal(again.schedule.endReason, 'price');
});

test('without a term an end is as before; under recurring.end_reason_required a reason is needed', () => {
  const w = world('ct3');
  const a = serie(w, { anchorDate: '2026-08-01' });
  assert.equal(call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: a.id }).ok, true);
  setSetting(w, 'recurring.end_reason_required', 'on');
  const b = serie(w, { anchorDate: '2026-08-01' });
  const refused = call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: b.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.field, 'reason');
  const free = call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: b.id, reason: 'Firma aufgelöst' });
  assert.equal(free.ok, true);
  assert.equal(free.schedule.endReason, 'Firma aufgelöst');
});

test('the last notice day shows as a Pendenz within the days ahead, and re-arms with the next term', () => {
  const w = world('ct4');
  const s = serie(w, { anchorDate: '2026-08-01', noticeDays: 30, minimumTermEnd: '2026-08-20', renewalMonths: 12 });
  const at = (day) =>
    recurringAttentionProvider
      .list(wiredContext({ ...w.deps, clock: { now: () => `${day}T09:00:00.000Z` } }, w.workspaceId), { limit: 50 })
      .filter((i) => i.reasonCode === 'notice_due');
  assert.deepEqual(at('2026-06-01'), [], 'beyond the days ahead, nothing yet');
  assert.deepEqual(at('2026-07-16').map((i) => [i.titleKey, i.titleParams.date, i.entityId]), [['attention.item.recurringNoticeDue.title', '2026-07-21', `${s.id}:2026-07-21:notice`]]);
  // Past this term's notice day the renewal rolls the term on: the next notice day is a year later, outside 30 days.
  assert.deepEqual(at('2026-08-25'), []);
  assert.deepEqual(at('2027-07-10').map((i) => i.titleParams.date), ['2027-07-21'], 'the next term re-arms it');
});
