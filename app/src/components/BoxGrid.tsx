/**
 * THE GRID OF BOXES A PERSON SIZES BY THEIR CORNER (owner, 24.12.2026), over the shared `SortableList`. While nobody pulled a
 * box in it, the page's own CSS lays it out and nothing changes. From the first pulled box on it has twelve columns (S26) and
 * closes up without a hole, as Insights does (`closeUp.ts`); a box nobody pulled counts as wide as the page shows it, and
 * gives and takes so that a pulled one has the width it was pulled to.
 *
 * A row more is `ROW_PX` more of what the box shows (a taller line, taller bars, more rows of a list), never an empty stretch:
 * what stands in a box reads `BoxRows` and draws itself that much taller.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';

import { SortableList, type SortableListProps } from './SortableList';
import { bandLine, type BandJoin } from './workspace/bandLine';
import { layoutBoard, type Placed } from './workspace/closeUp';
import { BOX_WIDTHS } from './workspace/useCornerPull';
import { useWidth } from './workspace/useWidth';

const GAP = 16;
/** Under this a quarter is too narrow to read: a box is a half or the whole line (as `columnsFor` on Insights). */
const FINE = 880;
const HALVES = [6, 12] as const;
/** Column counts that part twelve evenly. */
const EVEN = [6, 4, 3, 2, 1] as const;

/** How many columns a page shows for boxes of at least `min` px, as `repeat(auto-fill, minmax(min, 1fr))` would. */
export function columnsShown(width: number, min: number, gap = GAP): number {
  const fit = Math.max(1, Math.floor((width + gap) / (min + gap)));
  return EVEN.find((n) => n <= fit) ?? 1;
}

/** The width from which a quarter is at least `min` px wide: from there on a box may be one. */
const fineFor = (min: number, gap = GAP): number => 4 * min + 3 * gap;

/** The columns of twelve box `id` gets among `boxes`, in a grid that shows at most `cap` columns of at least `min` px. */
export function spanAmong(id: string, boxes: readonly Box[], width: number, min: number, cap: number): number {
  const columns = Math.min(cap, columnsShown(width, min));
  if (columns === 1) return 12;
  return placesOf(boxes, columns, width, fineFor(min))?.get(id)?.span ?? 12 / columns;
}

/** The size a person pulled a box to; `own` is what it takes without: columns of the page, or the whole row. */
export interface BoxSized {
  c?: number;
  r?: number;
  own: 1 | 2 | 'row';
}

export interface Box extends BoxSized {
  id: string;
  /** It has nothing more to show when it is higher, so it stays out of a high line where that can be. */
  still?: boolean;
  /** The rows of a key figure it is high before anybody pulls it: a chart card is two. 1 when absent. */
  base?: number;
  /** The least width it can be read at, in columns of twelve. */
  least?: number;
}

/** The widths a box can take in a grid this wide: the ones its corner offers are the ones it gets. */
export function widthsFor(width: number, least = 3, fine = FINE): readonly number[] {
  // `fine` is 0 where nothing stands beside the box: no line has to close, so three quarters is offered at any width.
  return (width >= fine ? BOX_WIDTHS : HALVES).filter((w) => w >= least);
}

/** The columns of twelve a box takes on a page that shows `columns`; a stored width that does not exist here is the next wider. */
export function spanOf(size: BoxSized, columns: number, widths: readonly number[] = BOX_WIDTHS): number {
  const { c } = size;
  if (c === undefined) return size.own === 'row' ? 12 : Math.min(12, (size.own * 12) / columns);
  return widths.find((w) => w >= c) ?? 12;
}

/** Where the boxes stand once one of them was pulled; null while the page's own CSS lays them out. */
export function placesOf(boxes: readonly Box[], columns: number, width = FINE, fine = FINE): Map<string, Placed> | null {
  if (!boxes.some((b) => b.c !== undefined || b.r !== undefined)) return null;
  return layoutBoard(
    boxes.map((b) => {
      const widths = widthsFor(width, b.least, fine);
      return {
        id: b.id,
        w: spanOf(b, columns, widths),
        h: (b.base ?? 1) + (b.r ?? 1) - 1,
        still: b.still === true,
        // A box nobody sized makes room for the ones somebody did, but not one that has the whole line for itself.
        loose: b.c === undefined && b.own !== 'row',
        min: widths[0] ?? 12,
      };
    }),
    12,
  );
}

interface Laid {
  places: Map<string, Placed> | null;
  /** One column: the boxes stand below each other, only their height was chosen. */
  one: boolean;
  /** Every box is as high as its own content, whatever stands beside it. */
  own: boolean;
  /** The width of the grid, in px, and the one from which a quarter can be read. */
  width: number;
  fine: number;
  /** The least width of the one box in it. */
  least?: number;
  /** A band stands under the line of this box: its line, where the grid says where every box stands. */
  band?: { under: string; row: number; after: string; joined: BandJoin } | { under: string };
}

