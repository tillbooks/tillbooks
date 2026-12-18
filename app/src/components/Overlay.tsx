/**
 * Overlay: the overlay layer. A floating surface (a menu list, a listbox, a popover, a calendar, a
 * tooltip bubble) renders through this, a portal on `document.body`, never inside the container that
 * opens it, so no ancestor's `overflow` or stacking context can clip or cover it (brand/DESIGN.md,
 * "One overlay layer"). Placement against the trigger is `useAnchoredPlacement`.
 *
 * `test/` guard `overlay-layer.test.ts` fails a component that renders a menu, listbox or tooltip
 * without going through here (or an explicit `createPortal(..., document.body)`).
 */
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function Overlay({ children }: { children: ReactNode }) {
  return createPortal(children, document.body);
}

export default Overlay;
