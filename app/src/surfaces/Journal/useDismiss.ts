import { useEffect, useRef, type RefObject } from 'react';

/** Escape closes and hands the focus back; a press outside every given element closes. Portals of the overlay layer (a calendar, a tooltip) are inside. */
export function useDismiss(open: boolean, inside: readonly RefObject<Element | null>[], close: (refocus: boolean) => void): void {
  const latest = useRef({ inside, close });
  latest.current = { inside, close };
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Element;
      if (latest.current.inside.some((ref) => ref.current?.contains(target) === true)) return;
      if (target.closest('#root') === null && target !== document.body && document.body.contains(target)) return;
      latest.current.close(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      latest.current.close(true);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
}