const BoxPlaces = createContext<Laid>({ places: null, one: false, own: false, width: FINE, fine: FINE });

/** The place of a box in its grid, its rows, and the widths it can take there. */
export function useBoxPlace(id: string, { r = 1, base = 1, least = 3 }: Partial<Box> = {}): { style: CSSProperties; rows: { own: number; room: number; fills: boolean }; widths: readonly number[] } {
  const { places, one, own, width, fine, least: all } = useContext(BoxPlaces);
  const place = places?.get(id);
  const ownRows = place === undefined ? 1 : r;
  const room = place === undefined ? 1 : one || own ? r : place.room - base + 1;
  const fills = place !== undefined && !one && !own;
  const rows = useMemo(() => ({ own: ownRows, room, fills }), [ownRows, room, fills]);
  return {
    style: place === undefined || one ? {} : { gridColumn: `${place.col} / span ${place.span}`, gridRow: `${place.row} / span ${place.rows}` },
    rows,
    widths: widthsFor(width, all ?? least, fine),
  };
}

/** A cell that is no box of the person's («+ Karte»), closing up with the others. */
export function BoxCell({ id, className, children }: { id: string; className: string; children: ReactNode }) {
  const { style } = useBoxPlace(id);
  return (
    <li className={className} style={style} data-arrive-key={id}>
      {children}
    </li>
  );
}

/** Where a band stands: the box it follows in the reading order, and how it meets its box. */
export interface BandPlace {
  after: string;
  joined: BandJoin;
}

const sameTop = (a: number, b: number): boolean => Math.abs(a - b) <= 1;

/**
 * THE BAND UNDER A BOX of a grid (`bandUnder` on the grid names the box): a cell over the full width on the line right
 * under the line its box stands in. Where the grid says where every box stands, it says the band's line too. Where the
 * page's own CSS lays the boxes out, the band reads the line of its box and takes the next one: the boxes of the lines
 * above stay where they are, the ones below move down.
 *
 * `onPlaced` says which box the band follows, so the page can put it there in the reading order, and how it meets its box.
 */
