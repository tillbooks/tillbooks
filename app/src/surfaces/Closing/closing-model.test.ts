/** The old addresses and the parsers of «Abschluss» (G22 §11.6): what a bookmark opened before still opens. */
import { describe, expect, it } from 'vitest';

import { month, overview } from './fixtures';
import { openingMonth, parseOverview, parsePeriodView, type PeriodRow } from './model';
import { closingAddress } from './oldAddresses';

const q = (s: string) => new URLSearchParams(s);

describe('the addresses of the three retired pages', () => {
  it.each([
    ['periods', '', '/abschluss'],
    ['periods', 'month=2026-11', '/abschluss?period=2026-11'],
    ['periods', 'month=2026-13', '/abschluss'],
    ['checklists', '', '/abschluss'],
    ['checklists', 'run=r1', '/abschluss?run=r1'],
    ['checklists', 'start=year_close&year=2025', '/abschluss?period=2025'],
    ['checklists', 'start=vat_period', '/abschluss?view=checklists&start=vat_period'],
    ['fx', '', '/wechselkurse'],
    ['fx', 'currency=EUR', '/wechselkurse?currency=EUR'],
    ['fx', 'periodEnd=2026-11-30', '/abschluss?period=2026-11&step=fx'],
    ['fx', 'periodEnd=nonsense', '/wechselkurse'],
  ] as const)('%s?%s leads to %s', (page, search, to) => {
    expect(closingAddress[page](q(search))).toBe(to);
  });
});

describe('the parsers refuse rather than guess', () => {
  it('a locked phase without a readable lock is no month', () => {
    expect(parsePeriodView({ ...month('2026-11'), phase: 'soft', lock: null })).toBeNull();
    expect(parseOverview(overview('2026', [month('2026-11', { phase: 'hard', lock: { kind: 'odd' } })]))).toBeNull();
  });
  it('an unknown step state, a missing unit or a missing checklist is no answer', () => {
    expect(parsePeriodView(month('2026-11', { steps: [{ stepId: 'bank', state: 'maybe', code: 'x' }] }))).toBeNull();
    expect(parsePeriodView(month('2026-11', { baseCurrency: undefined }))).toBeNull();
    expect(parsePeriodView(month('2026-11', { checklist: null }))).toBeNull();
    expect(parsePeriodView(month('2026-11'))).not.toBeNull();
  });
});

it('opens on the newest month that waits, else on the newest closed one', () => {
  const p = (period: string, phase: string) => ({ period, phase }) as PeriodRow;
  expect(openingMonth([p('2026-12', 'running'), p('2026-11', 'open'), p('2026-10', 'open')])).toBe('2026-11');
  expect(openingMonth([p('2026-12', 'running'), p('2026-11', 'ready'), p('2026-10', 'soft')])).toBe('2026-11');
  expect(openingMonth([p('2026-12', 'running'), p('2026-11', 'hard'), p('2026-10', 'soft')])).toBe('2026-11');
  expect(openingMonth([p('2026-12', 'running'), p('2026-11', 'before_books')])).toBeNull();
});
