/**
 * Is the Studio on a phone? The Anlagen layout C (`assets.page_layout = split`) falls back to the list there, the
 * asset its own view. Reads the same 760px breakpoint the area's stylesheet uses; without `matchMedia` (a test
 * runner) it answers no.
 */
import { useEffect, useState } from 'react';

export const PHONE_QUERY = '(max-width: 760px)';

export function usePhone(): boolean {
  const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null;
  const [phone, setPhone] = useState(media?.matches === true);
  useEffect(() => {
    if (media === null) return undefined;
    const on = () => setPhone(media.matches);
    on();
    media.addEventListener('change', on);
    return () => media.removeEventListener('change', on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return phone;
}
