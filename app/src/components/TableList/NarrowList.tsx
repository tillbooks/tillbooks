/**
 * Around a list of documents, for the room it has (`tables.narrow_rows`). First its cells stand closer; where the columns still
 * have no room, every row stands on two lines. On a phone the heads cost no line: one icon beside the search opens them
 * (`NarrowHeads`), and the strip of the filtered ones stands only while a filter is set.
 *
 * Before a list goes to two lines the menu gives it its room, where that is enough (`lib/pageRoom.ts`).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { useListRoom } from '../../lib/pageRoom';
import { usePref } from '../../lib/prefs';
import { PHONE as PHONE_WINDOW, useMedia } from '../../lib/useMedia';
import { HeaderFilterButton, HeaderStrip, type HeaderFilterView, type MoreFilter } from '../HeaderFilter';
import { ListAsks, ListForm, type ListFormName, type RoomAnswer } from './listForm';
import './narrowList.css';

const PHONE = '(max-width: 719px)';
const isPhone = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE).matches;

export interface NarrowListProps<R> {
  /** The width in px the list's columns ask for. */
  room?: number;
  /** The least width with closer cells: below it a name would break. */
  least?: number;
  /** The heads, for the phone's strip. */
  view?: HeaderFilterView<R>;
  more?: readonly MoreFilter[];
  children: ReactNode;
}

export function NarrowList<R>({ room = 880, least = 800, view, more = [], children }: NarrowListProps<R>) {
  const [pref] = usePref<string>('tables.narrow_rows');
  const box = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<ListFormName>('wide');
  const [phone, setPhone] = useState(isPhone);
  const lines = pref !== 'table';
  const { settled, report, turn } = useListRoom();

  // Read before the first paint, so a list never shows in another form first.
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    const read = () => {
      const now = { asks: least, has: () => el.getBoundingClientRect().width };
      const width = now.has() === 0 ? 0 : settled(now);
      report(now);
      if (width > 0) setForm(width >= room ? 'wide' : width >= least || !lines ? 'close' : 'lines');
      setPhone(isPhone());
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [lines, room, least, settled, report, turn]);

  const strip = lines && phone;
  return (
    <ListForm.Provider value={form === 'lines' && phone ? 'phone' : form}>
      <div ref={box} className={['narrow-list', form === 'wide' ? '' : `narrow-list--${form}`, strip ? 'narrow-list--phone' : ''].filter(Boolean).join(' ')}>
        {strip && view !== undefined && view.enabled && <HeaderStrip view={view} more={more} />}
        {children}
      </div>
    </ListForm.Provider>
  );
}

/** The phone's icon for every head, beside the page's search. A person who keeps the table keeps its heads. */
export function NarrowHeads<R>({ view, more = [] }: { view: HeaderFilterView<R>; more?: readonly MoreFilter[] }) {
  const [pref] = usePref<string>('tables.narrow_rows');
  return pref === 'table' ? null : <HeaderFilterButton view={view} more={more} />;
}

/**
 * The same for a list of any columns, which a person chooses: what it asks for is measured (`useListWidths`), its table gives its
 * air by itself, and each column says where it stands on two lines (`TableColumn.line`). A phone has its own rows (`ListRows`).
 */
export function MeasuredList({ children }: { children: ReactNode }) {
  const [pref] = usePref<string>('tables.narrow_rows');
  const { settled, report, turn } = useListRoom();
  const asked = useRef<{ asks: number; least: number; frame: HTMLElement } | null>(null);
  const [lines, setLines] = useState(false);
  const phone = useMedia(PHONE_WINDOW);
  const mayLine = pref !== 'table' && !phone;
  const look = useCallback((): RoomAnswer => {
    const now = asked.current;
    if (now === null || !now.frame.isConnected || now.frame.clientWidth === 0) return { room: 0, lines: false };
    const room = { asks: now.asks, least: now.least, has: () => now.frame.clientWidth };
    const will = settled(room);
    // Columns that may leave do so first: two lines come when not even the others fit.
    setLines(will < now.least);
    report(room);
    return { room: will, lines: mayLine && will < now.least };
  }, [settled, report, mayLine]);
  const say = useCallback(
    (asks: number, least: number, frame: HTMLElement) => {
      asked.current = { asks, least, frame };
      return look();
    },
    [look],
  );
  useEffect(() => void look(), [look, turn]);
  const onLines = lines && mayLine;
  return (
    <ListAsks.Provider value={say}>
      <ListForm.Provider value={onLines ? 'lines' : null}>
        <div className={onLines ? 'narrow-list narrow-list--lines narrow-list--placed' : undefined}>{children}</div>
      </ListForm.Provider>
    </ListAsks.Provider>
  );
}
