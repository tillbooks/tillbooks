/**
 * What a page and the frame around it say to each other (`PageGate.tsx`): which padlocks stand on the page, and which
 * tabs the person chose, so a page that is read again after a right was given opens where she was.
 */
import { createContext, useContext, useEffect } from 'react';

export interface PageGateValue {
  /** A padlock stands on the page; `right` is the one it names, null when it names none. Returns the way off. */
  padlock: (right: string | null) => () => void;
  /** The tab the person chose on this page before it was read again, by the page's key in `PAGE_TABS`. */
  chosenBefore: (page: string) => string | undefined;
  /** She chose this tab now. */
  choose: (page: string, tab: string) => void;
}

/** Null outside a routed page (a single surface in a test): a padlock then stands for itself. */
export const PageGateContext = createContext<PageGateValue | null>(null);

/** Called by the padlock while it is on the page. */
export function usePadlockOnPage(right: string | null): void {
  const gate = useContext(PageGateContext);
  useEffect(() => gate?.padlock(right), [gate, right]);
}
