/**
 * THE BOXES OF A PAGE WITHOUT AN ARRANGEMENT (owner, 24.12.2026: every box with a key figure or a chart is sized by its corner):
 * a strip of key figures, one chart. They stand where the page puts them and are only sized. Until somebody pulls a corner the
 * page's own CSS lays them out and nothing changes. The sizes are the person's own, one preference for every such page
 * (`appearance.box_sizes`), stored at once and without a word.
 */
import { createContext, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

import { useT } from '../i18n';
import { usePref, type PrefValue } from '../lib/prefs';
import { BoxCorner, type SizeTo } from './BoxCorner';
import { StillGrid, useBoxPlace, type Box } from './BoxGrid';
import { BoxRows } from './workspace/boxRows';
import { BOX_ROWS, BOX_WIDTHS } from './workspace/useCornerPull';
import './SizedBoxes.css';

type Size = { c?: number; r?: number };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The stored size of a box; anything no corner can give is no size. */
export function sizeOf(all: unknown, page: string, id: string): Size {
  const boxes = isObject(all) ? all[page] : undefined;
  const raw = isObject(boxes) ? boxes[id] : undefined;
  if (!isObject(raw)) return {};
  return {
    ...(BOX_WIDTHS.some((w) => w === raw.c) ? { c: raw.c as number } : {}),
    ...(Number.isInteger(raw.r) && (raw.r as number) > 1 && (raw.r as number) <= BOX_ROWS ? { r: raw.r as number } : {}),
  };
}

/** `all` with one box sized, every other box and page as it was. */
export function withSize(all: unknown, page: string, id: string, to: { w: number | null; h: number }): PrefValue {
  const pages = isObject(all) ? all : {};
  const boxes = isObject(pages[page]) ? pages[page] : {};
  return { ...pages, [page]: { ...boxes, [id]: { ...(to.w === null ? {} : { c: to.w }), ...(to.h > 1 ? { r: to.h } : {}) } } } as PrefValue;
}

export interface SizedBoxesProps {
  /** The page in the preference. */
  page: string;
  /** Every box of the grid, in its order. */
  boxes: readonly Omit<Box, 'c' | 'r'>[];
  /** The least width of a box, the most columns and the gap, as the page's CSS has them. */
  min: number;
  cap?: number;
  gap?: number;
  /** See `BoxGrid`: the least px of a quarter; the columns of a grid that holds one box. */
  quarter?: number;
  alone?: number;
  as?: 'div' | 'dl' | 'section';
  className?: string;
  role?: string;
  'aria-label'?: string;
  children: ReactNode;
}

const Sized = createContext<{ boxes: readonly Box[]; onSize: (id: string, name: string) => SizeTo }>({ boxes: [], onSize: () => () => undefined });

export function SizedBoxes({ page, boxes, children, ...grid }: SizedBoxesProps) {
  const t = useT();
  const [sizes, setSizes] = usePref<PrefValue>('appearance.box_sizes');
  const [said, setSaid] = useState('');
  const sized = boxes.map((b) => ({ ...b, ...sizeOf(sizes, page, b.id) }));
  const key = JSON.stringify(sized);
  const value = useMemo(
    () => ({
      boxes: sized,
      onSize:
        (id: string, name: string): SizeTo =>
        (to, words) => {
          void setSizes((all) => withSize(all, page, id, to));
          setSaid(t('dashboard.edit.announce.sized', { name, size: words }));
        },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is what `sized` says
    [key, page, setSizes, t],
  );
  return (
    <Sized.Provider value={value}>
      <StillGrid {...grid} boxes={sized}>
        {children}
      </StillGrid>
      <p className="visually-hidden" aria-live="polite">
        {said}
      </p>
    </Sized.Provider>
  );
}

/** One box of the grid. Its corner is handed to `children`, so it can stand where the markup allows a button (the `dd` of a `dl`). */
export function SizedBox({ id, name, most = 1, className, children, ...rest }: { id: string; name: string; most?: number; className: string; 'data-status'?: string; children: (corner: ReactNode) => ReactNode }) {
  const { boxes, onSize } = useContext(Sized);
  const box = useRef<HTMLDivElement | null>(null);
  const size = boxes.find((b) => b.id === id) ?? { own: 1 as const };
  const { style, rows, widths } = useBoxPlace(id, size);
  return (
    <div {...rest} ref={box} className={`${className} sized-box`} style={style} data-box={id}>
      <BoxRows.Provider value={rows}>{children(<BoxCorner box={box} name={name} size={size} most={most} widths={widths} onSize={onSize(id, name)} />)}</BoxRows.Provider>
    </div>
  );
}
