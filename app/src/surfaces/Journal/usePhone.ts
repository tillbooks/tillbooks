import { useCallback, useEffect, useState } from 'react';

/** The width at which the shell folds its rail away; the shared column heads fold at the same page widths. */
const QUERY = '(max-width: 719px)';

export function usePhone(): boolean {
  const ask = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia(QUERY).matches;
  const [phone, setPhone] = useState(ask);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(QUERY);
    const on = (): void => setPhone(media.matches);
    media.addEventListener?.('change', on);
    return () => media.removeEventListener?.('change', on);
  }, []);
  return phone;
}

/** Whether the element has at least `least` px across; true until it was measured. */
export function useHasRoom(least: number): readonly [(el: HTMLElement | null) => void, boolean] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [room, setRoom] = useState(true);
  useEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const measure = (): void => setRoom(el.clientWidth === 0 || el.clientWidth >= least);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, least]);
  return [useCallback((next: HTMLElement | null) => setEl(next), []), room];
}
