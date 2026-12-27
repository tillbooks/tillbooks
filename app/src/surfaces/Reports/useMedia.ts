/** Whether a media query holds now. Environments without `matchMedia` (jsdom) read as the ordinary desktop. */
import { useEffect, useState } from 'react';

function matches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => matches(query));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const read = () => setOn(list.matches);
    read();
    list.addEventListener?.('change', read);
    return () => list.removeEventListener?.('change', read);
  }, [query]);
  return on;
}

/** The Studio's phone breakpoint. */
export const PHONE = '(max-width: 767px)';
/** Wide enough for Aktiven beside Passiven with a comparison each (the picked page: at 1920, not at 1512). */
export const WIDE = '(min-width: 1800px)';
/** The same without the shelf beside the sheet: the layout «Reiter» has the room at 1440 already. */
export const WIDE_TABS = '(min-width: 1400px)';
