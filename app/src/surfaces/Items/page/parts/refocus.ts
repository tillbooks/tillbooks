import type { RefObject } from 'react';

/**
 * What held the focus is gone (a closed form, a finished note): the next key press starts from the first of these places that
 * is still on the page, not from the top of it. Asked after React has drawn, because the row itself can be gone by then.
 */
export function refocus(...to: RefObject<HTMLElement | null>[]): void {
  setTimeout(() => {
    const now = document.activeElement;
    if (now !== null && now !== document.body) return;
    to.find((r) => r.current?.isConnected === true)?.current?.focus();
  }, 0);
}
