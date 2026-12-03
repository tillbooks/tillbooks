/**
 * UI pilot (round 2 and 3): a clicked row stays under the cursor when a row above it closes. Synthetic DOM only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';

import { scrollParentOf, useKeepRowInPlace } from './keepRowInPlace';

/** Two rows; opening the lower one closes the upper (an accordion), which moves the lower one up by 120px. */
function Rows() {
  const [open, setOpen] = useState<'a' | 'b' | null>('a');
  const keep = useKeepRowInPlace(open);
  return (
    <div>
      <div data-testid="a" data-open={open === 'a' ? 'true' : undefined} />
      <button
        type="button"
        data-testid="b"
        onClick={(e) => {
          keep(e.currentTarget);
          setOpen('b');
        }}
      >
        b
      </button>
    </div>
  );
}

afterEach(() => vi.restoreAllMocks());

describe('useKeepRowInPlace', () => {
  it('scrolls by however far the clicked row moved, so it stays under the cursor', () => {
    // The lower row stands at 400 while the upper one is open, at 280 once it closed.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const upperOpen = document.querySelector('[data-testid="a"][data-open]') !== null;
      const top = this.dataset.testid === 'b' ? (upperOpen ? 400 : 280) : 0;
      return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined);
    render(<Rows />);
    fireEvent.click(screen.getByTestId('b'));
    expect(scrollBy).toHaveBeenCalledWith(0, -120);
  });

  it('nothing moved, nothing scrolls', () => {
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined);
    render(<Rows />);
    fireEvent.click(screen.getByTestId('b'));
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('scrollParentOf: the window when no box scrolls', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    expect(scrollParentOf(el)).toBe(window);
  });
});
