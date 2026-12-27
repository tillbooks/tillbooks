import { useEffect, useState } from 'react';

const PHONE = '(max-width: 767px)';
/** Beside the menu, the periods leave their steps no room before this width: `Closing.css` folds at the same one. */
const FOLDED = '(max-width: 1199px)';

/** True on a phone's width. */
export function usePhone(): boolean {
  return useWidth(PHONE);
}

/** True where the page «Abschluss» stands in one column: its lists then keep what is read first. */
export function useFolded(): boolean {
  return useWidth(FOLDED);
}

function useWidth(asked: string): boolean {
  const query = () => (typeof window.matchMedia === 'function' ? window.matchMedia(asked) : null);
  const [narrow, setNarrow] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const q = query();
    if (q === null) return;
    const set = () => setNarrow(q.matches);
    q.addEventListener('change', set);
    return () => q.removeEventListener('change', set);
  }, [asked]);
  return narrow;
}
