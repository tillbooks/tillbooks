/** What stands where at the width the page really has (the menu can be open or folded): the table comes first. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Less than this, and a description reads letter by letter. */
export const DESCRIPTION_MIN = 260;
/** Below that the mark of another rate goes first; less than this even without it, and the words take a line of their own. */
const DESCRIPTION_LEAST = 180;
/** Between the table and what stands beside it. */
const GAP = 24;

/** The column beside: as wide as the pick drew it, narrower before a description gets less than it reads well in. */
const SIDE = { most: 360, least: 280, description: 320 };
export const sideWidth = (page: number, figures: number): number =>
  page === 0 ? SIDE.most : Math.round(Math.min(SIDE.most, Math.max(SIDE.least, page - GAP - figures - SIDE.description)));

/** `page`: the width for both. `figures`: everything of a row but its description. A width not known yet (0) has room. */
export const roomBeside = (page: number, figures: number, side: number): boolean => page === 0 || page - side - GAP - figures >= DESCRIPTION_MIN;

/** What gives way in a table alone: the mark of a rate first, then the description takes a line of its own. */
export function rowsAt(table: number, figures: number): 'all' | 'plain' | 'stacked' {
  const words = table - figures;
  return table === 0 || words >= DESCRIPTION_MIN ? 'all' : words >= DESCRIPTION_LEAST ? 'plain' : 'stacked';
}

/** The width of an element as it changes, by the ref to give it; 0 where nothing is laid out. */
export function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (el === null) return undefined;
    const read = () => setWidth(el.clientWidth);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(read);
    seen.observe(el);
    return () => seen.disconnect();
  }, [el]);
  return [setEl, width];
}

/**
 * The column beside the table, by the button in the head. Where there is no room it lies over the table when it is asked
 * for, until a press beside it, Escape or the button; `stands`, the person's choice for a wide window, is not touched.
 */
export function useSideColumn(stands: boolean) {
  const [frame, page] = useWidth();
  const [figures, setFigures] = useState(0);
  const [over, setOver] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const column = useRef<HTMLDivElement | null>(null);
  const width = sideWidth(page, figures);
  const narrow = !roomBeside(page, figures, width);
  const lies = narrow && over;
  useEffect(() => {
    if (!lies) return undefined;
    const press = (e: Event) => {
      if (![button, column].some((r) => r.current?.contains(e.target as Node) === true)) setOver(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      setOver(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('keydown', key);
    };
  }, [lies]);
  return { frame, column, button, narrow, width, open: narrow ? over : stands, setOver, setFigures };
}
export type SideColumnRoom = ReturnType<typeof useSideColumn>;
