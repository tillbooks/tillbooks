/** The register's columns by the room there is: the least telling wait first, a width set by hand keeps them all. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { useColumnRoom } from './useColumnRoom';

const CHOSEN = ['category', 'location', 'acquired', 'cost', 'nbv'];

function List({ sized = false }: { sized?: boolean }) {
  const { ref, noRoom } = useColumnRoom(CHOSEN);
  const shown = CHOSEN.filter((c) => !noRoom.includes(c));
  return (
    <div ref={ref}>
      <div>
        <table className="data-table">
          <thead>
            <tr>{shown.map((c, i) => <th key={c} {...(sized && i === 0 ? { 'data-sized': '' } : {})}>{c}</th>)}</tr>
          </thead>
        </table>
      </div>
    </div>
  );
}

/** Every column takes 100 px, the card has `room`. */
const layout = (room: number) => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.querySelectorAll('th').length * 100;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
};
const heads = () => screen.getAllByRole('columnheader').map((h) => h.textContent);

describe('useColumnRoom', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps every column where they fit', () => {
    layout(500);
    render(<List />);
    expect(heads()).toEqual(CHOSEN);
  });

  it('lets the place wait first, then the date, never the figures', () => {
    layout(300);
    const { unmount } = render(<List />);
    expect(heads()).toEqual(['category', 'cost', 'nbv']);
    unmount();
    layout(50);
    render(<List />);
    expect(heads()).toEqual(['cost', 'nbv']);
  });

  it('takes nothing away from a table whose widths a person set', () => {
    layout(300);
    render(<List sized />);
    expect(heads()).toEqual(CHOSEN);
  });
});
