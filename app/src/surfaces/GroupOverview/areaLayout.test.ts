/**
 * D211 point 4, the area page arrangement as data: normalised against the menu on every read, one area
 * written or reset without touching another, and the size default. Pure.
 * Also the defensive read of `area_figures` (a failed figure is no figure, never a zero).
 */
import { describe, it, expect } from 'vitest';

import { areaArrangement, isArranged, isLarge, resizeTile, withArea, withoutArea } from './areaLayout';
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
  });

  it('stores a pulled width, and large or small only where the pull changed it', () => {
    const bills = [{ id: 'bills', on: true }, { id: 'capture-inbox', on: true }];
    expect(resizeTile(bills, 'bills', { w: 6, h: 2 }, true)).toEqual([{ id: 'bills', on: true, c: 6 }, { id: 'capture-inbox', on: true }]);
    expect(resizeTile(bills, 'bills', { w: null, h: 1 }, true)[0]).toEqual({ id: 'bills', on: true, size: 'small' });
    expect(resizeTile([{ id: 'bills', on: true, size: 'small', c: 6 }], 'bills', { w: 6, h: 2 }, false)).toEqual([{ id: 'bills', on: true, size: 'large', c: 6 }]);
  });

  it('keeps a pulled width through a write and a read, and drops one no corner can give', () => {
    const written = withArea({}, 'purchasing', [{ id: 'bills', on: true, c: 9 }, { id: 'capture-inbox', on: false, size: 'small', c: 6 }]);
    expect(areaArrangement(written, 'purchasing', menu)).toEqual([
      { id: 'bills', on: true, c: 9 },
      { id: 'capture-inbox', on: false, size: 'small', c: 6 },
      { id: 'creditor-payments', on: true },
    ]);
    const odd = { purchasing: [{ id: 'bills', on: true, c: 5 }, { id: 'capture-inbox', on: true, c: '6' }] };
    expect(areaArrangement(odd, 'purchasing', menu).map((s) => s.c)).toEqual([undefined, undefined, undefined]);
  });

  it('start-1: a stored tile that is not on the page (no right to open it) keeps its place through a rearrangement', () => {
    const stored = { purchasing: [{ id: 'locked-first', on: true }, { id: 'bills', on: true }, { id: 'locked-mid', on: false, size: 'small' }, { id: 'capture-inbox', on: true }] };
    expect(withArea(stored, 'purchasing', [{ id: 'capture-inbox', on: true }, { id: 'bills', on: false }])).toEqual({
      purchasing: [
        { id: 'locked-first', on: true },
        { id: 'capture-inbox', on: true },
        { id: 'bills', on: false },
        { id: 'locked-mid', on: false, size: 'small' },
      ],
    });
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
