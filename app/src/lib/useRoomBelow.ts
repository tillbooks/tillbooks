/**
 * useRoomBelow: a list that always opens BELOW the value it changes. On a low row the page makes the room: the pane the
 * value stands in is scrolled up until the list fits, and where the pane ends too early it gets the missing air for as
 * long as the list is open. The value itself is never scrolled out of the pane.
 *
 * Declared before the placement of the same card, so the card is placed against where its value then stands.
 */
import { useLayoutEffect, type RefObject } from 'react';

const AIR = 8;
const GAP = 4;

/** The pane that scrolls: the first ancestor with more in it than it shows (a table's own sideways scroller is none), else the page's pane. */
function paneOf(el: Element): HTMLElement | null {
  for (let at = el.parentElement; at !== null; at = at.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(at).overflowY) && at.scrollHeight > at.clientHeight + 1) return at;
  }
  return el.closest('main');
}

export function useRoomBelow(ref: RefObject<HTMLElement | null>, anchorRef: RefObject<Element | null>, on: boolean): void {
  useLayoutEffect(() => {
    const [card, anchor] = [ref.current, anchorRef.current];
    if (!on || card === null || anchor === null) return undefined;
    const pane = paneOf(anchor);
    if (pane === null) return undefined;
    const own = pane.style.paddingBottom;
    const air = Number.parseFloat(getComputedStyle(pane).paddingBottom) || 0;
    let added = 0;
    const make = () => {
      const [at, box] = [anchor.getBoundingClientRect(), pane.getBoundingClientRect()];
      const missing = Math.ceil(at.bottom + GAP + card.offsetHeight + AIR - Math.min(window.innerHeight, box.bottom));
      const by = Math.min(missing, Math.floor(at.top - box.top - AIR));
      if (by <= 0) return;
      const short = by - (pane.scrollHeight - pane.clientHeight - pane.scrollTop);
      if (short > 0) {
        added += Math.ceil(short);
        pane.style.paddingBottom = `${air + added}px`;
      }
      pane.scrollTop += by;
    };
    make();
    // The list grows when its lines arrive (the payments, the reasons).
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(make);
    observer?.observe(card);
    return () => {
      observer?.disconnect();
      if (added > 0) pane.style.paddingBottom = own;
    };
  }, [ref, anchorRef, on]);
}
