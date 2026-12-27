/** True on a phone's width: the list of «Satzänderung prüfen» then keeps what is read first. */
import { useEffect, useState } from 'react';

const PHONE = '(max-width: 767px)';

export function usePhone(): boolean {
  const query = () => (typeof window.matchMedia === 'function' ? window.matchMedia(PHONE) : null);
  const [narrow, setNarrow] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const q = query();
    if (q === null) return;
    const set = () => setNarrow(q.matches);
    q.addEventListener('change', set);
    return () => q.removeEventListener('change', set);
  }, []);
  return narrow;
}
