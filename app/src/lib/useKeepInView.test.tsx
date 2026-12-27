/**
 * `useKeepInView` / `keepInView`: the one clamp that keeps a popup fully visible.
 *
 * jsdom has no layout, so each test places boxes by hand and the fake `getBoundingClientRect` answers
 * the way a browser would for what the clamp itself writes: the individual `translate` moves the box,
 * `max-width` / `max-height` shrink it. That makes the assertion "the popup ended inside the visible
 * box" a statement about the result, not about which numbers the implementation happened to write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { useRef } from 'react';

import { KEEP_IN_VIEW_MARGIN, keepInView, useKeepInView, visibleBox } from './useKeepInView';

interface Natural {
  left: number;
  top: number;
  width: number;
  height: number;
}
const natural = new WeakMap<Element, Natural>();

function place(el: Element, box: Natural): void {
  natural.set(el, box);
}

function px(value: string): number | null {
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(value.trim());
  return m === null ? null : Number(m[1]);
}

function rectOf(el: Element): DOMRect {
  const n = natural.get(el) ?? { left: 0, top: 0, width: 0, height: 0 };
  const style = (el as HTMLElement).style;
  let { left, top, width, height } = n;
  const maxW = px(style.maxWidth);
  const maxH = px(style.maxHeight);
  if (maxW !== null) width = Math.min(width, maxW);
  if (maxH !== null) height = Math.min(height, maxH);
  const t = style.translate.trim().split(/\s+/).map((v) => px(v) ?? 0);
  left += t[0] ?? 0;
  top += t[1] ?? 0;
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

const M = KEEP_IN_VIEW_MARGIN;

function setViewport(w: number, h: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: w });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: h });
}

beforeEach(() => {
  setViewport(1000, 800);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rectOf(this);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** A popup in a wrapper in the body; the wrapper (the trigger's box) is the anchor. */
function mount(popup: Natural, wrapper: Natural = { left: 100, top: 100, width: 120, height: 32 }) {
  const wrap = document.createElement('div');
  const pop = document.createElement('div');
  wrap.appendChild(pop);
  document.body.appendChild(wrap);
  place(wrap, wrapper);
  place(pop, popup);
  return { wrap, pop };
}

const inside = (el: Element, box: { left: number; top: number; right: number; bottom: number }) => {
  const r = el.getBoundingClientRect();
  expect(r.left).toBeGreaterThanOrEqual(box.left + M - 0.5);
  expect(r.top).toBeGreaterThanOrEqual(box.top + M - 0.5);
  expect(r.right).toBeLessThanOrEqual(box.right - M + 0.5);
  expect(r.bottom).toBeLessThanOrEqual(box.bottom - M + 0.5);
};

