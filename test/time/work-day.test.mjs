// @ts-nocheck
/**
 * D239 pj-te-timezone: the work day of an instant is the Swiss calendar day (`time.zone = Europe/Zurich`), and the
 * UTC bounds of a Swiss day and month are DST-correct. Pure helper test, no book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { dayInZone, dayStartInZone, nextMonthStart, nextCalendarDay } from '../../dist/core/time/day.js';

test('00:30 in Zurich on 1 December is December, not November (UTC 23:30)', () => {
  assert.equal(dayInZone('Europe/Zurich', '2026-11-30T23:30:00.000Z'), '2026-12-01');
  assert.equal(dayInZone('UTC', '2026-11-30T23:30:00.000Z'), '2026-11-30');
});

test('summer time: 00:30 in Zurich on 1 July is UTC 22:30 the day before', () => {
  assert.equal(dayInZone('Europe/Zurich', '2026-06-30T22:30:00.000Z'), '2026-07-01');
  assert.equal(dayInZone('Europe/Zurich', '2026-06-30T21:59:59.000Z'), '2026-06-30');
});

test('a Swiss day starts at its local midnight, in winter and summer', () => {
  assert.equal(dayStartInZone('Europe/Zurich', '2026-12-01'), '2026-11-30T23:00:00.000Z');
  assert.equal(dayStartInZone('Europe/Zurich', '2026-07-01'), '2026-06-30T22:00:00.000Z');
  assert.equal(dayStartInZone('UTC', '2026-07-01'), '2026-07-01T00:00:00.000Z');
  // The DST change days themselves.
  assert.equal(dayStartInZone('Europe/Zurich', '2026-03-29'), '2026-03-28T23:00:00.000Z');
  assert.equal(dayStartInZone('Europe/Zurich', '2026-10-25'), '2026-10-24T22:00:00.000Z');
});

test('a bare day passes through, and the calendar steps cross month and year ends', () => {
  assert.equal(dayInZone('Europe/Zurich', '2026-12-01'), '2026-12-01');
  assert.equal(nextCalendarDay('2026-12-31'), '2027-01-01');
  assert.equal(nextMonthStart('2026-12'), '2027-01-01');
  assert.equal(nextMonthStart('2026-02'), '2026-03-01');
});
