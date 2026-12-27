/**
 * useKeepInView: the ONE mechanism that keeps a popup fully visible.
 *
 * THE DEFECT CLASS. A popup placed by CSS alone (`position: absolute` with a fixed side) knows nothing
 * about the room it has. The MWST period menu was anchored `right: 0` to a trigger that later moved to
 * the left of the header, so its left half hung past the main pane and was cut off. The fix for that
 * one rule would have fixed one popup; the class is "a popup with no check against the visible area".
 *
 * WHAT IT DOES. After the popup has rendered and BEFORE paint (a layout effect), it measures the popup,
 * works out the visible box (the viewport intersected with every ancestor that clips, minus a margin)
 * and moves the popup back inside it:
 *   - it shifts the popup with the individual `translate` property, so the CSS placement stays the
 *     default and a popup that already fits is never touched;
 *   - a popup larger than the visible box is capped (`max-width` / `max-height`) and scrolls inside;
 *   - a popup that hangs below its anchor and has no room there flips ABOVE the anchor, but only when
 *     there is more room above (a dropdown opens below its trigger and never covers it otherwise);
 *   - it recomputes on resize, on scroll (capture) and when the popup itself changes size, and it puts
 *     everything back when the popup closes.
 *
 * The clamp lives in `keepInView` so a primitive that positions itself from the trigger rect (the
 * portaled Select, the overflow menu) can run the very same function as its safety net on the second
 * axis, instead of growing a second implementation. `test/style`-style convention guard
 * `popup-in-view.test.ts` fails a popup rule that is in neither camp.
 */
import { useLayoutEffect, type RefObject } from 'react';

/** The air kept between a popup and the edge of what is visible. */
export const KEEP_IN_VIEW_MARGIN = 8;

/** Below this much room a flip or a cap is pointless: shifting over the trigger beats a sliver. */
const MIN_USEFUL_HEIGHT = 160;

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** What `keepInView` did to one popup, so a test (and the probe) can read it back. */
export interface Placement {
  dx: number;
  dy: number;
  maxWidth: number | null;
  maxHeight: number | null;
  flipped: boolean;
}

/** The overflow values that cut a descendant off (an empty string is an unstyled element: it clips nothing). */
const CLIPS = /^(hidden|auto|scroll|clip|overlay)$/;

const NONE: Placement = { dx: 0, dy: 0, maxWidth: null, maxHeight: null, flipped: false };

type Applied = { translate: string; maxWidth: string; maxHeight: string; overflowY: string };
type Saved = { orig: Applied; applied: Applied };
const state = new WeakMap<HTMLElement, Saved>();

/**
 * The box the popup may occupy: the viewport, intersected with every ancestor whose overflow clips it
 * on that axis. A popup in `position: fixed` is clipped by nothing but the viewport. For an absolutely
 * positioned popup the walk starts at its containing block (`offsetParent`): an overflow container
 * between the popup and its containing block does not clip it, one at or above it does.
 */
export function visibleBox(el: HTMLElement): Box {
  const doc = document.documentElement;
  const vw = doc.clientWidth > 0 ? Math.min(window.innerWidth, doc.clientWidth) : window.innerWidth;
  const vh = window.innerHeight;
  const box: Box = { left: 0, top: 0, right: vw, bottom: vh };
  if (getComputedStyle(el).position === 'fixed') return box;
  let node: HTMLElement | null = el.offsetParent instanceof HTMLElement ? el.offsetParent : el.parentElement;
  while (node !== null && node !== document.documentElement) {
    const cs = getComputedStyle(node);
    const clipX = CLIPS.test(cs.overflowX);
    const clipY = CLIPS.test(cs.overflowY);
    if (clipX || clipY) {
      const r = node.getBoundingClientRect();
      if (clipX) {
        box.left = Math.max(box.left, r.left);
        box.right = Math.min(box.right, r.right);
      }
      if (clipY) {
        box.top = Math.max(box.top, r.top);
        box.bottom = Math.min(box.bottom, r.bottom);
      }
    }
    node = node.parentElement;
  }
  return box;
}

function release(el: HTMLElement): void {
  const saved = state.get(el);
  if (saved === undefined) return;
  // Put a property back only if it still holds OUR value: if the owner's own style prop has been
  // rewritten since (React does that), its value is the truth and stays.
  for (const key of ['translate', 'maxWidth', 'maxHeight', 'overflowY'] as const) {
    if (el.style[key] === saved.applied[key]) el.style[key] = saved.orig[key];
  }
  state.delete(el);
}

