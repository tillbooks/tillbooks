import { useLayoutEffect, useState } from 'react';

/** The inner width of an element, kept up with it; before it is measured (and in a test DOM) a page's. */
export function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(1100);
  useLayoutEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      const style = getComputedStyle(el);
      const inner = el.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
      if (inner > 0) setWidth(inner);
    };
    read();
    const seen = new ResizeObserver(read);
    seen.observe(el);
    return () => seen.disconnect();
  }, [el]);
  return [setEl, width];
}
