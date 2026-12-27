/**
 * Is the Studio on a phone? The accounts then keep one figure per row, the Saldo, and their entries one amount.
 * Without `matchMedia` (a test runner) it answers no.
 */
import { useEffect, useState } from 'react';

const PHONE_QUERY = '(max-width: 600px)';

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