/** Moves one popup inside the visible box. Idempotent: it resets its own work first. */
export function keepInView(el: HTMLElement, anchor: Element | null = null): Placement {
  const scrollTop = el.scrollTop;
  release(el);
  let rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return NONE;

  const m = KEEP_IN_VIEW_MARGIN;
  const box = visibleBox(el);
  const availW = Math.max(0, box.right - box.left - 2 * m);
  const availH = Math.max(0, box.bottom - box.top - 2 * m);
  const a = anchor === null ? null : anchor.getBoundingClientRect();

  let maxWidth: number | null = rect.width > availW + 0.5 ? availW : null;
  let maxHeight: number | null = null;
  let flip = false;

  const fitsV = rect.top >= box.top + m - 0.5 && rect.bottom <= box.bottom - m + 0.5;
  if (!fitsV) {
    const side = a === null ? null : rect.top >= a.bottom - 1 ? 'below' : rect.bottom <= a.top + 1 ? 'above' : null;
    if (a !== null && side !== null) {
      const gap = side === 'below' ? rect.top - a.bottom : a.top - rect.bottom;
      const roomBelow = side === 'below' ? box.bottom - m - rect.top : box.bottom - m - (a.bottom + gap);
      const roomAbove = side === 'below' ? a.top - gap - (box.top + m) : rect.bottom - (box.top + m);
      const here = side === 'below' ? roomBelow : roomAbove;
      const there = side === 'below' ? roomAbove : roomBelow;
      if (rect.height > here && there > here && Math.min(rect.height, there) >= Math.min(rect.height, MIN_USEFUL_HEIGHT)) {
        flip = true;
        if (rect.height > there) maxHeight = there;
      } else if (rect.height > here && here >= Math.min(rect.height, MIN_USEFUL_HEIGHT)) {
        maxHeight = here;
      } else if (rect.height > availH) {
        maxHeight = availH;
      }
    } else if (rect.height > availH) {
      maxHeight = availH;
    }
  }

  const orig: Applied = { translate: el.style.translate, maxWidth: el.style.maxWidth, maxHeight: el.style.maxHeight, overflowY: el.style.overflowY };
  if (maxWidth !== null) el.style.maxWidth = `${Math.floor(maxWidth)}px`;
  if (maxHeight !== null) {
    el.style.maxHeight = `${Math.floor(maxHeight)}px`;
    el.style.overflowY = 'auto';
  }
  if (maxWidth !== null || maxHeight !== null) rect = el.getBoundingClientRect();

  let dx = 0;
  let dy = 0;
  if (rect.left < box.left + m) dx = box.left + m - rect.left;
  else if (rect.right > box.right - m) dx = box.right - m - rect.right;
  if (flip && a !== null) {
    const below = rect.top >= a.bottom - 1;
    const gap = below ? rect.top - a.bottom : a.top - rect.bottom;
    dy = below ? a.top - gap - rect.height - rect.top : a.bottom + gap - rect.top;
  } else if (rect.top < box.top + m) dy = box.top + m - rect.top;
  else if (rect.bottom > box.bottom - m) dy = box.bottom - m - rect.bottom;

  // The owner may have moved the popup itself (a card that follows its button): the shift comes on top of that.
  const [ownX, ownY] = orig.translate.split(/\s+/).map((v) => Number.parseFloat(v) || 0);
  if (dx !== 0 || dy !== 0) el.style.translate = `${Math.round((ownX ?? 0) + dx)}px ${Math.round((ownY ?? 0) + dy)}px`;
  const applied: Applied = { translate: el.style.translate, maxWidth: el.style.maxWidth, maxHeight: el.style.maxHeight, overflowY: el.style.overflowY };
  if (dx !== 0 || dy !== 0 || maxWidth !== null || maxHeight !== null) state.set(el, { orig, applied });
  if (maxHeight !== null || scrollTop > 0) el.scrollTop = scrollTop;
  return { dx: Math.round(dx), dy: Math.round(dy), maxWidth, maxHeight, flipped: flip };
}

/**
 * Keep `ref`'s popup in view while `open`. `anchor` is the trigger the popup hangs from; without one an
 * absolutely positioned popup uses its containing block (the `position: relative` wrapper around the
 * trigger, which is what every hand-placed popup here hangs from).
 */
export function useKeepInView(ref: RefObject<HTMLElement | null>, open: boolean, anchor?: RefObject<Element | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || el === null) return undefined;
    let running = false;
    const run = () => {
      if (running) return;
      running = true;
      try {
        const explicit = anchor?.current ?? null;
        const parent = el.offsetParent instanceof HTMLElement && getComputedStyle(el).position === 'absolute' ? el.offsetParent : null;
        keepInView(el, explicit ?? parent);
      } finally {
        running = false;
      }
    };
    // A scroll or a resize is placed again on the NEXT frame: a primitive that follows its trigger moves
    // the popup in its own handler and React commits that after it, so measuring at once would read the
    // old position. The first placement is synchronous (before paint), so nothing ever jumps on open.
    let frame = 0;
    const later = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        run();
      });
    };
    const onScroll = (event: Event) => {
      // Scrolling INSIDE the popup (a capped list) is not a reason to place it again.
      if (event.target instanceof Node && el.contains(event.target)) return;
      later();
    };
    run();
    window.addEventListener('resize', later);
    window.addEventListener('scroll', onScroll, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(run);
    observer?.observe(el);
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', later);
      window.removeEventListener('scroll', onScroll, true);
      observer?.disconnect();
      release(el);
    };
  }, [ref, open, anchor]);
}
