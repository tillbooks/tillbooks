/**
 * What a page shows, kept in its address: «Zurück» comes back to the same period and the same opened figure, and a
 * copied link shows the same. Written in place (no step of its own in the history), beside what stands there already,
 * and the way back the page was opened with stays.
 */
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate, useSearchParams, type NavigateOptions } from 'react-router-dom';

/** `useSearchParams` for a page someone comes to from another one: a change of its own address keeps the way
 * back. A page uses this or `useAddressState`, never both: writes of the two in the same moment do not add up. */
export function usePageParams(): ReturnType<typeof useSearchParams> {
  const [params, set] = useSearchParams();
  const state: unknown = useLocation().state;
  const keep = useCallback<typeof set>((next, options?: NavigateOptions) => set(next, { state, ...options }), [set, state]);
  return [params, keep];
}

export type AddressChange = Readonly<Record<string, string | null>>;

/** `search` with each key set, or taken away where the value is null. */
export function changedSearch(search: string, change: AddressChange): string {
  const next = new URLSearchParams(search);
  for (const [key, value] of Object.entries(change)) {
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  const words = next.toString();
  return words === '' ? '' : `?${words}`;
}

/** What was written over the address that still stands (`from`), by whichever part of the page: the next write adds to it. */
let written: { from: string; search: string } | null = null;
let users = 0;

export function useAddressState(): readonly [URLSearchParams, (change: AddressChange) => void] {
  const location = useLocation();
  const navigate = useNavigate();
  // Two writes before the next render add up, and one of a page that was left meanwhile writes nothing.
  useLayoutEffect(() => {
    users += 1;
    return () => {
      users -= 1;
      if (users === 0) written = null;
    };
  }, []);
  const now = useRef<typeof location | null>(location);
  useLayoutEffect(() => {
    now.current = location;
    return () => {
      now.current = null;
    };
  }, [location]);
  const change = useCallback(
    (wanted: AddressChange) => {
      const at = now.current;
      if (at === null) return;
      const base = written !== null && written.from === at.key ? written.search : at.search;
      const search = changedSearch(base, wanted);
      if (search === base) return;
      written = { from: at.key, search };
      navigate({ pathname: at.pathname, search, hash: at.hash }, { replace: true, state: at.state as unknown });
    },
    [navigate],
  );
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  return [params, change];
}

/** The value of a chart whose bookings stand open: the chart, and where it has several, which one of them. */
export interface OpenedFigure {
  chartId: string;
  key?: string;
  series?: string;
}

/** The opened figure of a page, kept as `figure`, `value` and `series` in its address. */
export function useOpenedFigure(): readonly [OpenedFigure | null, (next: OpenedFigure | null) => void] {
  const [params, change] = useAddressState();
  const chartId = params.get('figure');
  const key = params.get('value');
  const series = params.get('series');
  const opened = useMemo<OpenedFigure | null>(
    () => (chartId === null ? null : { chartId, ...(key === null ? {} : { key }), ...(series === null ? {} : { series }) }),
    [chartId, key, series],
  );
  const open = useCallback((next: OpenedFigure | null) => change({ figure: next?.chartId ?? null, value: next?.key ?? null, series: next?.series ?? null }), [change]);
  return [opened, open];
}
