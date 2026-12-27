/**
 * WHETHER A LIST HOLDS EVERY ROW (D311). Sorting or filtering a page of rows gives a wrong answer that looks right, so
 * every list says what it loaded: a list cannot be built without `loads`.
 *
 *  - `'all'`: the verb answers every row.
 *  - `useAllRows(...)`: the verb pages; the hook reads page after page until every row is here. While it still reads, a
 *    sorted or filtered list shows the loading shape, never a partial answer.
 *  - `cut(...)`: the verb stops at a ceiling and cannot be asked for the rest. The list says so above its rows, always:
 *    «Die ersten 1'000 von 3'400».
 *  - `asked(...)`: the verb sorts and filters itself (`list.view.state` goes into its input), the list shows its answer.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { Err } from '../../lib/client';
import { notRead } from '../../lib/useDesk';

export interface TableLoads {
  /** Every row is here. */
  complete: boolean;
  /** Every row there is, when the engine says it. */
  total: number | null;
  /** The rest is being read now. */
  reading: boolean;
  /** Reading the rest failed: read it again. */
  retry: (() => void) | null;
  /** The engine sorts and filters. */
  asked: boolean;
}

export const ALL: TableLoads = { complete: true, total: null, reading: false, retry: null, asked: false };

/** A list whose verb stops at a ceiling. `total` when the engine tells it; without one the note names only what is shown. */
export function cut({ truncated, total }: { truncated: boolean; total?: number | null }): TableLoads {
  return truncated ? { ...ALL, complete: false, total: total ?? null } : ALL;
}

/** The same for a verb that stops at a limit without saying so: as many rows as the limit means there may be more. */
export function cutAt(rows: number, limit: number): TableLoads {
  return cut({ truncated: rows >= limit });
}

/** A list the engine sorts and filters; `total` counts its answer, not only the rows loaded. */
export function asked(total: number | null): TableLoads {
  return { ...ALL, complete: false, total, asked: true };
}

export interface RowPage<Row> {
  rows: readonly Row[];
  /** Where the next page starts, for a verb that pages by cursor; null on the last page. */
  cursor?: string | null;
  /** Every row there is, for a verb that pages by offset. */
  total?: number;
}

export interface AllRows<Row> {
  rows: readonly Row[];
  /** The first page is being read. */
  loading: boolean;
  error: Err | undefined;
  reload: () => void;
  loads: TableLoads;
}

interface Reading<Row> {
  rows: readonly Row[];
  /** Nothing has answered yet. */
  first: boolean;
  reading: boolean;
  total: number | null;
  error: Err | undefined;
  complete: boolean;
  /** The question these rows answer: another item's or another company's rows never stand under a new one. */
  of: unknown;
}

const refused = <Row>(page: RowPage<Row> | Err): page is Err => (page as { ok?: boolean }).ok === false;

const NONE: readonly never[] = [];
/** So often a list that changes under the reading is begun again; then it stands as it came, and the list says that it is not whole. */
const MOST_RESTARTS = 5;

/** More rows than this are not read into the browser; the list says what is missing. */
export const ALL_ROWS_MAX = 20_000;

/**
 * Every row of a verb that pages. `read` asks one page (`from.offset` counts the rows read so far, `from.cursor` is the last
 * page's); it answers the page or the refusal. It starts over when `read` changes, so hold it in a `useCallback`; null waits
 * (no workspace yet). `reload` asks the same again, and what stands stays until every row is here. The rows show page by page while the list is in its own order.
 */
export function useAllRows<Row>(read: ((from: { offset: number; cursor: string | null }) => Promise<RowPage<Row> | Err>) | null, max: number = ALL_ROWS_MAX): AllRows<Row> {
  const [state, setState] = useState<Reading<Row>>({ rows: [], first: true, reading: true, total: null, error: undefined, complete: false, of: null });
  const run = useRef(0);
  /** The question whose every row is on screen. */
  const whole = useRef<unknown>(null);
  const load = useCallback(async () => {
    const mine = (run.current += 1);
    if (read === null) return;
    // Read again after a write: the list on screen stays as it is until every row is here.
    const again = whole.current === read;
    let rows: Row[] = [];
    let cursor: string | null = null;
    /** How many rows there were when this reading began, and how often it began again. */
    let counted: number | null = null;
    let restarts = 0;
    let unsure = false;
    for (;;) {
      const page: RowPage<Row> | Err = await read({ offset: rows.length, cursor });
      if (run.current !== mine) return;
      if (refused(page)) {
        // Read again and not answered: what stood stays, beside the error. A right that is gone takes the rows along.
        if (again && notRead(page)) {
          setState((is) => ({ ...is, reading: false, error: page }));
          return;
        }
        // A first page that failed is the list's error; a later one leaves the rows read and offers the rest again.
        whole.current = null;
        setState({ rows, first: false, reading: false, total: null, complete: false, error: rows.length === 0 ? page : undefined, of: read });
        return;
      }
      // Somebody wrote between two pages: every place behind has moved, a row would come twice and another one never.
      const moved: boolean = page.total !== undefined && counted !== null && page.total !== counted;
      counted = page.total ?? null;
      if (moved && restarts < MOST_RESTARTS) {
        restarts += 1;
        rows = [];
        cursor = null;
        counted = null;
        continue;
      }
      unsure ||= moved;
      rows = rows.concat(page.rows);
      cursor = page.cursor ?? null;
      const total = page.total ?? null;
      const more = page.rows.length > 0 && (page.cursor !== undefined ? cursor !== null : total !== null && rows.length < total);
      const stop = !more || rows.length >= max;
      if (stop || !again) setState({ rows, first: false, reading: !stop, total: total ?? (more ? null : rows.length), error: undefined, complete: !more && !unsure, of: read });
      if (stop) {
        whole.current = read;
        return;
      }
    }
  }, [read, max]);
  useEffect(() => {
    void load();
    return () => {
      run.current += 1;
    };
  }, [load]);
  const reload = useCallback(() => void load(), [load]);
  if (state.of !== read) return { rows: NONE, loading: true, error: undefined, reload, loads: { ...ALL, complete: false, reading: true } };
  return {
    rows: state.rows,
    loading: state.first,
    error: state.error,
    reload,
    loads: { complete: state.complete, total: state.total, reading: state.reading, retry: !state.complete && !state.reading && !state.first && state.rows.length < max ? reload : null, asked: false },
  };
}
