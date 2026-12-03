// @ts-nocheck
/**
 * D234 W1, B04 US-B04.17 (rows ret-period-more, ret-half-hours): half-yearly and yearly Mandate, and included
 * time in minutes (`includedHours` a read alias). A yearly Mandat bills once a year; 450 included minutes
 * cover 7 h 30 min exactly; a malformed key refuses. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { isPeriodKey, periodKeyOf, periodStart, periodEndExclusive, nextPeriodKey } from '../../dist/core/retainers/index.js';
import { w0World, mandat, approvedEntry, linesOf } from './w0-support.mjs';

test('the period math of half years and years', () => {
  assert.equal(periodKeyOf('half_yearly', '2026-06-30'), '2026-H1');
  assert.equal(periodKeyOf('half_yearly', '2026-07-01'), '2026-H2');
  assert.equal(periodStart('half_yearly', '2026-H2'), '2026-07-01');
  assert.equal(periodEndExclusive('half_yearly', '2026-H2'), '2027-01-01');
  assert.equal(nextPeriodKey('half_yearly', '2026-H2'), '2027-H1');
  assert.equal(periodKeyOf('yearly', '2026-11-24'), '2026');
  assert.equal(periodEndExclusive('yearly', '2026'), '2027-01-01');
  assert.equal(nextPeriodKey('yearly', '2026'), '2027');
  assert.equal(periodEndExclusive('quarterly', '2026-Q4'), '2027-01-01', 'quarters unchanged');
  assert.equal(periodEndExclusive('monthly', '2026-12'), '2027-01-01', 'months unchanged');
  assert.equal(isPeriodKey('half_yearly', '2026-H3'), false);
  assert.equal(isPeriodKey('yearly', '2026-01'), false);
});

test('a yearly Mandat bills once a year, with its year on the line', () => {
  const w = w0World({ tag: 'pm1', at: '2027-01-05T09:00:00.000Z' });
  const id = mandat(w, { period: 'yearly', startsOn: '2026-01-01', feeRappen: 480000 });
  const run = w.call('retainer_run_due', {});
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.deepEqual(run.generated.map((g) => g.periodKey), ['2026']);
  assert.equal(linesOf(w, run.generated[0].invoiceId)[0].description, 'Pauschale 2026');
  assert.equal(linesOf(w, run.generated[0].invoiceId)[0].supply_date, '2026-12-31');
  assert.equal(w.call('retainer_run_due', {}).generated.length, 0, 'once');
  const bad = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-12', idempotencyKey: 'pm1-bad' });
  assert.equal(bad.error, 'invalid_period_key');
});

test('a half-yearly Mandat reads "1. Halbjahr 2026"', () => {
  const w = w0World({ tag: 'pm2' });
  const id = mandat(w, { period: 'half_yearly', startsOn: '2026-01-01' });
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-H1', idempotencyKey: 'pm2-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(linesOf(w, g.invoiceId)[0].description, 'Pauschale 1. Halbjahr 2026');
});

test('450 included minutes cover 7 h 30 min exactly; includedHours reads 7.5', () => {
  const w = w0World({ tag: 'pm3' });
  const id = mandat(w, { includedHours: undefined, includedMinutes: 450 });
  const listed = w.call('retainer_list', {}).retainers.find((r) => r.id === id);
  assert.equal(listed.includedMinutes, 450);
  assert.equal(listed.includedHours, 7.5);
  approvedEntry(w, 450, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'pm3-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(linesOf(w, g.invoiceId).length, 1, 'all covered, no over-cap line');
  const neg = w.call('retainer_update', { retainerId: id, patch: { includedMinutes: -15 }, idempotencyKey: 'pm3-neg' });
  assert.equal(neg.error, 'invalid_hours');
  assert.equal(neg.field, 'includedMinutes');
});

test('451 minutes of work against 450 included bills one minute over the cap', () => {
  const w = w0World({ tag: 'pm4' });
  const id = mandat(w, { includedMinutes: 450 });
  approvedEntry(w, 451, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'pm4-g' });
  assert.equal(linesOf(w, g.invoiceId).length, 2);
  const bd = w.call('retainer_burndown', { retainerId: id, periodKey: '2026-06' });
  assert.equal(bd.includedMinutes, 450);
  assert.equal(bd.overCapMinutes, 1);
});
