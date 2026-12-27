/**
 * THE LINES OF AN OPENED ROW (the owner's pick of 24.12.2026, «Lines on the list's columns»): everything an opened row
 * holds is one line on the columns of the list it stands in. What it is, its detail, its date, its amount and its one
 * act stand under the list's own columns, so an amount reads under the amounts of the list and every button starts at
 * the same place. The main act is the first line.
 *
 * The list says which of its columns carries which part (`columns`). `RowLines` reads where those columns stand from the
 * head of the table it is in and lays every line out on them. Where the list has no such columns, where a person moved
 * them out of this order, or where one is too narrow for the field under it, the lines keep the same five parts on a
 * grid of their own: nothing is squeezed. On a phone a line is two lines: what and detail left, amount and act right.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import './RowLines.css';

export type LinePart = 'what' | 'detail' | 'date' | 'amount' | 'act';

/** The key of the list's column each part stands under. */
export type LineColumns = Record<LinePart, string>;

/** The least room a part needs under its column, in px: below it the lines take their own grid. */
const LEAST = { what: 64, detail: 144, date: 128, amount: 104, act: 128 } as const;
/** The room an amount field takes, to the left of the right edge of the list's amounts. */
const AMOUNT = 120;
/** Narrower than this, five parts do not stand side by side. */
const STACK_BELOW = 620;

/**
 * The tracks of the five parts on the columns of a list: the room before the first part, then the width of each, the
 * act taking what is left. Null where the columns do not carry the parts in their order or with their least room.
 * `edges` are the left and right edge of each part's column, measured from the left of the lines.
 */
export function tracksOn(edges: Record<LinePart, { left: number; right: number }> | null, width: number, amountRoom: number = AMOUNT): number[] | null {
  if (edges === null) return null;
  const what = edges.what.left;
  const detail = edges.detail.left;
  const date = edges.date.left;
  // An amount stands flush right under the amounts of the list; its field may take room from the date's column.
  const amountEnd = edges.amount.right;
  const amount = Math.min(edges.amount.left, amountEnd - amountRoom);
  const act = Math.max(edges.act.left, amountEnd);
  const tracks = [what, detail - what, date - detail, amount - date, amountEnd - amount, width - act];
  const gapBeforeAct = act - amountEnd;
  if (what < 0 || tracks[1]! < LEAST.what || tracks[2]! < LEAST.detail || tracks[3]! < LEAST.date || tracks[4]! < LEAST.amount || tracks[5]! < LEAST.act) return null;
  return [...tracks.slice(0, 5), gapBeforeAct, tracks[5]!].map((n) => Math.round(n * 100) / 100);
}

const Phone = createContext(false);

export interface RowLinesProps {
  /** Which column of the list each part stands under. Without it the lines keep their own grid. */
  columns?: LineColumns | undefined;
  phone?: boolean;
  /** The least room of an amount field, in px, where a list is narrower than 120 allows. */
  amountRoom?: number;
  className?: string;
  children: ReactNode;
}

export function RowLines({ columns, phone = false, amountRoom, className, children }: RowLinesProps) {
  const el = useRef<HTMLDivElement>(null);
  const [tracks, setTracks] = useState<number[] | null>(null);
  const keys = columns === undefined ? '' : [columns.what, columns.detail, columns.date, columns.amount, columns.act].join(' ');

  /** Too little room for five parts side by side: the lines stand as on a phone. */
  const [tight, setTight] = useState(false);
  const stacked = phone || tight;

  useLayoutEffect(() => {
    const host = el.current;
    if (host === null) return;
    const table = host.closest('table');
    const read = () => {
      const from = host.getBoundingClientRect();
      // 0 is a host that is not laid out (a test without a layout): it says nothing about room.
      const small = from.width > 0 && from.width < STACK_BELOW;
      setTight(small);
      if (table === null || columns === undefined || phone || small) {
        setTracks(null);
        return;
      }
      const edgeOf = (key: string) => {
        const th = table.querySelector<HTMLElement>(`:scope > thead > tr > th[data-col-key="${CSS.escape(key)}"]`);
        if (th === null) return null;
        const box = th.getBoundingClientRect();
        const style = getComputedStyle(th);
        return { left: box.left + (parseFloat(style.paddingLeft) || 0) - from.left, right: box.right - (parseFloat(style.paddingRight) || 0) - from.left };
      };
      const edges = { what: edgeOf(columns.what), detail: edgeOf(columns.detail), date: edgeOf(columns.date), amount: edgeOf(columns.amount), act: edgeOf(columns.act) };
      const all = Object.values(edges).every((e) => e !== null) ? (edges as Record<LinePart, { left: number; right: number }>) : null;
      const next = tracksOn(all, from.width, amountRoom);
      setTracks((was) => (was?.join() === next?.join() ? was : next));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(read);
    watch.observe(host);
    if (table !== null) watch.observe(table);
    // A column pulled wider leaves the table as wide as it was: the heads say it.
    table?.querySelectorAll(':scope > thead > tr > th[data-col-key]').forEach((th) => watch.observe(th));
    return () => watch.disconnect();
    // The keys, not the object: a list builds its columns anew on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, phone, amountRoom]);

  const style = tracks === null ? undefined : ({ '--row-lines': tracks.map((n) => `${n}px`).join(' ') } as CSSProperties);
  return (
    <Phone.Provider value={stacked}>
      <div ref={el} className={['row-lines', className].filter(Boolean).join(' ')} data-on={tracks === null ? 'own' : 'list'} data-phone={stacked || undefined} style={style}>
        {children}
      </div>
    </Phone.Provider>
  );
}

export interface RowLineProps {
  what?: ReactNode;
  detail?: ReactNode;
  date?: ReactNode;
  amount?: ReactNode;
  act?: ReactNode;
  /** `main`: the line of the main act, with its fields. `sum`: what remains, said strong. */
  tone?: 'main' | 'sum';
  /** A note under the line, over its full width (an error, what changed). */
  below?: ReactNode;
  className?: string;
}

/** One line: what, detail, date, amount, act. A part left out leaves its place empty, so the others stay in theirs. */
export function RowLine({ what, detail, date, amount, act, tone, below, className }: RowLineProps) {
  const phone = useContext(Phone);
  const name = ['row-line', tone === undefined ? '' : `row-line--${tone}`, className].filter(Boolean).join(' ');
  if (phone && tone !== 'main') {
    return (
      <div className={name}>
        <span className="row-line-text">
          <span>
            {what}
            {/* Words follow after a comma; a mark (a tick with its word) follows after a space, as on the picked page. */}
            {what !== undefined && what !== null && detail !== undefined && detail !== null && detail !== '' ? (typeof detail === 'string' || typeof detail === 'number' ? ', ' : ' ') : ''}
            {detail}
          </span>
          {date !== undefined && date !== null && <span className="row-line-date t-num">{date}</span>}
        </span>
        <span className="row-line-end">
          {amount !== undefined && amount !== null && <span className="t-num">{amount}</span>}
          {act}
        </span>
        {below}
      </div>
    );
  }
  return (
    <div className={name}>
      <span className="row-line-what">{what}</span>
      <span className="row-line-detail">{detail}</span>
      <span className="row-line-date t-num">{date}</span>
      <span className="row-line-amount t-num">{amount}</span>
      <span className="row-line-act">{act}</span>
      {below !== undefined && below !== null && below !== false && <div className="row-line-below">{below}</div>}
    </div>
  );
}