export function BandCell({ className, onPlaced, children }: { className?: string; onPlaced?: (place: BandPlace | null) => void; children: ReactNode }) {
  const { band } = useContext(BoxPlaces);
  const el = useRef<HTMLLIElement | null>(null);
  const under = band?.under ?? null;
  const said = band !== undefined && 'row' in band ? band : null;
  const [read, setRead] = useState<{ row: number; after: string; joined: BandJoin } | null>(null);

  useLayoutEffect(() => {
    const node = el.current;
    const list = node?.parentElement ?? null;
    if (said !== null || under === null || node === null || list === null) return undefined;
    const measure = () => {
      const cells = ([...list.children] as HTMLElement[]).filter((c) => c !== node);
      const box = cells.find((c) => c.getAttribute('data-slot') === under);
      if (box === undefined) return;
      // The lines the boxes make without the band: its own line never counts, so one reading is enough.
      const tops: number[] = [];
      for (const c of cells) if (!tops.some((t) => sameTop(t, c.offsetTop))) tops.push(c.offsetTop);
      tops.sort((a, b) => a - b);
      const line = cells.filter((c) => sameTop(c.offsetTop, box.offsetTop));
      const row = tops.findIndex((t) => sameTop(t, box.offsetTop)) + 2;
      const after = line[line.length - 1]?.getAttribute('data-slot') ?? under;
      const bottom = Math.max(...line.map((c) => c.offsetTop + c.offsetHeight));
      const touches = box.offsetTop + box.offsetHeight >= bottom - 1;
      const atStart = box.offsetLeft <= 1;
      const atEnd = box.offsetLeft + box.offsetWidth >= list.clientWidth - 1;
      const joined: BandJoin = !touches ? 'none' : atStart && atEnd ? 'both' : atStart ? 'start' : atEnd ? 'end' : 'middle';
      setRead((was) => (was !== null && was.row === row && was.after === after && was.joined === joined ? was : { row, after, joined }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(measure);
    seen.observe(list);
    return () => seen.disconnect();
  });

  const place = said ?? read;
  const after = place?.after;
  const joined = place?.joined;
  useEffect(() => {
    onPlaced?.(after === undefined || joined === undefined ? null : { after, joined });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the page's callback is not what changes
  }, [after, joined]);
  useEffect(() => () => onPlaced?.(null), []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <li ref={el} className={className} style={{ gridColumn: '1 / -1', ...(place === null ? {} : { gridRow: place.row }) }} data-band-cell="">
      {children}
    </li>
  );
}

interface GridOf {
  /** Everything that stands in the grid, in its order. */
  boxes: readonly Box[];
  /** The least width of a box, in px, as the page's CSS has it. */
  min: number;
  /** The columns of a wide window (80rem and more), where the page's CSS names them. */
  wide?: number;
  /** The most columns the page's CSS shows, where it counts them by the width of the grid alone. */
  cap?: number;
  /** Boxes as high as their own content (`overview.item_height = content`), not as their line. */
  ownHeight?: boolean;
  /** The gap of the grid, in px. */
  gap?: number;
  /** The least width of a quarter, in px, where its content needs more than the columns of the page give; `min` when absent. */
  quarter?: number;
  /** For a box that stands alone in its grid: the columns the page's CSS gives that grid. Every width of `min` px and more is offered. */
  alone?: number;
  /** The box whose figures stand open in a band under its line (`BandCell`); what stood below moves down by that line. */
  bandUnder?: string | null;
}

export interface BoxGridProps extends SortableListProps, GridOf {}

/** Where the boxes of a grid stand, as wide as it is now: `measure` and `style` go on the grid, `laid` to its boxes. */
function useLaid({ boxes, min, wide, cap, ownHeight = false, gap = GAP, quarter = min, alone, bandUnder = null }: GridOf): { measure: (el: HTMLElement | null) => void; laid: Laid; style: CSSProperties } {
  const [measure, width] = useWidth();
  const page = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const shown = alone ?? (wide !== undefined && page >= 1280 ? wide : Math.min(cap ?? 12, columnsShown(width, min, gap)));
  const fine = alone !== undefined ? 0 : cap === undefined ? FINE : fineFor(quarter, gap);
  // On a phone every box has the whole width and the height of what it says: no size counts there.
  const phone = page <= 640;
  const least = alone === undefined ? undefined : (BOX_WIDTHS.find((w) => ((width + gap) * w) / 12 - gap >= min) ?? 12);
  const sized = least === undefined ? boxes : boxes.map((b) => ({ ...b, least }));
  const key = JSON.stringify(sized.map(({ id, c, r, own, still, base, least }) => [id, c, r, own, still, base, least]));
  const laid = useMemo<Laid>(
    () => {
      const places = phone ? null : placesOf(sized, shown, width, fine);
      const base = { one: shown === 1, own: ownHeight, width, fine, ...(least === undefined ? {} : { least }) };
      if (bandUnder === null) return { places, ...base };
      // Where the grid says where every box stands, it says where the band stands too; elsewhere the band measures.
      const line = places === null || shown === 1 ? null : bandLine(places, bandUnder, 12);
      return line === null ? { places, ...base, band: { under: bandUnder } } : { places: line.places, ...base, band: { under: bandUnder, row: line.row, after: line.after, joined: line.joined } };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is what `sized` says
    [key, shown, phone, ownHeight, width, fine, least, bandUnder],
  );
  return { measure, laid, style: laid.places === null || laid.one ? {} : { gridTemplateColumns: 'repeat(12, minmax(0, 1fr))' } };
}

export function BoxGrid({ boxes, min, wide, cap, ownHeight, gap, bandUnder, style, listRef, ...list }: BoxGridProps) {
  const { measure, laid, style: twelve } = useLaid({ boxes, min, ...(wide === undefined ? {} : { wide }), ...(cap === undefined ? {} : { cap }), ...(ownHeight === undefined ? {} : { ownHeight }), ...(gap === undefined ? {} : { gap }), ...(bandUnder === undefined ? {} : { bandUnder }) });
  const attach = useCallback(
    (el: HTMLElement | null) => {
      measure(el);
      if (typeof listRef === 'function') listRef(el);
      else if (listRef !== null && listRef !== undefined) (listRef as { current: HTMLElement | null }).current = el;
    },
    [listRef, measure],
  );
  return (
    <BoxPlaces.Provider value={laid}>
      <SortableList {...list} style={{ ...style, ...twelve }} listRef={attach as Ref<HTMLElement>} />
    </BoxPlaces.Provider>
  );
}

/** The same grid for boxes that are sized and not moved: a strip of key figures, a chart. */
export function StillGrid({ boxes, min, cap, gap, quarter, alone, as: Tag = 'div', children, ...rest }: GridOf & { as?: 'div' | 'dl' | 'section'; className?: string; role?: string; 'aria-label'?: string; children: ReactNode }) {
  const { measure, laid, style } = useLaid({ boxes, min, cap: cap ?? 12, ...(quarter === undefined ? {} : { quarter }), ...(alone === undefined ? {} : { alone }), ...(gap === undefined ? {} : { gap }) });
  return (
    <BoxPlaces.Provider value={laid}>
      <Tag {...rest} ref={measure} style={style}>
        {children}
      </Tag>
    </BoxPlaces.Provider>
  );
}
