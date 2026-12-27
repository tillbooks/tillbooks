/**
 * When somebody has gone on from the address: the focus or a press lands on another control. An empty spot, the closed
 * keyboard of a phone and another window are no going on. Everything marked `data-address` is one, and the open list of the
 * country belongs to it although it hangs at the body of the page.
 */
import { useEffect, useRef } from 'react';

const CONTROL = 'button, a[href], input, select, textarea, summary, [contenteditable="true"], [role="button"], [role="tab"], [role="option"], [role="menuitem"], [role="switch"], [tabindex]:not([tabindex="-1"])';

function isOther(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || target.closest('[data-address]') !== null) return false;
  const list = target.closest('[role="listbox"]')?.id;
  if (list !== undefined && document.querySelector('[data-address] [role="combobox"]')?.getAttribute('aria-controls') === list) return false;
  return target.closest(CONTROL) !== null;
}

export function useLeftAddress(watching: boolean, onLeft: () => void): void {
  const left = useRef(onLeft);
  left.current = onLeft;
  useEffect(() => {
    if (!watching) return undefined;
    const landed = (e: Event) => {
      if (isOther(e.target)) left.current();
    };
    // Before the control itself acts: the address belongs to the page that is still open.
    document.addEventListener('focusin', landed, true);
    document.addEventListener('click', landed, true);
    return () => {
      document.removeEventListener('focusin', landed, true);
      document.removeEventListener('click', landed, true);
    };
  }, [watching]);
}
