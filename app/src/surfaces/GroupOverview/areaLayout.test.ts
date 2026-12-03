/**
 * D211 point 4, the area page arrangement as data: normalised against the menu on every read, one area
 * written or reset without touching another, the size default, and the balanced column count. Pure.
 * Also the defensive read of `area_figures` (a failed figure is no figure, never a zero).
 */
import { describe, it, expect } from 'vitest';

import { areaArrangement, isArranged, isLarge, largeColumns, toggleSize, withArea, withoutArea } from './areaLayout';
import { parseAreaFigures } from './areaFigures';

describe('areaArrangement: normalised against the current menu (D211)', () => {
  const menu = ['bills', 'capture-inbox', 'creditor-payments'];

  it('is the menu order, every page shown, for an area never arranged', () => {
    expect(areaArrangement({}, 'purchasing', menu)).toEqual(menu.map((id) => ({ id, on: true })));
    expect(areaArrangement(null, 'purchasing', menu)).toEqual(menu.map((id) => ({ id, on: true })));
    expect(isArranged({}, 'purchasing')).toBe(false);
  });

  it('keeps the stored order, drops a page the menu no longer has, appends a page it never named', () => {
    const stored = {
      purchasing: [
        { id: 'creditor-payments', on: true, size: 'small' },
        { id: 'gone-page', on: true },
        { id: 'bills', on: false },
        { id: 'bills', on: true },
        { id: 7 },
      ],
    };
    expect(areaArrangement(stored, 'purchasing', menu)).toEqual([
      { id: 'creditor-payments', on: true, size: 'small' },
      { id: 'bills', on: false },
      { id: 'capture-inbox', on: true },
    ]);
    expect(isArranged(stored, 'purchasing')).toBe(true);
    expect(isArranged(stored, 'sales')).toBe(false);
  });

  it('writes one area and resets one area, leaving every other area alone', () => {
    const before = { sales: [{ id: 'quotes', on: false }] };
    const written = withArea(before, 'purchasing', [{ id: 'bills', on: true, size: 'large' }, { id: 'capture-inbox', on: false }]);
    expect(written).toEqual({
      sales: [{ id: 'quotes', on: false }],
      purchasing: [{ id: 'bills', on: true, size: 'large' }, { id: 'capture-inbox', on: false }],
    });
    expect(withoutArea(written, 'purchasing')).toEqual(before);
    expect(withoutArea(written, 'sales')).toEqual({ purchasing: [{ id: 'bills', on: true, size: 'large' }, { id: 'capture-inbox', on: false }] });
  });

  it('shows a page large by its own choice, else exactly when it carries a figure', () => {
    expect(isLarge({ id: 'bills', on: true }, true)).toBe(true);
    expect(isLarge({ id: 'accounts', on: true }, false)).toBe(false);
    expect(isLarge({ id: 'accounts', on: true, size: 'large' }, false)).toBe(true);
    expect(isLarge({ id: 'bills', on: true, size: 'small' }, true)).toBe(false);
    expect(toggleSize([{ id: 'bills', on: true }], 'bills', true)).toEqual([{ id: 'bills', on: true, size: 'small' }]);
    expect(toggleSize([{ id: 'accounts', on: true }], 'accounts', false)).toEqual([{ id: 'accounts', on: true, size: 'large' }]);
  });

  it('allows the column count that fills the last row and never lets a lone tile span the page', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(largeColumns)).toEqual([2, 2, 3, 4, 3, 3, 4, 4, 3]);
  });
});

describe('parseAreaFigures: the engine figures, read defensively (D211)', () => {
  it('keeps a well-formed figure and its line, drops a failed one and a malformed one', () => {
    const figures = parseAreaFigures({
      ok: true,
      area: 'accounting',
      asOf: '2026-11-18',
      figures: [
        { navId: 'mwst', value: { kind: 'money', minor: 123440, currency: 'CHF' }, sub: { code: 'unfiled', period: '2026-Q3', tone: 'warn' } },
        { navId: 'journal', value: { kind: 'count', n: 2 }, sub: { code: 'flagged', tone: 'loud' } },
        { navId: 'periods', value: { kind: 'period', period: '2026-10' } },
        { navId: 'reports', value: { kind: 'money', minor: 12.5, currency: 'CHF' } },
        { navId: 'review', value: { kind: 'count' } },
      ],
      failed: [{ navId: 'periods', code: 'source_failed' }],
    });
    expect(figures).not.toBeNull();
    expect([...(figures ?? new Map()).keys()]).toEqual(['mwst', 'journal']);
    expect(figures?.get('mwst')).toEqual({ navId: 'mwst', value: { kind: 'money', minor: 123440, currency: 'CHF' }, sub: { code: 'unfiled', period: '2026-Q3', tone: 'warn' } });
    // An unknown tone is no tone: only `warn` turns a line to the warn ink.
    expect(figures?.get('journal')?.sub).toEqual({ code: 'flagged' });
  });

  it('answers null for a body that is not an area_figures answer', () => {
    expect(parseAreaFigures({ ok: true, total: 0 })).toBeNull();
    expect(parseAreaFigures(null)).toBeNull();
  });
});
