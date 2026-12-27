/**
 * The register's columns by the room there is: where the chosen columns run past the card, the least telling ones wait
 * (the opened row says them), so the book value and the row's arrow never stand outside the picture. It measures, so
 * it follows the window, the menu's width and the words of either language. A width the person set by hand is their own
 * choice: then nothing is taken away and the table scrolls.
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** The first to wait stands first; cost, book value and status always stay. */
const FIRST_TO_WAIT = ['serial', 'warranty', 'costCenter', 'responsible', 'location', 'acquired', 'category'] as const;

export function useColumnRoom(shown: readonly string[], keep: readonly string[] = []): { ref: (el: HTMLDivElement | null) => void; noRoom: readonly string[] } {
  const el = useRef<HTMLDivElement | null>(null);
  const seen = useRef<ResizeObserver | null>(null);
  const [width, setWidth] = useState(0);
  const [waiting, setWaiting] = useState(0);
  const key = shown.join(' ');

  const ref = useCallback((node: HTMLDivElement | null) => {
    seen.current?.disconnect();
    seen.current = null;
    el.current = node;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    seen.current = new ResizeObserver(() => setWidth(node.clientWidth));
    seen.current.observe(node);
  }, []);

  // Another room or other columns: all of them are tried again.
  useLayoutEffect(() => setWaiting(0), [width, key]);

  // A column the company works with (`keep`) waits after the others, in their order.
  const order = [...FIRST_TO_WAIT.filter((c) => !keep.includes(c)), ...FIRST_TO_WAIT.filter((c) => keep.includes(c))].filter((c) => shown.includes(c));
  // After every draw, before it is painted: one more waits as long as the table is wider than its card.
  useLayoutEffect(() => {
    const table = el.current?.querySelector<HTMLElement>('.data-table');
    const frame = table?.parentElement;
    if (!table || !frame || waiting >= order.length || table.querySelector('thead [data-sized]') !== null) return;
    if (table.offsetWidth > frame.clientWidth + 1) setWaiting(waiting + 1);
  });

  return { ref, noRoom: order.slice(0, waiting) };
}
