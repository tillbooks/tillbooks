/**
 * The amounts of an opened row under the amounts of the rows: the list inside the opened row ends where the cells of
 * one column of its table end. It measures, so it follows the window and the person's column widths.
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export function useColumnEdge(column: string): { ref: (el: HTMLElement | null) => void; width: number | null } {
  const el = useRef<HTMLElement | null>(null);
  const seen = useRef<ResizeObserver | null>(null);
  const [width, setWidth] = useState<number | null>(null);

  const measure = useCallback(() => {
    const node = el.current;
    // The table of the ROWS: the nearest one around the opened row.
    const table = node?.closest('tr')?.closest('table');
    const cell = table?.querySelector<HTMLElement>(`:scope > tbody > tr > [data-col="${column}"]`);
    if (!node || !cell) return;
    const pad = Number.parseFloat(getComputedStyle(cell).paddingInlineEnd) || 0;
    const next = Math.round(cell.getBoundingClientRect().right - pad - node.getBoundingClientRect().left);
    // A phone, or a table that scrolls: the list keeps its own width.
    setWidth(next > 160 ? next : null);
  }, [column]);

  const ref = useCallback(
    (node: HTMLElement | null) => {
      seen.current?.disconnect();
      seen.current = null;
      el.current = node;
      const table = node?.closest('tr')?.closest('table');
      if (!node || !table || typeof ResizeObserver === 'undefined') return;
      seen.current = new ResizeObserver(measure);
      seen.current.observe(table);
    },
    [measure],
  );

  useLayoutEffect(measure);

  return { ref, width };
}
