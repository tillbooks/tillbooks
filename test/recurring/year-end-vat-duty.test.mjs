// @ts-nocheck
/**
 * US-A12.37 where the MWST duty ends inside a period: the run bills no such period, so its share of December was in no list of
 * the year end. Invented figures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';

/** A monthly Serie in arrears from 15 December 2026, in a company that leaves the MWST on 1 January 2027; its run failed. */
function leaving() {
  const b = book({ at: '2026-11-20' });
  b.must('vat_seed_defaults');
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' });
  b.must('settings_set', { key: 'recurring.year_end_accrual', value: 'propose', reason: 'Test' });
  b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test' });
  const contactId = b.must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact.id;
  const { schedule } = b.must('create_recurring_schedule', { contactId, lines: [{ description: 'Pflege', unitPriceMinor: c(400), taxCode: 'UST81' }], interval: 'monthly', billingTiming: 'arrears', anchorDate: '2026-12-15', autoIssue: true });
  b.goTo('2027-01-20');
  b.must('vat_configure', { method: 'none', timing: 'soll', registered: false, methodChange: { validFrom: '2027-01-01' } });
  assert.equal(b.must('run_due_recurring').results[0].error, 'vat_change_in_period');
  const at = (closingDate) => {
    const { proposals, skipped } = b.must('recurring_year_end_accruals', { closingDate });
    return [proposals.length, skipped];
  };
  return { b, schedule, at };
}

test('a period over the end of the MWST duty is named at the year end, and only at the one it runs over', () => {
  const { schedule, at } = leaving();
  assert.deepEqual(at('2026-12-31'), [0, [{ source: 'serie', id: schedule.id, periodKey: '2026-12-15', reason: 'vat_change_in_period' }]]);
  assert.deepEqual(at('2027-01-13')[1].map((s) => s.reason), ['vat_change_in_period'], 'the day before its last');
  assert.deepEqual(at('2027-01-14'), [1, []], 'finished by then: proposed whole, and not named beside it');
  assert.deepEqual(at('2027-01-15'), [1, []]);
});

const CLOSE = '2026-12-31';
const skip = ({ b, schedule }) => b.must('skip_recurring_period', { scheduleId: schedule.id, period: '2026-12-15', reason: 'von Hand verrechnet' });
const withoutVat = ({ b, schedule }) => b.must('update_recurring_schedule', { scheduleId: schedule.id, patch: { lines: [{ description: 'Pflege', unitPriceMinor: c(400), taxCode: 'none' }] } });

test('once the period is skipped, it is named no more, before the next run and after it', () => {
  const x = leaving();
  skip(x);
  assert.deepEqual(x.at(CLOSE), [0, []]);
  x.b.must('run_due_recurring');
  assert.deepEqual(x.at(CLOSE), [0, []]);
  const paused = leaving();
  paused.b.must('pause_recurring_schedule', { scheduleId: paused.schedule.id });
  assert.equal(paused.at(CLOSE)[1].length, 1, 'a pause bills nothing');
  skip(paused);
  assert.deepEqual(paused.at(CLOSE), [0, []]);
});

test('once the period is billed or drafted, its invoice speaks and nothing stands beside it', () => {
  const billed = leaving();
  withoutVat(billed);
  assert.equal(billed.b.must('run_due_recurring').results[0].outcome, 'issued');
  assert.deepEqual(billed.at(CLOSE), [1, []]);
  // The run could make the invoice and not issue it: no payment part.
  const drafted = leaving();
  drafted.b.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'refuse', reason: 'Test' });
  withoutVat(drafted);
  assert.equal(drafted.b.must('run_due_recurring').results[0].outcome, 'failed');
  const [, skipped] = drafted.at(CLOSE);
  assert.deepEqual(skipped.filter((s) => s.reason === 'vat_change_in_period'), []);
});

test('a Serie that ended bills nothing any more and names nothing', () => {
  const x = leaving();
  x.b.must('end_recurring_schedule', { scheduleId: x.schedule.id });
  assert.deepEqual(x.at(CLOSE), [0, []]);
});

test('only the period that runs over the date is named, and only for the newest refusal', () => {
  const { b, schedule, at } = leaving();
  assert.deepEqual(at('2026-12-14'), [0, []], 'it starts the day after');
  const log = b.db.prepare('SELECT * FROM recurring_run_log WHERE schedule_id = ?').get(schedule.id);
  const later = { ...log, id: 'rlog_later', error: 'needs_qr_iban' };
  const names = Object.keys(later);
  b.db.prepare(`INSERT INTO recurring_run_log (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(later));
  assert.deepEqual(at(CLOSE), [0, []], 'refused for another reason since');
});
