/**
 * A provision of a sealed year is released in the running one (benchmark row prov-release-late, 23.12.2026). Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';

test('the release and its undo are booked in the open year; in the sealed one both are refused and nothing moves there', () => {
  const b = book({ at: '2027-02-15' });
  b.post('2026-03-10', '1020', '3200', 10000);
  const { provision } = b.must('provision_create', { reason: 'garantie', periodEnd: '2026-12-31', amountMinor: c(3000), provisionAccount: '2330', expenseAccount: '6500', description: 'Garantiefälle' });
  b.must('provision_post', { provisionId: provision.id });
  b.must('close_year', { year: '2026' });
  const year = () => JSON.stringify(b.must('trial_balance', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }));
  const sealed = year();

  const release = { provisionId: provision.id, amountMinor: c(2000), targetAccount: b.acc('6500') };
  assert.equal(b.call('provision_release', { ...release, date: '2026-12-31' }).error, 'period_locked');
  assert.equal(b.call('provision_release', { ...release, amountMinor: c(3000) + 1, date: '2027-02-10' }).ok, false, 'never more than is open');
  const released = b.must('provision_release', { ...release, date: '2027-02-10' });
  assert.equal(released.openBalanceMinor, c(1000));
  b.must('provision_release_reverse', { releaseId: released.releaseId });
  assert.equal(b.must('provision_get', { provisionId: provision.id }).provision.openBalanceMinor, c(3000));
  assert.equal(b.call('provision_reverse', { provisionId: provision.id }).error, 'period_locked');
  assert.equal(year(), sealed);
});
