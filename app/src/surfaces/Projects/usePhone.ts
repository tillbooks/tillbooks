/**
 * Whether the page renders for a phone (below 768px, the Studio's phone breakpoint). Projekte und Zeit draw their
 * lists as two-line rows there instead of a squeezed desktop table (UI pass 25.11.2026, STOP 3 B3). Guarded for
 * environments without `matchMedia` (jsdom): those read as a desktop.
 */
import { useEffect, useState } from 'react';

const QUERY = '(max-width: 767px)';

function matches(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(QUERY).matches;
}

export function usePhone(): boolean {
  const [phone, setPhone] = useState(matches);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(QUERY);
    const on = () => setPhone(list.matches);
    on();
    list.addEventListener?.('change', on);
    return () => list.removeEventListener?.('change', on);
  }, []);
  return phone;
}
