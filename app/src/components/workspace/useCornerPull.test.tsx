/** The corner every box is pulled by (owner, 24.12.2026): named widths, 1 to 3 rows, nothing moves before the hand lets go. */
import { useRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PullOutline } from './Board';
import { CornerGrip } from './CornerGrip';
import { useCornerPull, type CornerPull } from './useCornerPull';

function Box({ w, h = 1, tall = true, columns = 'none', most, widths, onSize }: { w: number | null; h?: number; tall?: boolean; most?: number; widths?: readonly number[]; columns?: string; onSize: CornerPull['onSize'] }) {
  const box = useRef<HTMLDivElement | null>(null);
  const { pulled, onPull, onStep } = useCornerPull({ box, size: { w, h }, row: () => 100, tall, ...(most === undefined ? {} : { most }), ...(widths === undefined ? {} : { widths }), words: (s) => `${s.w} mal ${s.h}`, onSize });
  return (
    <div data-testid="grid" data-corner-grid="" style={{ gridTemplateColumns: columns }}>
      <div ref={box} data-testid="box">
        <CornerGrip name="Grösse ändern" context="" onPull={onPull} onStep={onStep} />
        {pulled === null ? null : <PullOutline {...pulled} />}
      </div>
    </div>
  );
}

function setup(props: Omit<Parameters<typeof Box>[0], 'onSize'>, width = 300) {
  const onSize = vi.fn();
  render(<Box {...props} onSize={onSize} />);
  const size = (id: string, px: number, high: number) => {
    Object.defineProperty(screen.getByTestId(id), 'clientWidth', { configurable: true, value: px });
    Object.defineProperty(screen.getByTestId(id), 'clientHeight', { configurable: true, value: high });
  };
  size('grid', 1200, 600);
  size('box', width, 100);
  const grip = screen.getByRole('button', { name: 'Grösse ändern' });
  const pull = (dx: number, dy: number) => {
    fireEvent.pointerDown(grip, { button: 0, clientX: 300, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 300 + dx, clientY: 100 + dy });
  };
  return { onSize, grip, pull, outline: () => document.querySelector('.wsp-outline') };
}

afterEach(() => vi.restoreAllMocks());

describe('useCornerPull', () => {
  it('snaps to the named widths and to rows, and stores once, when the hand lets go', () => {
    const { onSize, pull, outline } = setup({ w: 3 });
    pull(280, 110);
    expect(outline()).toHaveTextContent('6 mal 2');
    expect(onSize).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    expect(onSize.mock.calls).toEqual([[{ w: 6, h: 2 }]]);
    expect(outline()).toBeNull();
  });

  it('never goes under a quarter, over the whole line or over three rows', () => {
    const { onSize, pull } = setup({ w: 6, h: 2 }, 600);
    pull(-900, -900);
    fireEvent.pointerUp(window);
    pull(5000, 5000);
    fireEvent.pointerUp(window);
    expect(onSize.mock.calls).toEqual([[{ w: 3, h: 1 }], [{ w: 12, h: 3 }]]);
  });

  it('Escape, a touch without a pull and the size it has already store nothing', () => {
    const { onSize, pull, grip } = setup({ w: 3 });
    pull(300, 0);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.pointerUp(window);
    pull(2, 1);
    fireEvent.pointerUp(window);
    pull(20, 0);
    fireEvent.pointerUp(window);
    fireEvent.keyDown(grip, { key: 'ArrowLeft' });
    fireEvent.keyDown(grip, { key: 'ArrowUp' });
    expect(onSize).not.toHaveBeenCalled();
  });

  it('the arrow keys step the same sizes, from the measured width where nobody pulled yet', () => {
    const { onSize, grip } = setup({ w: null }, 600);
    fireEvent.keyDown(grip, { key: 'ArrowRight' });
    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    expect(onSize.mock.calls).toEqual([[{ w: 9, h: 1 }], [{ w: null, h: 2 }]]);
  });

  it('offers only the widths and the rows there are: the outline never promises another one', () => {
    const { onSize, pull, outline, grip } = setup({ w: 3, widths: [6, 12], most: 2 }, 600);
    pull(-300, 400);
    expect(outline()).toHaveTextContent('6 mal 2');
    fireEvent.keyDown(window, { key: 'Escape' });
    // A stored quarter stands as a half here, so the next step is the whole line, not the half it already has.
    fireEvent.keyDown(grip, { key: 'ArrowRight' });
    expect(onSize.mock.calls).toEqual([[{ w: 12, h: 1 }]]);
  });

  it('a box without heights keeps its row, and on one column only the rows change', () => {
    const low = setup({ w: 3, tall: false });
    low.pull(0, 300);
    fireEvent.pointerUp(window);
    fireEvent.keyDown(low.grip, { key: 'ArrowDown' });
    expect(low.onSize).not.toHaveBeenCalled();
    document.body.replaceChildren();
    const phone = setup({ w: 3, columns: '1200px' });
    phone.pull(600, 110);
    fireEvent.pointerUp(window);
    expect(phone.onSize.mock.calls).toEqual([[{ w: 3, h: 2 }]]);
  });
});
