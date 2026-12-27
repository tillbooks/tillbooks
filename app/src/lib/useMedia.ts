import { useSyncExternalStore } from 'react';

/** The Studio's phone: the rail is gone, the bar stands at the bottom. */
export const PHONE = '(max-width: 767px)';

const list = (query: string): MediaQueryList | null => (typeof window === 'undefined' || typeof window.matchMedia !== 'function' ? null : window.matchMedia(query));

/** Whether a media query holds, live. False where there is no window to ask (jsdom). */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const media = list(query);
      media?.addEventListener?.('change', listener);
      return () => media?.removeEventListener?.('change', listener);
    },
    () => list(query)?.matches === true,
    () => false,
  );
}
