// @ts-nocheck
/**
 * D234 W2 review findings (coordinator, 24.11.2026): the W2 inputs that move what a Serie bills are governed like
 * the other money changes. 1. A pause with `resumeOn` schedules a resume, so it drafts under the dial the resume
 * has (`issue`), and a rule may not carry it. 2. Withdrawing a pending change, a dated change, and the index
 * clause draft under `issue` like the other template changes. A plain pause and a notes edit stay free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { dialCapabilityForCall } from '../../dist/core/agent/dialMap.js';
import { notAutomatableInput } from '../../dist/core/automation/denylist.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';

const sid = { workspaceId: 'ws', scheduleId: 'rsched_1' };

test('a pause with resumeOn is governed like a resume; a plain pause stays free', () => {
  assert.equal(dialCapabilityForCall('pause_recurring_schedule', { ...sid, resumeOn: '2026-10-01' }), 'issue');
  assert.equal(dialCapabilityForCall('resume_recurring_schedule', sid), 'issue');
  assert.equal(dialCapabilityForCall('pause_recurring_schedule', sid), undefined);
});

test('a caller who may pause a Serie may resume it: A24 asks the same right of both', () => {
  // So a resume day set on an already paused Serie never reaches past what the caller could do directly; the
  // agent seat is held back by the dial above, and a rule by the input denylist below.
  assert.equal(CAPABILITY_FOR_ACTION.pause_recurring_schedule, 'issue');
  assert.equal(CAPABILITY_FOR_ACTION.resume_recurring_schedule, 'issue');
  assert.equal(CAPABILITY_FOR_ACTION.skip_recurring_period, 'issue');
});

test('a rule may pause a Serie but never with a resume day', () => {
  assert.deepEqual(notAutomatableInput('pause_recurring_schedule', { ...sid, resumeOn: '2026-10-01' }), { field: 'resumeOn', value: '2026-10-01' });
  assert.equal(notAutomatableInput('pause_recurring_schedule', sid), undefined);
  assert.equal(notAutomatableInput('pause_recurring_schedule', { ...sid, resumeOn: null }), undefined);
  // The existing value denial is unchanged.
  assert.deepEqual(notAutomatableInput('checklist_start', { templateId: 'year_close' }), { field: 'templateId', value: 'year_close' });
  assert.equal(notAutomatableInput('checklist_start', { templateId: 'mwst_period' }), undefined);
});

test('withdrawing or dating a change, the index clause and the W2 shape keys draft under issue', () => {
  const update = (extra, patch = {}) => dialCapabilityForCall('update_recurring_schedule', { ...sid, patch, ...extra });
  assert.equal(update({ cancelPendingChange: true }), 'issue');
  assert.equal(update({ effectiveFrom: '2027-01-01' }, { notes: 'ab Januar' }), 'issue');
  assert.equal(update({ nextOnly: [] }), 'issue');
  assert.equal(update({ confirmIndex: {} }), 'issue');
  assert.equal(update({ introductory: { periods: 3, lines: [] } }), 'issue');
  for (const key of ['indexation', 'indexDate', 'indexPercentBp', 'indexBothWays', 'billingTiming', 'intervalCount', 'monthlyRule']) {
    assert.equal(update({}, { [key]: 'x' }), 'issue', key);
  }
  assert.equal(update({}, { notes: 'nur eine Notiz' }), undefined, 'a note decides no invoice');
  assert.equal(update({ cancelPendingChange: false }, { name: 'Neu' }), undefined);
});

test('skipping a period drafts under issue', () => {
  assert.equal(dialCapabilityForCall('skip_recurring_period', { ...sid, period: '2026-08-01', reason: 'Ferien' }), 'issue');
});
