/**
 * One press of the pointer that moves something: a card, a corner, a tab, a field. It starts after a few pixels, so a click
 * stays a click; Escape or a lost pointer puts everything back; the click the browser sends after a drop is swallowed.
 */
export interface Follow {
  /** Once, when the pointer has moved far enough. */
  start?: () => void;
  move: (event: PointerEvent, dx: number, dy: number) => void;
  /** `took` is false for Escape, a lost pointer and a press that never moved. */
  end: (took: boolean) => void;
}

export const FAR_ENOUGH = 5;

export function follow(from: { clientX: number; clientY: number }, { start, move, end }: Follow): void {
  let on = false;
  const onMove = (e: PointerEvent) => {
    const dx = e.clientX - from.clientX;
    const dy = e.clientY - from.clientY;
    if (!on) {
      if (Math.hypot(dx, dy) < FAR_ENOUGH) return;
      on = true;
      start?.();
    }
    e.preventDefault();
    move(e, dx, dy);
  };
  const stop = (take: boolean) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    if (on) {
      const swallow = (e: MouseEvent) => {
        e.stopPropagation();
        e.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    }
    end(take && on);
  };
  const onUp = () => stop(true);
  const onCancel = () => stop(false);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    stop(false);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}

/** The element that scrolls around `el`. */
export function scrollerOf(el: Element | null): Element {
  for (let at = el?.parentElement ?? null; at !== null; at = at.parentElement) if (/(auto|scroll)/.test(getComputedStyle(at).overflowY) && at.scrollHeight > at.clientHeight) return at;
  return document.scrollingElement ?? document.documentElement;
}

/** The page scrolls while something is carried to its edge. */
export function scrollAtEdge(scroller: Element, clientY: number): void {
  if (clientY > window.innerHeight - 50) scroller.scrollTop += 14;
  else if (clientY < 100) scroller.scrollTop -= 14;
}
