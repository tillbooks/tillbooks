/** The second click of a double click, by a mouse and by a finger, and the main act that meets it on the next page. */
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MainAct } from './PageHead';

afterEach(cleanup);

const main = (onPress: () => void, key = 'a') => <MainAct key={key} label="Ausstellen" posts why={null} busy={false} onPress={onPress} />;

function tap(at: number, x = 40, detail = 1) {
  const button = screen.getByRole('button');
  const down = createEvent.pointerDown(button);
  for (const [k, v] of Object.entries({ pointerType: 'touch', timeStamp: at, clientX: x, clientY: 20 })) Object.defineProperty(down, k, { value: v });
  fireEvent(button, down);
  fireEvent.click(button, { detail });
}

describe('one click, one act', () => {
  it('the second click of a double click is held back, a press by the keys never', () => {
    const go = vi.fn();
    render(main(go));
    const button = screen.getByRole('button');
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 2 });
    expect(go).toHaveBeenCalledTimes(1);
    fireEvent.click(button, { detail: 0 });
    fireEvent.click(button, { detail: 0 });
    expect(go).toHaveBeenCalledTimes(3);
  });

  it('a phone that calls the second tap a first one: held back in the same place, also on the page the first tap led to', () => {
    const before = vi.fn();
    const after = vi.fn();
    const { rerender } = render(main(before));
    tap(10_000);
    rerender(main(after, 'b'));
    tap(10_250);
    expect([before.mock.calls.length, after.mock.calls.length]).toEqual([1, 0]);
    tap(11_000);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('two quick taps in two places are two presses', () => {
    const go = vi.fn();
    render(main(go));
    tap(20_000, 40);
    tap(20_200, 120);
    expect(go).toHaveBeenCalledTimes(2);
  });
});
