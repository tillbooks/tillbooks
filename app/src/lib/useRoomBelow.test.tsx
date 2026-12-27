/** useRoomBelow: a list on a low row stays below its value; the pane makes the room and gets its own shape back. */
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { FloatingCard } from '../components/FloatingCard';

const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/** A pane of 700 px whose content ends 40 px below it, and a value near its lower edge. */
function Pane({ open }: { open: boolean }) {
  const anchor = useRef<HTMLButtonElement | null>(null);
  return (
    <main data-testid="pane">
      <button ref={anchor} type="button">Wert</button>
      <FloatingCard open={open} anchorRef={anchor} below follow data-testid="card" onDismiss={() => undefined}>Liste</FloatingCard>
    </main>
  );
}

describe('useRoomBelow', () => {
  afterEach(() => vi.restoreAllMocks());

  it('scrolls the pane, lends it the air it lacks, places the list below, and takes the air back', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const pane = document.querySelector('main') as HTMLElement;
      if (this === pane) return box(0, 700);
      return this.tagName === 'BUTTON' ? box(660 - pane.scrollTop, 20) : box(0, 200);
    });
    const { rerender } = render(<Pane open={false} />);
    const pane = screen.getByTestId('pane');
    Object.defineProperty(pane, 'clientHeight', { value: 700 });
    Object.defineProperty(pane, 'scrollHeight', { get: () => 740 + (Number.parseFloat(pane.style.paddingBottom) || 0) });
    rerender(<Pane open />);
    // 680 + 4 + 200 + 8 - 700: 192 are missing, 40 of them the pane has itself.
    expect(pane.scrollTop).toBe(192);
    expect(pane.style.paddingBottom).toBe('152px');
    expect(screen.getByTestId('card').style.top).toBe('492px');
    expect(screen.getByTestId('card').style.bottom).toBe('');
    rerender(<Pane open={false} />);
    expect(pane.style.paddingBottom).toBe('');
  });
});
