/**
 * FloatingCard: a popover, hover card or disclosure panel in the overlay layer.
 *
 * It renders its children in a portal on `document.body`, fixed to `anchorRef` (below it, or above when
 * there is no room), in the listbox tier of the z-index scale so a drawer never covers it, and kept in
 * view (brand/DESIGN.md, "One overlay layer"). It renders nothing while closed. A card must never sit in
 * flow inside the container that opens it: an ancestor's `overflow` or stacking context would clip or
 * cover it.
 *
 * React events bubble through portals along the React tree, so `onMouseEnter`/`onMouseLeave`, `onFocus`,
 * `onBlur` and `onKeyDown` on the trigger's wrapper still see the card. DOM `contains()` checks do not:
 * a caller that decides "inside or outside" from the DOM must also ask `cardRef`.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type MutableRefObject, type ReactNode, type Ref, type RefObject } from 'react';

import { UNPLACED, useAnchoredPlacement } from '../lib/useAnchoredPlacement';
import { keepInView, useKeepInView } from '../lib/useKeepInView';
import { useRoomBelow } from '../lib/useRoomBelow';
import { Overlay } from './Overlay';

export interface FloatingCardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'style'> {
  open: boolean;
  /** The element the card hangs from (the trigger, or its wrapper). */
  anchorRef: RefObject<Element | null>;
  /** The card's own element, for the caller's inside-or-outside checks. */
  cardRef?: MutableRefObject<HTMLDivElement | null>;
  align?: 'end' | 'start' | 'stretch';
  /** A first guess at the card's height (decides below or above before it is measured). */
  estimate?: number;
  /** Called on a resize or a scroll outside the card. */
  onDismiss: () => void;
  /**
   * Called on a press beside the card and its trigger, and on Escape wherever the cursor is, unless something in the
   * card took that Escape for itself. Off: the host closes it by its own means.
   */
  onLeave?: (by: 'press' | 'escape') => void;
  /** A card holding typed input stays open on a scroll and follows its trigger. */
  follow?: boolean;
  matchWidth?: boolean;
  /** Always below its trigger: the page scrolls to make the room instead of the card opening above (`useRoomBelow`). */
  below?: boolean;
  /**
   * The card is a non-modal dialog (a small form or a details panel). A plain prop, so the dialog
   * role lands on this element's own div, where the modal-role guard can see it is allowed
   * (`test/style/modal-role-on-allowed-element.test.mjs`).
   */
  dialog?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}

export function FloatingCard({ open, anchorRef, cardRef, align = 'end', estimate = 200, onDismiss, onLeave, follow = false, matchWidth = false, below = false, dialog = false, style, children, ...rest }: FloatingCardProps) {
  const own = useRef<HTMLDivElement | null>(null);
  const ref = cardRef ?? own;
  useRoomBelow(ref, anchorRef, open && below);
  const place = useAnchoredPlacement(open, { anchorRef, floatingRef: ref, estimate: below ? 0 : estimate, align, onDismiss, follow, matchWidth });
  useKeepInView(ref, open && place !== null, below ? undefined : anchorRef);
  // A following card also goes along when the page moves its trigger (a field before it is gone).
  const placed = useRef<DOMRect | null>(null);
  const [moved, setMoved] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    placed.current = place === null ? null : (anchorRef.current?.getBoundingClientRect() ?? null);
    setMoved(null);
  }, [place, anchorRef]);
  useLayoutEffect(() => {
    const now = follow && placed.current !== null ? anchorRef.current?.getBoundingClientRect() : undefined;
    if (now === undefined || placed.current === null) return;
    const [x, y] = [Math.round(now.left - placed.current.left), Math.round(now.top - placed.current.top)];
    if (x !== (moved?.x ?? 0) || y !== (moved?.y ?? 0)) setMoved({ x, y });
  });
  // Where it went it stays in view too.
  useLayoutEffect(() => {
    if (moved !== null && ref.current !== null) keepInView(ref.current, below ? null : anchorRef.current);
  }, [moved, ref, anchorRef, below]);
  // The page made room after the card stood: it is placed anew, and what kept it in view before is taken back.
  useLayoutEffect(() => {
    if (below && place !== null && ref.current !== null) keepInView(ref.current);
  }, [below, place, ref]);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  const leaves = open && onLeave !== undefined;
  useEffect(() => {
    if (!leaves) return undefined;
    const press = (e: Event) => {
      const at = e.target;
      // The calendar of a date field in the card is its own layer and belongs to it.
      if (at instanceof Element && (ref.current?.contains(at) || anchorRef.current?.contains(at) || at.closest('.date-calendar') !== null)) return;
      leave.current?.('press');
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      leave.current?.('escape');
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('keydown', key);
    };
  }, [leaves, ref, anchorRef]);
  if (!open) return null;
  return (
    <Overlay>
      <div {...rest} {...(dialog ? { role: 'dialog' } : {})} ref={ref as Ref<HTMLDivElement>} style={{ ...(place ?? UNPLACED), zIndex: 'var(--t-z-listbox)', ...(moved === null ? {} : { translate: `${moved.x}px ${moved.y}px` }), ...style }}>
        {children}
      </div>
    </Overlay>
  );
}

export default FloatingCard;
