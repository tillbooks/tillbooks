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
import { useRef, type CSSProperties, type HTMLAttributes, type MutableRefObject, type ReactNode, type Ref, type RefObject } from 'react';

import { UNPLACED, useAnchoredPlacement } from '../lib/useAnchoredPlacement';
import { useKeepInView } from '../lib/useKeepInView';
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
  /** A card holding typed input stays open on a scroll and follows its trigger. */
  follow?: boolean;
  matchWidth?: boolean;
  /**
   * The card is a non-modal dialog (a small form or a details panel). A plain prop, so the dialog
   * role lands on this element's own div, where the modal-role guard can see it is allowed
   * (`test/style/modal-role-on-allowed-element.test.mjs`).
   */
  dialog?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}

export function FloatingCard({ open, anchorRef, cardRef, align = 'end', estimate = 200, onDismiss, follow = false, matchWidth = false, dialog = false, style, children, ...rest }: FloatingCardProps) {
  const own = useRef<HTMLDivElement | null>(null);
  const ref = cardRef ?? own;
  const place = useAnchoredPlacement(open, { anchorRef, floatingRef: ref, estimate, align, onDismiss, follow, matchWidth });
  useKeepInView(ref, open && place !== null, anchorRef);
  if (!open) return null;
  return (
    <Overlay>
      <div {...rest} {...(dialog ? { role: 'dialog' } : {})} ref={ref as Ref<HTMLDivElement>} style={{ ...(place ?? UNPLACED), zIndex: 'var(--t-z-listbox)', ...style }}>
        {children}
      </div>
    </Overlay>
  );
}

export default FloatingCard;