describe('keepInView: one popup, the visible box', () => {
  it('leaves a popup that already fits exactly where CSS put it', () => {
    const { pop } = mount({ left: 100, top: 140, width: 320, height: 200 });
    const result = keepInView(pop, pop.parentElement);
    expect(result).toEqual({ dx: 0, dy: 0, maxWidth: null, maxHeight: null, flipped: false });
    expect(pop.style.translate).toBe('');
  });

  it('shifts a popup that hangs off the LEFT edge back inside (the MWST period menu)', () => {
    const { pop } = mount({ left: -140, top: 140, width: 320, height: 200 });
    const result = keepInView(pop, pop.parentElement);
    expect(result.dx).toBe(140 + M);
    expect(pop.getBoundingClientRect().left).toBe(M);
  });

  it('shifts a popup that hangs off the RIGHT edge back inside', () => {
    const { pop } = mount({ left: 800, top: 140, width: 320, height: 200 });
    keepInView(pop, pop.parentElement);
    expect(pop.getBoundingClientRect().right).toBe(1000 - M);
  });

  it('shifts a popup that hangs off the TOP edge down when it has no anchor to flip from', () => {
    const { pop } = mount({ left: 200, top: -60, width: 200, height: 100 });
    keepInView(pop, null);
    expect(pop.getBoundingClientRect().top).toBe(M);
  });

  it('flips ABOVE the anchor when there is no room below and more room above', () => {
    // Trigger low in the window: 700..732. Popup below it would run to 1000 on an 800px window.
    const { pop, wrap } = mount({ left: 100, top: 736, width: 240, height: 264 }, { left: 100, top: 700, width: 120, height: 32 });
    const result = keepInView(pop, wrap);
    expect(result.flipped).toBe(true);
    const r = pop.getBoundingClientRect();
    expect(r.bottom).toBeLessThanOrEqual(700 - 4 + 0.5);
    expect(r.top).toBeGreaterThanOrEqual(M);
  });

  it('does NOT flip when below has the room (a dropdown opens below its trigger)', () => {
    const { pop, wrap } = mount({ left: 100, top: 136, width: 240, height: 264 });
    const result = keepInView(pop, wrap);
    expect(result.flipped).toBe(false);
    expect(pop.getBoundingClientRect().top).toBe(136);
  });

  it('does NOT cover the trigger when above has even less room: it caps below and scrolls', () => {
    setViewport(1000, 400);
    // Trigger at 150..182, popup of 600 below it: room below 400-8-186=206, above 150-4-8=138.
    const { pop, wrap } = mount({ left: 100, top: 186, width: 240, height: 600 }, { left: 100, top: 150, width: 120, height: 32 });
    const result = keepInView(pop, wrap);
    expect(result.flipped).toBe(false);
    expect(result.maxHeight).toBe(206);
    expect(pop.style.overflowY).toBe('auto');
    expect(pop.getBoundingClientRect().top).toBe(186);
    expect(pop.getBoundingClientRect().bottom).toBeLessThanOrEqual(400 - M);
  });

  it('caps a popup larger than the viewport and keeps it inside on both axes', () => {
    setViewport(390, 700);
    const { pop } = mount({ left: 20, top: 60, width: 600, height: 1200 });
    const result = keepInView(pop, null);
    expect(result.maxWidth).toBe(390 - 2 * M);
    expect(result.maxHeight).toBe(700 - 2 * M);
    inside(pop, { left: 0, top: 0, right: 390, bottom: 700 });
  });

  it('is clipped by an ancestor with overflow, not only by the viewport', () => {
    const pane = document.createElement('main');
    pane.style.overflowX = 'hidden';
    pane.style.overflowY = 'hidden';
    place(pane, { left: 240, top: 0, width: 760, height: 800 });
    const wrap = document.createElement('div');
    const pop = document.createElement('div');
    wrap.appendChild(pop);
    pane.appendChild(wrap);
    document.body.appendChild(pane);
    place(wrap, { left: 250, top: 100, width: 120, height: 32 });
    // Inside the viewport but 60px left of the pane: the sidebar would cover it.
    place(pop, { left: 180, top: 140, width: 320, height: 200 });
    keepInView(pop, wrap);
    expect(visibleBox(pop)).toEqual({ left: 240, top: 0, right: 1000, bottom: 800 });
    expect(pop.getBoundingClientRect().left).toBe(240 + M);
  });

  it('is clipped by an ancestor only on the axis where its overflow is not visible', () => {
    const strip = document.createElement('div');
    strip.style.overflowY = 'hidden';
    place(strip, { left: 300, top: 0, width: 200, height: 800 });
    const pop = document.createElement('div');
    strip.appendChild(pop);
    document.body.appendChild(strip);
    // overflow-x stays visible: the box is the strip's rows and the viewport's columns.
    place(pop, { left: 50, top: 100, width: 100, height: 50 });
    const box = visibleBox(pop);
    expect(box.left).toBe(0);
    expect(box.right).toBe(1000);
  });

  it('a position: fixed popup is clipped by the viewport alone', () => {
    const pane = document.createElement('main');
    pane.style.overflowX = 'hidden';
    pane.style.overflowY = 'hidden';
    place(pane, { left: 240, top: 0, width: 400, height: 800 });
    const pop = document.createElement('div');
    pop.style.position = 'fixed';
    pane.appendChild(pop);
    document.body.appendChild(pane);
    place(pop, { left: 10, top: 10, width: 100, height: 100 });
    expect(visibleBox(pop)).toEqual({ left: 0, top: 0, right: 1000, bottom: 800 });
  });

  it('undoes its own writes when run again on a popup that now fits, and keeps the owner’s style', () => {
    const { pop } = mount({ left: -140, top: 140, width: 320, height: 200 });
    pop.style.maxHeight = '300px';
    keepInView(pop, null);
    expect(pop.style.translate).not.toBe('');
    place(pop, { left: 100, top: 140, width: 320, height: 200 });
    keepInView(pop, null);
    expect(pop.style.translate).toBe('');
    expect(pop.style.maxHeight).toBe('300px');
  });

  it('adds its shift to the translate its owner set (a card that follows its button), and gives that one back', () => {
    const { pop } = mount({ left: -127, top: 140, width: 366, height: 200 });
    pop.style.translate = '118px 0px';
    keepInView(pop, pop.parentElement);
    inside(pop, { left: 0, top: 0, right: 1000, bottom: 800 });
    expect(pop.style.translate).toMatch(/^135px( 0px)?$/);
    place(pop, { left: 100, top: 140, width: 366, height: 200 });
    keepInView(pop, pop.parentElement);
    expect(pop.style.translate).toMatch(/^118px( 0px)?$/);
  });

  it('does nothing to a popup with no box (display: none)', () => {
    const { pop } = mount({ left: 0, top: 0, width: 0, height: 0 });
    expect(keepInView(pop, null).dx).toBe(0);
    expect(pop.style.translate).toBe('');
  });
});

