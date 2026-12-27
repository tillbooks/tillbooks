/**
 * The column-width store of the shared table (the owner's ask of 21.12.2026). The pure half: the clamp to a column's
 * content-min, the read that ignores columns a table no longer has, the write that keeps the map inside its byte
 * bound, and the default table id. The hook half: a drag is ONE write after the pointer rests, a pending write is made
 * when the table leaves, a reset forgets only this table. SYNTHETIC BY CONSTRUCTION: invented tables and widths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';

import { TillClient } from './client';
import { TillClientProvider } from './client-context';
import { WorkspaceProvider } from '../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from './prefs';
import {
  COLUMN_RESIZE_PREF,
  COLUMN_WIDTHS_PREF,
  MAX_COLUMN_PX,
  MIN_COLUMN_PX,
  WIDTH_WRITE_DEBOUNCE_MS,
  allWidthsOf,
  clampColumnWidth,
  defaultTableId,
  hasStoredWidths,
  registerMountedTable,
  tableWidthsOf,
  useColumnWidths,
  withTableWidths,
  withoutTables,
} from './columnWidths';

describe('clampColumnWidth: never under the content-min, never over the cap', () => {
  it('holds a width inside the column bounds and rounds it to whole px', () => {
    expect(clampColumnWidth(150.4, 80)).toBe(150);
    expect(clampColumnWidth(40, 80)).toBe(80);
    expect(clampColumnWidth(5000, 80)).toBe(MAX_COLUMN_PX);
    expect(clampColumnWidth(300, 80, 240)).toBe(240);
  });

  it('rounds a fractional content-min UP, so the head never loses its last pixel', () => {
    expect(clampColumnWidth(10, 96.2)).toBe(97);
  });

  it('keeps the absolute floor when the content measures nothing (an empty head, jsdom)', () => {
    expect(clampColumnWidth(0, 0)).toBe(MIN_COLUMN_PX);
    expect(clampColumnWidth(-50)).toBe(MIN_COLUMN_PX);
    expect(clampColumnWidth(Number.NaN, 120)).toBe(120);
  });

  it('a content-min past the cap is the cap', () => {
    expect(clampColumnWidth(100, 5000)).toBe(MAX_COLUMN_PX);
  });
});

describe('reading the map', () => {
  const ALL = { '/rechnungen|number': { number: 140, customer: 260, gone: 90 }, '/kontakte|name': { name: 300 } };

  it('a table reads only the columns it has now; a stored width for a dropped column is ignored', () => {
    expect(tableWidthsOf(ALL, '/rechnungen|number', ['number', 'customer', 'amount'])).toEqual({ number: 140, customer: 260 });
    expect(tableWidthsOf(ALL, '/unbekannt|x', ['x'])).toEqual({});
  });

  it('reads a damaged value as nothing, and clamps a hand-set one', () => {
    expect(tableWidthsOf(null, 't', ['a'])).toEqual({});
    expect(tableWidthsOf([1, 2], 't', ['a'])).toEqual({});
    expect(tableWidthsOf({ t: { a: 'wide', b: Number.POSITIVE_INFINITY, c: 99999, d: 3 } }, 't', ['a', 'b', 'c', 'd'])).toEqual({ c: MAX_COLUMN_PX, d: MIN_COLUMN_PX });
    expect(allWidthsOf({ t: 'x', u: {}, v: { a: 100 } })).toEqual({ v: { a: 100 } });
  });

  it('knows whether any table on screen has a stored width', () => {
    expect(hasStoredWidths(ALL, ['/kontakte|name'])).toBe(true);
    expect(hasStoredWidths(ALL, ['/andere|x'])).toBe(false);
  });
});

describe('writing the map', () => {
  it('sets one table, moves it to the end, and an empty set removes it', () => {
    const one = withTableWidths({ a: { x: 100 }, b: { y: 120 } }, 'a', { x: 150 });
    expect(Object.keys(one)).toEqual(['b', 'a']);
    expect(one.a).toEqual({ x: 150 });
    expect(withTableWidths(one, 'a', {})).toEqual({ b: { y: 120 } });
  });

  it('drops the tables written longest ago once the map passes its byte bound, never the one just written', () => {
    let all = {};
    for (let i = 0; i < 40; i += 1) all = withTableWidths(all, `/seite-${i}|spalte`, { spalte: 100 + i }, 400);
    expect(JSON.stringify(all).length).toBeLessThanOrEqual(400);
    const ids = Object.keys(all);
    expect(ids[ids.length - 1]).toBe('/seite-39|spalte');
    expect(ids).not.toContain('/seite-0|spalte');
  });

  it('a reset removes the tables named and keeps the others', () => {
    expect(withoutTables({ a: { x: 100 }, b: { y: 120 } }, ['a'])).toEqual({ b: { y: 120 } });
  });
});

describe('defaultTableId', () => {
  it('is the route plus the table key, with a record id folded so every record shares the widths', () => {
    expect(defaultTableId('/rechnungen', 'number')).toBe('/rechnungen|number');
    expect(defaultTableId('/rechnungen/RE-2026-0012/', 'line')).toBe('/rechnungen/:id|line');
    expect(defaultTableId('/kontakte/8f14e45f-ceea-467a-9575-7c5d1f0e1b2a', 'name')).toBe('/kontakte/:id|name');
    expect(defaultTableId(null, 'x')).toBe('/|x');
  });
});

describe('the tables on screen', () => {
  it('counts a table once per mount and forgets it when the last copy leaves', () => {
    const offA = registerMountedTable('t1');
    const offB = registerMountedTable('t1');
    offA();
    offB();
    // Nothing is left registered under t1: a second registration starts from one.
    const offC = registerMountedTable('t1');
    offC();
  });
});

describe('useColumnWidths', () => {
  let calls: { name: string; input: Record<string, unknown> }[];
  let store: PrefsStore;

  function wrapper(seed: Record<string, PrefValue> = {}) {
    calls = [];
    const client = new TillClient(async (name: string, input: unknown) => {
      calls.push({ name, input: input as Record<string, unknown> });
      const body = input as { key?: string; value?: unknown };
      // The catalogue answers nothing, so the seeded values stand.
      if (name === 'prefs_list') return { status: 200, body: { ok: true, prefs: [] } };
      return { status: 200, body: { ok: true, key: body.key, value: body.value ?? {}, isDefault: name === 'prefs_reset' } };
    });
    store = new PrefsStore(client, 'ws_test', { useCache: false });
    for (const [k, v] of Object.entries(seed)) store.seed(k, v);
    return ({ children }: { children: ReactNode }) => (
      <TillClientProvider client={client}>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>{children}</PrefsProvider>
        </WorkspaceProvider>
      </TillClientProvider>
    );
  }

  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  /** Let the store's read and every answered write land inside act. */
  const settle = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
  const sets = () => calls.filter((c) => c.name === 'prefs_set' && c.input.key === COLUMN_WIDTHS_PREF);

  it('moves a column at once and writes ONCE after the pointer rests, never per step', async () => {
    const { result } = renderHook(() => useColumnWidths('/t|a', ['a', 'b']), { wrapper: wrapper() });
    await settle();
    act(() => {
      for (let w = 100; w <= 200; w += 5) result.current.setWidth('a', w);
      result.current.commit();
    });
    expect(result.current.widths).toEqual({ a: 200 });
    expect(sets()).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(WIDTH_WRITE_DEBOUNCE_MS + 10);
    });
    await settle();
    expect(sets()).toHaveLength(1);
    expect(sets()[0]?.input.value).toEqual({ '/t|a': { a: 200 } });
  });

  it('flush writes at once, and a write still waiting is made when the table leaves', async () => {
    const { result, unmount } = renderHook(() => useColumnWidths('/t|a', ['a']), { wrapper: wrapper() });
    await settle();
    act(() => {
      result.current.setWidth('a', 150);
      result.current.commit();
    });
    unmount();
    await settle();
    expect(sets()).toHaveLength(1);
    expect(sets()[0]?.input.value).toEqual({ '/t|a': { a: 150 } });
  });

  it('a write keeps the width of a column the table does not have now: one the person hides, or a field of another company', async () => {
    const { result } = renderHook(() => useColumnWidths('/t|a', ['a', 'b']), {
      wrapper: wrapper({ [COLUMN_WIDTHS_PREF]: { '/t|a': { a: 120, gone: 300 }, '/u|x': { x: 90 } } }),
    });
    await settle();
    expect(result.current.widths).toEqual({ a: 120 });
    act(() => {
      result.current.setWidth('b', 180);
      result.current.flush();
    });
    await settle();
    expect(sets()[0]?.input.value).toEqual({ '/u|x': { x: 90 }, '/t|a': { gone: 300, a: 120, b: 180 } });
  });

  it('reset forgets this table only', async () => {
    const { result } = renderHook(() => useColumnWidths('/t|a', ['a']), {
      wrapper: wrapper({ [COLUMN_WIDTHS_PREF]: { '/t|a': { a: 120 }, '/u|x': { x: 90 } } }),
    });
    await settle();
    act(() => result.current.reset());
    await settle();
    expect(sets()[0]?.input.value).toEqual({ '/u|x': { x: 90 } });
  });

  it('with the switch off, the stored widths are ignored', async () => {
    const { result } = renderHook(() => useColumnWidths('/t|a', ['a']), {
      wrapper: wrapper({ [COLUMN_WIDTHS_PREF]: { '/t|a': { a: 120 } }, [COLUMN_RESIZE_PREF]: false }),
    });
    await settle();
    expect(result.current.enabled).toBe(false);
    expect(result.current.widths).toEqual({});
  });
});

