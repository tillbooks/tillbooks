import { useLayoutEffect, useState } from 'react';

/** Whether the words of an element on one line are cut. `scrollWidth` alone is rounded: words short of half a pixel end in «…» too. */
export function isCut(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth) return true;
  const range = document.createRange();
  range.selectNodeContents(el);
  // jsdom lays nothing out.
  return typeof range.getBoundingClientRect === 'function' && range.getBoundingClientRect().width > el.getBoundingClientRect().width + 0.05;
}

/** Whether an element's words are cut at its edge, live: only then does it need hover words. Put `ref` on what is cut. */
export function useCut(): { ref: (el: HTMLElement | null) => void; cut: boolean } {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [cut, setCut] = useState(false);
  const look = () => setCut(el !== null && isCut(el));
  // Other words in the same room.
  useLayoutEffect(look);
  useLayoutEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(look);
    observer.observe(el);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [el]);
  return { ref: setEl, cut };
}
