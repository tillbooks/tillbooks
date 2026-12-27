import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';

import { handOn, onHand } from './headHand';

let table: HTMLTableElement;
let head: HTMLElement;
let cell: HTMLElement;
const stops: (() => void)[] = [];
const listen = (again: () => void = () => undefined) => {
  const stop = onHand(again);
  stops.push(stop);
  return stop;
};

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<table><thead><tr><th>Name</th></tr></thead><tbody><tr><td>Schraube</td></tr></tbody></table>';
  table = document.querySelector('table') as HTMLTableElement;
  head = document.querySelector('th') as HTMLElement;
  cell = document.querySelector('td') as HTMLElement;
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
});

describe('the hand on the head', () => {
  it('a mouse and a pen are on it while they are over it; a finger has no place', () => {
    listen();
    fireEvent.pointerOver(head, { pointerType: 'pen' });
    expect(handOn(table)).toBe(true);
    fireEvent.pointerOver(head, { pointerType: 'touch' });
    expect(handOn(table)).toBe(false);
    fireEvent.pointerOver(head, { pointerType: 'mouse' });
    expect(handOn(table)).toBe(true);
    fireEvent.pointerOver(cell, { pointerType: 'mouse' });
    expect(handOn(table)).toBe(false);
  });

  it('a press ends with its click, with a release that has none, when the browser takes it, or once no button is down', () => {
    const again = vi.fn();
    listen(again);
    const press = () => {
      fireEvent.pointerDown(cell, { pointerType: 'mouse' });
      vi.advanceTimersByTime(5000);
      expect(handOn(table)).toBe(true);
      again.mockClear();
    };
    const over = (after: number) => {
      vi.advanceTimersByTime(after);
      expect(handOn(table)).toBe(false);
      expect(again).toHaveBeenCalled();
    };
    press();
    fireEvent.pointerUp(cell);
    vi.advanceTimersByTime(10);
    expect(handOn(table)).toBe(true);
    fireEvent.click(cell);
    expect(handOn(table)).toBe(true);
    over(0);
    press();
    fireEvent.pointerUp(cell);
    over(60);
    press();
    fireEvent.pointerCancel(cell);
    over(0);
    press();
    fireEvent.pointerOver(cell, { pointerType: 'mouse', buttons: 1 });
    vi.advanceTimersByTime(100);
    expect(handOn(table)).toBe(true);
    again.mockClear();
    fireEvent.pointerOver(cell, { pointerType: 'mouse', buttons: 0 });
    over(0);
  });

  it('one of two lists that goes leaves the other its ears; the last one takes them along', () => {
    const [first, second] = [vi.fn(), vi.fn()];
    const stop = listen(first);
    const last = listen(second);
    stop();
    fireEvent.pointerOver(head, { pointerType: 'mouse' });
    expect([first.mock.calls.length, second.mock.calls.length, handOn(table)]).toEqual([0, 1, true]);
    last();
    fireEvent.pointerOver(head, { pointerType: 'mouse' });
    expect([second.mock.calls.length, handOn(table)]).toEqual([1, false]);
  });
});