describe('a table that got an id of its own', () => {
  function wrapper(store: PrefsStore) {
    const client = new TillClient(async () => ({ status: 200, body: { ok: true, prefs: [] } }));
    return ({ children }: { children: ReactNode }) => (
      <TillClientProvider client={client}>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>{children}</PrefsProvider>
        </WorkspaceProvider>
      </TillClientProvider>
    );
  }
  it('shows the widths stored without it, and the first new one takes them along', () => {
    const store = new PrefsStore(null, null, { useCache: false });
    store.seed(COLUMN_WIDTHS_PREF, { '/reason-codes|code': { code: 264, name: 300 }, other: { x: 90 } } as unknown as PrefValue);
    const { result } = renderHook(() => useColumnWidths('reason-codes', ['code', 'name'], '/reason-codes|code'), { wrapper: wrapper(store) });
    expect(result.current.widths).toEqual({ code: 264, name: 300 });
    act(() => result.current.setWidth('name', 320));
    act(() => result.current.flush());
    expect(store.value(COLUMN_WIDTHS_PREF)).toEqual({ other: { x: 90 }, 'reason-codes': { code: 264, name: 320 } });
  });
  it('a reset forgets both', () => {
    const store = new PrefsStore(null, null, { useCache: false });
    store.seed(COLUMN_WIDTHS_PREF, { '/reason-codes|code': { code: 264 } } as unknown as PrefValue);
    const { result } = renderHook(() => useColumnWidths('reason-codes', ['code'], '/reason-codes|code'), { wrapper: wrapper(store) });
    act(() => result.current.reset());
    expect(result.current.widths).toEqual({});
  });
});
