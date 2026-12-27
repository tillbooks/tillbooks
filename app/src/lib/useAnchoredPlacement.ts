/**
 * useAnchoredPlacement: the ONE way a floating surface (a menu list, a disclosure, a picker list) is
 * placed against the control that opens it.
 *
 * THE RULE (brand/DESIGN.md, "One overlay layer"): a floating surface renders in the overlay layer, a
 * portal on `document.body` (see `Overlay`), fixed to its trigger, and never inside the container that
 * opens it. A list left in flow is clipped or covered by whatever ancestor has `overflow: hidden|auto`
 * or its own stacking context: the Bank page's "Mehr" menu opened inside its header and showed one row.
 *
 * This hook is the placement half. From the anchor's rect it returns a `position: fixed` style:
 *   - below the anchor, or ABOVE it when there is no room below and more room above;
 *   - aligned to the anchor's trailing edge (`end`, the default), its leading edge (`start`, the
 *     trailing one when the window ends before the surface does), or as wide as the anchor (`stretch`);
 *   - `null` until it is measured, so the caller renders the list hidden for that first frame.
 * A scroll outside the list or a resize calls `onDismiss`, so the list never hangs where its trigger was.
 * `useKeepInView` stays the safety net on the second axis (a list wider or taller than the viewport).
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

export interface AnchoredPlacementOptions {
  /** The control the surface hangs from. */
  anchorRef: RefObject<Element | null>;
  /** The surface itself, so a scroll INSIDE it does not dismiss it. */
  floatingRef: RefObject<HTMLElement | null>;
  /** A first guess at the surface's height, to decide below or above before it is measured. */
  estimate: number;
  /** The surface never stands above its trigger, where it would cover what was chosen: with little room it scrolls. */
  below?: boolean;
  align?: 'end' | 'start' | 'stretch';
  /** Called on a resize, or a scroll that did not start inside the surface (unless `follow`). */
  onDismiss: () => void;
  /**
   * A surface holding typed input (a small form) must not vanish on a scroll: with `follow` it stays open
   * and is placed against the trigger again instead.
   */
  follow?: boolean;
  /** The surface is at least as wide as the anchor (a combobox's list under its field). */
  matchWidth?: boolean;
}

/**
 * The first-frame style: in the layer, not yet placed. The placement runs in a layout effect, before paint,
 * so it is never seen; `opacity` rather than `visibility`, so a roving-focus menu can still take focus.
 */
export const UNPLACED: CSSProperties = { position: 'fixed', top: 0, left: 0, opacity: 0, pointerEvents: 'none' };

export function useAnchoredPlacement(open: boolean, { anchorRef, floatingRef, estimate, align = 'end', onDismiss, follow = false, matchWidth = false, below: onlyBelow = false }: AnchoredPlacementOptions): CSSProperties | null {
  const [place, setPlace] = useState<CSSProperties | null>(null);
  // The latest dismiss callback, read at call time: a caller that hosts the hook in the same component that
  // renders the list passes a fresh arrow every render, and as an effect dependency that re-measured on every
  // render and looped ("Maximum update depth exceeded").
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return undefined;
    }
    const measure = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (rect === undefined) return;
      const below = window.innerHeight - rect.bottom;
      // A surface that starts at its trigger and would leave the window ends at the trigger instead, so it still
      // stands on an edge of what opened it (a page's primary button is the last thing in its row).
      const starts = align === 'start' && (onlyBelow || rect.left + (floatingRef.current?.offsetWidth ?? 0) <= window.innerWidth - 8 || rect.left < window.innerWidth - rect.right);
      const x: CSSProperties =
        starts
          ? { left: Math.max(8, rect.left), right: 'auto' }
          : align === 'stretch'
            ? { left: Math.max(8, rect.left), right: 'auto', width: rect.width }
            : { right: Math.max(8, window.innerWidth - rect.right), left: 'auto' };
      if (matchWidth) x.minWidth = rect.width;
      const flip = !onlyBelow && below < estimate && below < rect.top;
      // A list that may only stand below scrolls inside the room it has there.
      if (onlyBelow) x.maxHeight = Math.max(96, below - 12);
      const next: CSSProperties = flip ? { position: 'fixed', bottom: window.innerHeight - rect.top + 4, top: 'auto', ...x } : { position: 'fixed', top: rect.bottom + 4, ...x };
      // The same placement keeps the same object, so a re-measure that changed nothing renders nothing.
      setPlace((prev) => (prev !== null && sameStyle(prev, next) ? prev : next));
    };
    measure();
    const onResize = follow ? measure : () => dismissRef.current();
    const onScroll = (event: Event) => {
      if (floatingRef.current?.contains(event.target as Node) === true) return;
      if (follow) measure();
      else dismissRef.current();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, anchorRef, floatingRef, estimate, align, follow, matchWidth, onlyBelow]);
  return place;
}

function sameStyle(a: CSSProperties, b: CSSProperties): boolean {
  const ka = Object.keys(a) as (keyof CSSProperties)[];
  const kb = Object.keys(b) as (keyof CSSProperties)[];
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
}
