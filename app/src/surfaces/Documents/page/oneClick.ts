/**
 * An act of the page changes what stands in its place: accepted, the same spot makes the invoice; made, it issues it. The
 * second click of a double click must not press what came there. A browser says so in the click (`detail`); some phones call
 * the second tap a first one, so taps are told apart by time and place as well. The keys are never held back.
 */
const TOGETHER_MS = 500;
const SAME_PLACE_PX = 24;

interface Press {
  at: number;
  x: number;
  y: number;
}

// Kept across pages: the first tap can lead to the page whose act the second one meets.
let down: Press | null = null;
let lastTap: Press | null = null;

/** A finger comes down on an act. It is a tap only once a click follows: a swipe that begins there presses nothing. */
export function notePress(e: { pointerType: string; timeStamp: number; clientX: number; clientY: number }): void {
  down = e.pointerType === 'touch' ? { at: e.timeStamp, x: e.clientX, y: e.clientY } : null;
}

/** Asked once per click. */
export function isSecondClick(e: { detail: number }): boolean {
  const tap = down;
  down = null;
  const second = e.detail > 1 || (e.detail === 1 && tap !== null && lastTap !== null && tap.at - lastTap.at < TOGETHER_MS && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < SAME_PLACE_PX);
  lastTap = tap;
  return second;
}
