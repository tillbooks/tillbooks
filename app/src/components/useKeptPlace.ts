/**
 * A LIST HOLDS THE PLACE OF THE PERSON READING IT (critic 23.12.2026). Rows read again, a row added above, a column shown and
 * a narrower page change what stands above the line somebody reads; the first line on screen stays where it was. A sort or a
 * filter makes another list: the scroll position stays, and the browser's own anchoring, which would follow one row to its new
 * place, is off for that moment.
 *
 * Only while the head of the list is scrolled away. At its top a new first row shows, and a list that fits is left alone.
 * Whoever scrolls in the same moment (the person, a deep link) wins: a position that is not the one held is never put back.
 */
import { useCallback, useEffect, useInsertionEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { scrollerOf } from './measureStill';

interface Place {
  el: HTMLTableRowElement;
  line: string | undefined;
  /** Where the line stood under the top edge of what scrolls. */
  top: number;
  scroll: number;
  /** Where it was before the page got shorter for a moment: the browser goes back there by itself once it has grown. */
  before?: number;
  order: string;
}

const pageOf = (table: Element): { page: Element | null; top: number } => {
  const scroller = scrollerOf(table);
  return { page: scroller ?? document.scrollingElement ?? null, top: scroller?.getBoundingClientRect().top ?? 0 };
};

/** The first line whose end is on screen; the lines stand in their order, so half of the rest is left out each time. */
function firstLine(body: HTMLTableSectionElement, top: number): HTMLTableRowElement | undefined {
  const { rows } = body;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((rows[mid] as HTMLTableRowElement).getBoundingClientRect().bottom > top + 1) hi = mid;
    else lo = mid + 1;
  }
  return rows[lo];
}

/**
 * The page got shorter for a moment and the browser pulled the position back to its end: nobody scrolled. A long list is that
 * short until the rows it draws after a narrowing have told their new height.
 */
const pulledBack = (page: Element, place: Place): boolean => page.scrollTop < place.scroll && page.scrollTop >= page.scrollHeight - page.clientHeight - 1;

export function useKeptPlace({ tableRef, frameRef, order, paused, topOf }: {
  tableRef: RefObject<HTMLTableElement | null>;
  frameRef: RefObject<HTMLElement | null>;
  /** The sort and the filters in force. */
  order: string;
  /** The columns are being measured: this drawing does not count. */
  paused: boolean;
  /** Where a line of a long list stands in the body when it is not drawn. */
  topOf: (line: string) => number | null;
}): void {
  const held = useRef<Place | null>(null);
  const input = useRef({ order, topOf, paused });
  input.current = { order, topOf, paused };

  const mark = useCallback(() => {
    const table = tableRef.current;
    const body = table?.tBodies[0];
    held.current = null;
    if (table === null || body === undefined) return;
    const { page, top } = pageOf(table);
    if (page === null || body.getBoundingClientRect().top >= top) return;
    const el = firstLine(body, top);
    // Between the drawn rows of a long list: they come with the next drawing.
    if (el !== undefined && !el.classList.contains('data-table-space')) held.current = { el, line: el.dataset.line, top: el.getBoundingClientRect().top - top, scroll: page.scrollTop, order: input.current.order };
  }, [tableRef]);

  const settle = useCallback(() => {
    const table = tableRef.current;
    const place = held.current;
    if (table === null || input.current.paused) return;
    if (place === null) {
      mark();
      return;
    }
    const { page, top } = pageOf(table);
    const before = page !== null && pulledBack(page, place) ? place.scroll : place.before;
    if (page === null || (page.scrollTop !== place.scroll && page.scrollTop !== place.before && !pulledBack(page, place))) {
      mark();
      return;
    }
    if (place.order !== input.current.order) {
      mark();
      return;
    }
    const drawn = place.el.isConnected && table.contains(place.el) ? place.el : place.line === undefined ? null : table.querySelector<HTMLTableRowElement>(`tr[data-line="${CSS.escape(place.line)}"]`);
    const inBody = drawn === null && place.line !== undefined ? input.current.topOf(place.line) : null;
    const now = drawn !== null ? drawn.getBoundingClientRect().top : inBody === null ? null : inBody + (table.tBodies[0]?.getBoundingClientRect().top ?? 0);
    if (now === null) {
      mark();
      return;
    }
    const by = now - top - place.top;
    const goal = page.scrollTop + by;
    if (Math.abs(by) >= 1) page.scrollTop = goal;
    // A line that is not drawn yet comes with the next drawing, and is set to the pixel then; one the page is too short for
    // yet, when the page has grown.
    if (drawn === null || page.scrollTop < goal - 1) held.current = { ...place, scroll: page.scrollTop, ...(before === undefined ? {} : { before }) };
    else {
      mark();
      const next = held.current as Place | null;
      if (next !== null && before !== undefined && before !== next.scroll) held.current = { ...next, before };
    }
  }, [tableRef, mark]);

  /** From this moment on, for two frames, the browser does not follow a row of its own. */
  const alone = useCallback(() => {
    const table = tableRef.current;
    if (held.current === null || table === null) return;
    table.style.setProperty('overflow-anchor', 'none');
    requestAnimationFrame(() => requestAnimationFrame(() => table.style.removeProperty('overflow-anchor')));
  }, [tableRef]);
  // Before anything reads the new layout.
  useInsertionEffect(alone);
  useLayoutEffect(settle);
  useEffect(() => {
    window.addEventListener('resize', alone);
    return () => window.removeEventListener('resize', alone);
  }, [alone]);

  useEffect(() => {
    const onScroll = (event: Event) => {
      const table = tableRef.current;
      if (table === null || !(event.target instanceof Node) || !event.target.contains(table)) return;
      // Our own step, reported late: the line it goes to may not be drawn yet.
      const { page } = pageOf(table);
      if (held.current !== null && page !== null && (page.scrollTop === held.current.scroll || pulledBack(page, held.current))) return;
      mark();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', onScroll, { capture: true });
  }, [tableRef, mark]);

  // Narrower or wider: the lines above wrap or stop to, without a drawing of ours.
  const watched = useRef<{ frame: HTMLElement; observer: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (typeof ResizeObserver === 'undefined' || (watched.current?.frame ?? null) === frame) return;
    watched.current?.observer.disconnect();
    watched.current = null;
    if (frame === null) return;
    const observer = new ResizeObserver(() => settle());
    observer.observe(frame);
    watched.current = { frame, observer };
  });
  useLayoutEffect(
    () => () => {
      watched.current?.observer.disconnect();
      watched.current = null;
    },
    [],
  );
}
