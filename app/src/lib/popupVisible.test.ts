import { afterEach, describe, expect, it, vi } from 'vitest';

import { popupFullyVisible } from './popupVisible';

const box = (x: number, y: number, w: number, h: number) => ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;

/** A popup with a stated box, and a document that answers `elementFromPoint` the way `top` says. */
function popupAt(rect: DOMRect, top: (el: HTMLElement, x: number, y: number) => Element | null) {
  const el = document.createElement('span');
  const child = document.createElement('b');
  el.append(child);
  document.body.append(el);
  el.getBoundingClientRect = () => rect;
  const seen: Array<{ x: number; y: number; pointer: string }> = [];
  (document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = (x, y) => {
    seen.push({ x, y, pointer: el.style.pointerEvents });
    return top(el, x, y);
  };
  return { el, child, seen };
}

describe('popupFullyVisible (12.12.2026: pop-ups are always fully visible)', () => {
  afterEach(() => {
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    document.body.replaceChildren();
    vi.restoreAllMocks();
    window.innerWidth = 1024;
    window.innerHeight = 768;
  });

  it('whole and on top at all four corners: visible; the popup takes the pointer only for the test', () => {
    window.innerWidth = 1512;
    window.innerHeight = 982;
    const { el, seen } = popupAt(box(100, 100, 120, 40), (popup) => popup);
    el.style.pointerEvents = 'none';
    expect(popupFullyVisible(el)).toBe(true);
    expect(seen).toHaveLength(4);
    expect(seen.every((s) => s.pointer === 'auto')).toBe(true);
    expect(el.style.pointerEvents).toBe('none');
    // The corners are tested inside the box, never on its edge (a rounded corner is not the popup).
    expect(seen.every((s) => s.x > 100 && s.x < 220 && s.y > 100 && s.y < 140)).toBe(true);
  });

  it('a child of the popup on top counts as the popup', () => {
    window.innerWidth = 1512;
    window.innerHeight = 982;
    const { el, child } = popupAt(box(100, 100, 120, 40), () => child);
    expect(popupFullyVisible(el)).toBe(true);
  });

  it('one corner under a neighbour (the menu rail cuts it, a table head covers it): not visible', () => {
    window.innerWidth = 1512;
    window.innerHeight = 982;
    const neighbour = document.createElement('main');
    const { el } = popupAt(box(154, 314, 132, 40), (popup, x) => (x > 256 ? neighbour : popup));
    expect(popupFullyVisible(el)).toBe(false);
  });

  it('past the window edge: not visible, without asking the document', () => {
    window.innerWidth = 390;
    window.innerHeight = 844;
    const { el, seen } = popupAt(box(277, 53, 120, 24), (popup) => popup);
    expect(popupFullyVisible(el)).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it('no layout (a box of zero): visible, so nothing moves in a test DOM', () => {
    const { el } = popupAt(box(0, 0, 0, 0), () => null);
    expect(popupFullyVisible(el)).toBe(true);
  });
});
