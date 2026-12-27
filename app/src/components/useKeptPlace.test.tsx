/**
 * THE PLACE NEAR THE END OF A LONG LIST (23.12.2026): the line somebody reads is not drawn at once after the lines above it
 * grew. The page steps to where it should stand, the browser reports that step late, and the line is set to the pixel when it
 * comes. jsdom lays nothing out, so heights and the scroll position are given.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, render } from '@testing-library/react';
import { useRef } from 'react';

import { useKeptPlace } from './useKeptPlace';

type Line = { line?: string; height: number };
const real = Element.prototype.getBoundingClientRect;
let scroll = 0;
/** Where the page ends, with 400 px of it on screen. */
let end = Infinity;

function List({ lines, topOf }: { lines: Line[]; topOf: (line: string) => number | null }) {
  const tableRef = useRef<HTMLTableElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  useKeptPlace({ tableRef, frameRef, order: 'a', paused: false, topOf });
  return (
    <main style={{ overflowY: 'auto' }}>
      <div ref={frameRef}>
        <table ref={tableRef}>
          <tbody>
            {lines.map((l) => (
              <tr key={l.line ?? 'space'} data-line={l.line} data-height={l.height} className={l.line === undefined ? 'data-table-space' : undefined} />
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}

beforeEach(() => {
  scroll = 0;
  end = 100_000;
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => scroll, set: (v: number) => (scroll = Math.min(v, end - 400)) });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => end });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    let top = this.matches('tbody, tr') ? -scroll : 0;
    if (this.matches('tr')) for (let at = this.previousElementSibling; at !== null; at = at.previousElementSibling) top += Number((at as HTMLElement).dataset.height);
    const height = Number((this as HTMLElement).dataset.height ?? 400);
    return { top, bottom: top + height, height, width: 0, left: 0, right: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  };
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = real;
  for (const key of ['scrollTop', 'scrollHeight', 'clientHeight']) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
});

const report = () => act(() => void document.querySelector('main')?.dispatchEvent(new Event('scroll')));

it('its own step, reported late, does not make it forget the line it goes to', () => {
  const view = render(<List lines={[{ height: 4000 }, { line: 'x', height: 40 }, { line: 'y', height: 40 }]} topOf={() => 4000} />);
  scroll = 4010;
  report();
  view.rerender(<List lines={[{ height: 9000 }]} topOf={() => 5000} />);
  expect(scroll).toBe(5010);
  report();
  view.rerender(<List lines={[{ height: 5060 }, { line: 'x', height: 40 }, { line: 'y', height: 40 }]} topOf={() => 5060} />);
  expect(scroll).toBe(5070);
});

it('a person who scrolls on in between keeps their own position', () => {
  const view = render(<List lines={[{ height: 4000 }, { line: 'x', height: 40 }]} topOf={() => 4000} />);
  scroll = 4010;
  report();
  view.rerender(<List lines={[{ height: 9000 }]} topOf={() => 5000} />);
  scroll = 7000;
  report();
  view.rerender(<List lines={[{ height: 5060 }, { line: 'x', height: 40 }]} topOf={() => 5060} />);
  expect(scroll).toBe(7000);
});

/** At the very end of 5'000 rows, after a narrowing (critic 23.12.2026: the place jumped by 259 rows). */
const atTheEnd = () => {
  const view = render(<List lines={[{ height: 3960 }, { line: 'w', height: 40 }, { line: 'x', height: 40 }]} topOf={() => 4000} />);
  end = 4410;
  scroll = 4010;
  report();
  return view;
};

it('a page that gets shorter for a moment pulls the position back: that is nobody scrolling, and the line comes back when the page grows', () => {
  const view = atTheEnd();
  end = 4386;
  scroll = 3986;
  view.rerender(<List lines={[{ height: 3960 }, { line: 'w', height: 40 }, { line: 'x', height: 40 }]} topOf={() => 4000} />);
  report();
  end = 14_410;
  view.rerender(<List lines={[{ height: 13_960 }, { line: 'w', height: 40 }, { line: 'x', height: 40 }]} topOf={() => 14_000} />);
  expect(scroll).toBe(14_010);
});

it('the browser going back to where it was before is nobody scrolling either', () => {
  const view = atTheEnd();
  end = 4386;
  scroll = 3986;
  view.rerender(<List lines={[{ height: 3936 }, { line: 'w', height: 40 }, { line: 'x', height: 40 }]} topOf={() => 3976} />);
  end = 4450;
  scroll = 4010;
  view.rerender(<List lines={[{ height: 4000 }, { line: 'w', height: 40 }, { line: 'x', height: 40 }]} topOf={() => 4040} />);
  expect(scroll).toBe(4050);
});

it('a person at the end who scrolls up keeps their own position', () => {
  const view = atTheEnd();
  scroll = 3000;
  view.rerender(<List lines={[{ height: 4960 }, { line: 'w', height: 40 }, { line: 'x', height: 40 }]} topOf={() => 5000} />);
  expect(scroll).toBe(3000);
});
