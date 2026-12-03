/**
 * UI pilot (owner, 21.11.2026, round 2 and 3): a clicked row opens below itself and does not move. When opening it
 * closes another row above it, the page would jump up by that row's height; the scroll position takes the jump back
 * so the clicked row stays under the cursor.
 *
 * `remember(el)` notes where the row stands before the change; after the next commit (the layout effect keyed on
 * `key`) the nearest scrolling box (or the window) scrolls by however far the row moved.
 */
import { useCallback, useLayoutEffect, useRef } from 'react';

/** The nearest ancestor that scrolls vertically, or the window. */
export function scrollParentOf(el: HTMLElement | null): HTMLElement | Window {
  let at = el?.parentElement ?? null;
  while (at !== null && at !== document.body && at !== document.documentElement) {
    const style = window.getComputedStyle(at);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && at.scrollHeight > at.clientHeight) return at;
    at = at.parentElement;
  }
  return window;
}

export function useKeepRowInPlace(key: unknown): (el: HTMLElement | null) => void {
  const pending = useRef<{ el: HTMLElement; top: number } | null>(null);
  useLayoutEffect(() => {
    const p = pending.current;
    pending.current = null;
    if (p === null || !p.el.isConnected) return;
    const delta = p.el.getBoundingClientRect().top - p.top;
    if (delta === 0) return;
    const box = scrollParentOf(p.el);
    if (box === window) window.scrollBy(0, delta);
    else (box as HTMLElement).scrollTop += delta;
  }, [key]);
  return useCallback((el: HTMLElement | null) => {
    pending.current = el === null ? null : { el, top: el.getBoundingClientRect().top };
  }, []);
}

/** The row line of a Vorschlag on the page, by its action id. */
export function rowLineOf(actionId: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>('.pl[data-action-id]')) {
    if (el.dataset.actionId === actionId) return el.querySelector<HTMLElement>('.bz-row') ?? el;
  }
  return null;
}
