/**
 * The list's columns (A25 §11): every column as wide as what it holds, and the three text columns (Buchungstext, Soll,
 * Haben) share what is left. Each takes what it needs; short of room, all three yield to one common width, the text
 * a third later than the accounts, or long after them where an account is named once and stands as a number below; what is cut stands in the opened row and on hover. Measured on the rendered list, again whenever it changes or the window does.
 */
import { useLayoutEffect, useState, type RefObject } from 'react';

const WEIGHT = { always: [1.3, 1, 1], once: [3, 1, 1] } as const;

/** Under this width the three names keep too little to be told apart beside the other columns. */
export const NARROW_LIST_PX = 1100;

/** Under this width an entry of two lines offers one act, as on a phone. */
export const ROOMY_LIST_PX = 640;

export type ListShape = 'columns' | 'roomy' | 'tight';

/** How the list lays out, from its own box, whatever the window is: the rail takes its part of it. */
export function useListShape(ref: RefObject<HTMLElement | null>): ListShape {
  const [shape, setShape] = useState<ListShape>('columns');
  useLayoutEffect(() => {
    const box = ref.current;
    if (box === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      const { width } = box.getBoundingClientRect();
      setShape(width === 0 || width >= NARROW_LIST_PX ? 'columns' : width >= ROOMY_LIST_PX ? 'roomy' : 'tight');
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(box);
    return () => observer.disconnect();
  }, [ref]);
  return shape;
}

/** The widths of the three names: each what it needs, or together at most `room`, yielding to one weighted width. */
export function nameWidths(natural: readonly number[], room: number, names = 'always'): number[] {
  const weight = names === 'always' ? WEIGHT.always : WEIGHT.once;
  const at = (cap: number) => natural.map((n, i) => Math.min(Math.ceil(n), cap * (weight[i] as number)));
  let cap = 0;
  while (cap < 900 && at(cap + 1).reduce((a, b) => a + b, 0) <= room) cap += 1;
  return at(cap).map(Math.floor);
}

/** `before`: how many columns stand between the tick and the names; `after`: between the names and the acts. */
const tracks = (before: number, text: readonly string[], after: number, last: string): string => `28px ${'max-content '.repeat(before)}${text.join(' ')} ${'max-content '.repeat(after)}${last}`;

export function useFittedColumns(ref: RefObject<HTMLElement | null>, on: boolean, content: unknown, names: string): void {
  useLayoutEffect(() => {
    const list = ref.current;
    // With every group closed there is nothing to fit: the stylesheet's tracks spread the heads over the width.
    if (list === null || !on || list.querySelector('.rv-entry') === null) {
      list?.style.removeProperty('grid-template-columns');
      return undefined;
    }
    // Date and number stand before the names; amount and receipt after them, with the VAT when it has a column. The reason stands on either side.
    const front = list.dataset.reason === 'front';
    const before = front ? 3 : 2;
    const after = (list.dataset.vat === 'show' ? 3 : 2) + (front ? 0 : 1);
    const textAt = before + 1;
    let width = -1;
    const fit = () => {
      if (list.clientWidth === width) return;
      width = list.clientWidth;
      list.style.gridTemplateColumns = tracks(before, ['max-content', 'max-content', 'max-content'], after, 'max-content');
      const now = getComputedStyle(list);
      const w = now.gridTemplateColumns.split(' ').map(parseFloat);
      const gap = parseFloat(now.columnGap);
      // No layout (jsdom): the stylesheet's own tracks stay.
      if (w.length < before + after + 5 || w.some((x) => !Number.isFinite(x)) || !Number.isFinite(gap)) {
        list.style.removeProperty('grid-template-columns');
        return;
      }
      const natural = w.slice(textAt, textAt + 3);
      // The outer tracks already hold the rows' own padding.
      const room = list.clientWidth - gap * (w.length - 1) - w.reduce((a, b) => a + b, 0) + natural.reduce((a, b) => a + b, 0);
      list.style.gridTemplateColumns = tracks(before, nameWidths(natural, room, names).map((n) => `${n}px`), after, 'minmax(max-content, 1fr)');
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(list);
    let live = true;
    // Text measured before the font arrived is measured again with it.
    void document.fonts?.ready.then(() => {
      if (!live) return;
      width = -1;
      fit();
    });
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [ref, on, content, names]);
}