function Probe({ open, anchor = false }: { open: boolean; anchor?: boolean }) {
  const popRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  useKeepInView(popRef, open, anchor ? anchorRef : undefined);
  return (
    <div>
      <button ref={anchorRef}>trigger</button>
      <div ref={popRef} data-testid="pop" hidden={!open} />
    </div>
  );
}

describe('useKeepInView: the hook', () => {
  it('places before paint (in the layout effect) and resets when closed', () => {
    const view = render(<Probe open={false} />);
    const pop = view.getByTestId('pop') as HTMLElement;
    place(pop, { left: -90, top: 50, width: 200, height: 100 });
    view.rerender(<Probe open />);
    expect(pop.getBoundingClientRect().left).toBe(M);
    view.rerender(<Probe open={false} />);
    expect(pop.style.translate).toBe('');
  });

  it('places again after a resize and again after a scroll anywhere (capture), on the next frame', () => {
    const view = render(<Probe open />);
    const pop = view.getByTestId('pop') as HTMLElement;
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    const flush = () => frames.splice(0).forEach((cb) => cb(0));

    place(pop, { left: 900, top: 50, width: 200, height: 100 });
    window.dispatchEvent(new Event('resize'));
    flush();
    expect(pop.getBoundingClientRect().right).toBe(1000 - M);

    pop.style.translate = '';
    place(pop, { left: -30, top: 50, width: 200, height: 100 });
    document.body.dispatchEvent(new Event('scroll'));
    flush();
    expect(pop.getBoundingClientRect().left).toBe(M);
  });

  it('ignores a scroll that happens inside the popup itself', () => {
    const view = render(<Probe open />);
    const pop = view.getByTestId('pop') as HTMLElement;
    place(pop, { left: 100, top: 50, width: 200, height: 100 });
    const frame = vi.spyOn(window, 'requestAnimationFrame');
    pop.dispatchEvent(new Event('scroll'));
    expect(frame).not.toHaveBeenCalled();
  });
});
