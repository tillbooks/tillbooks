import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { SettledButton } from './SettledButton';

const stand = () => act(() => new Promise((done) => setTimeout(done, 650)));
const show = () => {
  const press = vi.fn();
  const of = (since: number) => (
    <SettledButton since={since} className="btn" onPress={press}>
      Meine
    </SettledButton>
  );
  const { rerender } = render(of(1));
  return { press, offer: (since: number) => rerender(of(since)), button: screen.getByRole('button') };
};

it('a press that began on another offer chooses nothing, however long it lasts', async () => {
  const { press, offer, button } = show();
  await stand();
  fireEvent.pointerDown(button);
  offer(2);
  await stand();
  fireEvent.click(button, { detail: 1 });
  expect(press).not.toHaveBeenCalled();
  fireEvent.pointerDown(button);
  fireEvent.click(button, { detail: 1 });
  expect(press).toHaveBeenCalledTimes(1);
});

it('a new offer has to stand for a moment too', async () => {
  const { press, offer, button } = show();
  await stand();
  offer(2);
  fireEvent.click(button, { detail: 0 });
  expect(press).not.toHaveBeenCalled();
});

it('a press that ended elsewhere does not hold up a screen reader', async () => {
  const { press, button } = show();
  fireEvent.pointerDown(button);
  await stand();
  fireEvent.click(button, { detail: 0 });
  expect(press).toHaveBeenCalledTimes(1);
});

it('a key pressed too early does not choose when it is let go', async () => {
  const { press, button } = show();
  fireEvent.keyDown(button, { key: 'Enter' });
  await stand();
  fireEvent.click(button, { detail: 0 });
  expect(press).not.toHaveBeenCalled();
});
