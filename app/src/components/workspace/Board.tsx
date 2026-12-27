/**
 * THE ONE BOARD (D324): a grid of cards a person moves and sizes. Umsatz and every workspace page stand on it.
 *
 * The board owns the grid, its measuring and the hand: carrying a card with the pointer, the mark that shows where it lands,
 * pulling a corner. It does not own the places: a page computes them (`closeUp.ts` sets cards like words in a line,
 * `grid.ts` gives every box a column and a row) and stores what was done.
 */
import { useCallback, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { follow, scrollAtEdge, scrollerOf } from './follow';
import { useWidth } from './useWidth';
import './workspace.css';

export interface BoardHost {
  /** The grid itself, for the acts that measure it. */
  grid: React.RefObject<HTMLDivElement | null>;
  attach: (el: HTMLDivElement | null) => void;
  width: number;
}

export function useBoardHost(): BoardHost {
  const [measure, width] = useWidth();
  const grid = useRef<HTMLDivElement | null>(null);
  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      grid.current = el;
      measure(el);
    },
    [measure],
  );
  return { grid, attach, width };
}

/** Dropped before or after another card. */
export interface Beside {
  id: string;
  after: boolean;
}

export interface Carried {
  id: string;
  name: string;
  /** Where its name hangs, beside the pointer. */
  x: number;
  y: number;
  to: Beside | null;
  line: CSSProperties | null;
}

/** The nearest other card under the pointer, and the line between the two. */
function besideAt(grid: HTMLElement | null, e: { clientX: number; clientY: number }, id: string): Pick<Carried, 'to' | 'line'> {
  let best: { d: number; q: DOMRect; id: string } | null = null;
  for (const el of grid?.querySelectorAll<HTMLElement>('[data-card]') ?? []) {
    const own = el.dataset.card as string;
    if (own === id) continue;
    const q = el.getBoundingClientRect();
    const d = Math.hypot(Math.max(q.left - e.clientX, 0, e.clientX - q.right), Math.max(q.top - e.clientY, 0, e.clientY - q.bottom) * 1.5);
    if (best === null || d < best.d) best = { d, q, id: own };
  }
  if (best === null) return { to: null, line: null };
  const { q } = best;
  const beside = q.width < (grid?.offsetWidth ?? 0) * 0.9;
  const after = beside ? e.clientX > q.left + q.width / 2 : e.clientY > q.top + q.height / 2;
  return {
    to: { id: best.id, after },
    line: beside ? { left: after ? q.right + 6 : q.left - 9, top: q.top, width: 3, height: q.height } : { left: q.left, top: after ? q.bottom + 6 : q.top - 9, width: q.width, height: 3 },
  };
}

/** Carrying a card among the others: a line shows where it would stand. */
export function useCarry(host: BoardHost, on: { start?: () => void; drop: (id: string, to: Beside) => void }): { carried: Carried | null; carry: (event: ReactPointerEvent, id: string, name: string) => void } {
  const [carried, setCarried] = useState<Carried | null>(null);
  const carry = (event: ReactPointerEvent, id: string, name: string) => {
    if (event.button !== 0) return;
    const scroller = scrollerOf(host.grid.current);
    let to: Beside | null = null;
    follow(event, {
      ...(on.start === undefined ? {} : { start: on.start }),
      move: (e) => {
        scrollAtEdge(scroller, e.clientY);
        const next = besideAt(host.grid.current, e, id);
        to = next.to;
        setCarried({ id, name, x: e.clientX + 14, y: e.clientY + 10, ...next });
      },
      end: (took) => {
        setCarried(null);
        if (took && to !== null) on.drop(id, to);
      },
    });
  };
  return { carried, carry };
}

export interface Pulled {
  width: number;
  height: number;
  /** What the size is called, read aloud too. */
  words: string;
}

/** The outline of the size a card would take, with its name in the corner. */
export function PullOutline({ width, height, words }: Pulled) {
  return (
    <span className="wsp-outline" style={{ inlineSize: width, blockSize: height }}>
      <span aria-live="polite">{words}</span>
    </span>
  );
}

export interface BoardProps {
  host: BoardHost;
  columns: number;
  className?: string;
  /** A card is in the hand. */
  carried?: Carried | null;
  /** Rows of a fixed height for boxes with a place; without it a row is as high as its cards. */
  rows?: boolean;
  children: ReactNode;
}

export function Board({ host, columns, className, carried = null, rows = false, children }: BoardProps) {
  return (
    <>
      <div className={['wsp-board', rows ? 'wsp-board--rows' : '', className ?? '', carried === null ? '' : 'is-dragging'].filter(Boolean).join(' ')} ref={host.attach} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {children}
      </div>
      {carried === null ? null : (
        <div className="wsp-carried" aria-hidden="true">
          {carried.line === null ? null : <span className="wsp-carried__line" style={carried.line} />}
          <span className="wsp-carried__name" style={{ left: carried.x, top: carried.y }}>
            {carried.name}
          </span>
        </div>
      )}
    </>
  );
}
