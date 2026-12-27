/**
 * The room a tab of the item page has. The page answers to its own width and not only to the window's: beside a chat or an
 * open panel a wide window leaves a tab as little room as a phone (`page.css`, the container `ipage-tab`).
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

/** The same width as `@container ipage-tab (max-width: 560px)` in the tabs' styles. */
const NARROW = 560;
/** The same width as `@container ipage-tab (max-width: 780px)`: a table fits, but not every fact in a column of its own. */
const TIGHT = 780;
type Room = 'wide' | 'tight' | 'narrow';
const RoomOf = createContext<Room>('wide');

export function TabRoom({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<Room>('wide');
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const look = (width: number) => setRoom(width <= 0 || width > TIGHT ? 'wide' : width > NARROW ? 'tight' : 'narrow');
    look(el.clientWidth);
    const watch = new ResizeObserver(() => look(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return (
    <div ref={ref} className="ipage-tab__room">
      <RoomOf.Provider value={room}>{children}</RoomOf.Provider>
    </div>
  );
}

const QUERY = '(max-width: 767px)';
const media = (): MediaQueryList | null => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(QUERY) : null);
const subscribe = (changed: () => void): (() => void) => {
  const m = media();
  m?.addEventListener?.('change', changed);
  return () => m?.removeEventListener?.('change', changed);
};

/** Too little room for a table: on a phone, or where the tab itself is as narrow. */
export function useNarrow(): boolean {
  const phone = useSyncExternalStore(subscribe, () => media()?.matches === true, () => false);
  return useContext(RoomOf) === 'narrow' || phone;
}

/** Room for a table, but a second fact of its first column stands under it and not beside it. */
export function useTight(): boolean {
  return useContext(RoomOf) === 'tight';
}
