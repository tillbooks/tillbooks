import { useEffect, useState } from 'react';

/** How wide the element is, in px; null until it was measured (and where nothing is drawn). */
export function useWidth(): readonly [(el: HTMLElement | null) => void, number | null] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const measure = (): void => setWidth(el.clientWidth === 0 ? null : el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return [setEl, width];
}

export interface TabWidth {
  id: string;
  width: number;
}

/**
 * The tabs that stand in the row, in their order: all of them where there is room, else the last ones go first. The open tab
 * always stays; the first one stays as long as both have room, because it is the way back.
 */
export function tabsThatFit(tabs: readonly TabWidth[], open: string, room: number | null): string[] {
  if (room === null) return tabs.map((tab) => tab.id);
  let left = room - (tabs.find((tab) => tab.id === open)?.width ?? 0);
  let full = false;
  const kept = new Set([open]);
  for (const tab of tabs) {
    if (full || tab.id === open) continue;
    if (tab.width > left) full = true;
    else {
      kept.add(tab.id);
      left -= tab.width;
    }
  }
  return tabs.filter((tab) => kept.has(tab.id)).map((tab) => tab.id);
}
