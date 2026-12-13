/**
 * Whether an open popup is fully on screen and on top (12.12.2026, "pop-ups are always fully visible"): inside the
 * window, cut by no scrolling ancestor and under nothing. One rule for every popup that opens beside its trigger:
 * the caller moves a popup that fails it to the overlay layer.
 *
 * The four corners are tested a little inside the rounded shape, with the popup made hittable for the moment of the
 * test (a tooltip takes no pointer otherwise). Without layout (a test DOM) the answer is yes, so nothing moves.
 */
export function popupFullyVisible(el: HTMLElement): boolean {
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') return true;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return true;
  if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) return false;
  const radius = Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  const inset = Math.min(Math.max(2, Math.ceil(radius) + 2), Math.floor(Math.min(r.width, r.height) / 2));
  const corners: Array<[number, number]> = [
    [r.left + inset, r.top + inset],
    [r.right - inset, r.top + inset],
    [r.left + inset, r.bottom - inset],
    [r.right - inset, r.bottom - inset],
  ];
  const before = el.style.pointerEvents;
  el.style.pointerEvents = 'auto';
  try {
    return corners.every(([x, y]) => {
      const top = document.elementFromPoint(x, y);
      return top !== null && (top === el || el.contains(top));
    });
  } finally {
    el.style.pointerEvents = before;
  }
}
