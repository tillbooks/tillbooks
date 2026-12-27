/**
 * PULLING THE CORNER OF A BOX on the 12-column grid (S26), the same on every page: it snaps to the named widths and to 1 to 3
 * rows, the arrow keys step the same sizes, Escape puts it back, and a corner that is only touched changes nothing.
 * The box itself does not move until the hand lets go: `pulled` is the outline (`PullOutline`) of the size it would take.
 */
import { useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

import type { Pulled } from './Board';
import { follow } from './follow';

/** A quarter, a half, three quarters and the whole line: the smallest box is a quarter. */
export const BOX_WIDTHS = [3, 6, 9, 12] as const;
export const BOX_ROWS = 3;
/** Sideways, a hand that shakes is no pull. */
const STILL = 12;

export interface BoxSize {
  /** Columns of twelve. */
  w: number;
  h: number;
}

export type Landing = (size: { w: number | null; h: number }, gridWidth: number) => { span: number; height: number } | null;

export interface CornerPull {
  box: RefObject<HTMLElement | null>;
  /** What is stored; `w` is null for a box nobody pulled, then its width is measured. */
  size: { w: number | null; h: number };
  /** How many px one row more is, for a box of this height. */
  row: (height: number) => number;
  /** False for a box that always shows the same number of rows. */
  tall?: boolean;
  /** The most rows it has something to show in. */
  most?: number;
  /** The widths this box can take on this page; all of the named ones by default. */
  widths?: readonly number[];
  /** The size in words, on the outline and read aloud. */
  words: (size: BoxSize) => string;
  /** Where a size takes the box to another grid of the page: the columns of twelve and the px it gets there. Null while it stays in this one. */
  lands?: Landing;
  /** `w` stays null while only the rows of a box nobody pulled wider were changed. */
  onSize: (size: { w: number | null; h: number }) => void;
}

export function useCornerPull({ box, size, row, tall = true, most = BOX_ROWS, widths = BOX_WIDTHS, words, lands, onSize }: CornerPull): {
  pulled: Pulled | null;
  onPull: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onStep: (dx: -1 | 0 | 1, dy: -1 | 0 | 1) => void;
} {
  const [pulled, setPulled] = useState<Pulled | null>(null);
  const nearest = (w: number): number => widths.reduce((best, x) => (Math.abs(x - w) < Math.abs(best - w) ? x : best), widths[0] as number);

  /** The box on its grid. A grid of one column (a phone) has no widths to choose. */
  const measured = () => {
    const el = box.current;
    const grid = el?.closest<HTMLElement>('[data-corner-grid]') ?? el?.parentElement;
    if (el === null || el === undefined || grid === null || grid === undefined) return null;
    const css = getComputedStyle(grid);
    const gap = Number.parseFloat(css.columnGap) || 0;
    // The columns stand inside the grid's own padding.
    const inner = grid.clientWidth - (Number.parseFloat(css.paddingLeft) || 0) - (Number.parseFloat(css.paddingRight) || 0);
    const col = Math.max(1, (inner + gap) / 12);
    return { gap, col, grid: inner, one: /^[\d.]+px$/.test(css.gridTemplateColumns), width: el.offsetWidth || el.clientWidth, height: el.offsetHeight || el.clientHeight };
  };
  const heightOf = (h: number): number => (tall ? Math.max(1, Math.min(most, h)) : size.h);
  const done = (w: number | null, h: number) => {
    if (w !== size.w || h !== size.h) onSize({ w, h });
  };

  const onPull = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const at = measured();
    if (at === null || event.button !== 0) return;
    event.preventDefault();
    // The pointer stays the corner's while it is pulled: no other box answers to it on the way.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const step = Math.max(1, row(at.height));
    let last: { w: number | null; h: number } = { ...size };
    follow(event, {
      move: (_event, dx, dy) => {
        const still = at.one || Math.abs(dx) < STILL;
        last = { w: still ? size.w : nearest((at.width + dx + at.gap) / at.col), h: heightOf(Math.round(size.h + dy / step)) };
        const there = lands?.(last, at.grid) ?? null;
        const width = there !== null ? there.span * at.col - at.gap : still ? at.width : (last.w as number) * at.col - at.gap;
        setPulled({
          width,
          height: there?.height ?? Math.max(Math.min(80, at.height), at.height + (last.h - size.h) * step),
          // A width nobody pulls now is said as it is drawn: a stored one can be too narrow for this window.
          words: words({ w: still || last.w === null ? nearest((width + at.gap) / at.col) : last.w, h: last.h }),
        });
      },
      end: (took) => {
        setPulled(null);
        if (took) done(last.w, last.h);
      },
    });
  };

  const onStep = (dx: -1 | 0 | 1, dy: -1 | 0 | 1) => {
    const at = measured();
    if (at === null) return;
    // From the width it has, stored or measured, to the next one there is; at the last one nothing changes.
    const now = (size.w === null ? undefined : widths.find((x) => x >= (size.w as number))) ?? Math.max(BOX_WIDTHS[0], (at.width + at.gap) / at.col);
    const next = dx === 0 || at.one ? undefined : dx > 0 ? widths.find((x) => x > now + 0.5) : widths.findLast((x) => x < now - 0.5);
    done(next ?? size.w, dy === 0 ? size.h : heightOf(size.h + dy));
  };

  return { pulled, onPull, onStep };
}
