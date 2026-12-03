/**
 * D234 W6: the prebilled run's period span (US-A12.38 in the next runs and the "Fällige bis" list), the shared guarded
 * CSV cell (`lib/csv`) and the Mandate export that reuses it (the Mandate half of US-A12.35). Synthetic data.
 */
import { describe, it, expect } from 'vitest';

import { runPeriodLabel, serienCsv } from './Recurring';
import { mandateCsv } from '../Time/Retainers';
import { csvCell } from '../../lib/csv';

const iso = (d: string) => d.split('-').reverse().join('.');

describe('runPeriodLabel', () => {
  it('shows the span a prebilled invoice covers, first to last', () => {
    expect(runPeriodLabel('2026-07-01', ['2026-07-01', '2026-08-01', '2026-09-01'], iso)).toBe('01.07.2026 – 01.09.2026');
  });
  it('shows the one period, its words first, when the run bills one period', () => {
    expect(runPeriodLabel('2026-07-01', undefined, iso)).toBe('01.07.2026');
    expect(runPeriodLabel('2026-07-01', undefined, iso, 'Juli 2026')).toBe('Juli 2026');
    expect(runPeriodLabel('2026-07-01', ['2026-07-01'], iso, 'Juli 2026')).toBe('Juli 2026');
  });
});

describe('csvCell', () => {
  it('defuses a formula lead and keeps a plain integer, a negative one too', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(csvCell(-4200)).toBe('-4200');
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell(null)).toBe('');
  });
});

const RETAINER = {
  id: 'ret_1',
  contactId: 'contact_1',
  projectId: null,
  period: 'monthly',
  feeRappen: 250000,
  includedHours: 10,
  includedMinutes: 600,
  capRappen: null,
  rollover: false,
  currency: 'CHF',
  startsOn: '2026-07-01',
  status: 'active',
  name: '=cmd|calc',
} as const;

describe('mandateCsv', () => {
  it('writes the header and one row per Mandat, with a name starting with = defused', () => {
    const text = mandateCsv([RETAINER as never], () => 'Atelier Feldmann GmbH');
    const [header, row, end] = text.split('\r\n');
    expect(header).toBe('id;name;customer;period;feeRappen;includedMinutes;capRappen;currency;startsOn;status');
    expect(row).toBe(`ret_1;"'=cmd|calc";Atelier Feldmann GmbH;monthly;250000;600;;CHF;2026-07-01;active`);
    expect(end).toBe('');
  });
  it('a customer name starting with = is defused too, and an empty list exports the header alone', () => {
    expect(mandateCsv([{ ...RETAINER, name: null } as never], () => '=1+1').split('\r\n')[1]).toContain(`"'=1+1"`);
    expect(mandateCsv([], () => '')).toBe('id;name;customer;period;feeRappen;includedMinutes;capRappen;currency;startsOn;status\r\n');
  });
  it('the Serien export still defuses through the same cell', () => {
    expect(serienCsv([]).startsWith('id;name;customer;')).toBe(true);
  });
});
