/** The line at the foot of the item page, with a clock the test sets. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../../../app/workspace';
import { I18nProvider } from '../../../../i18n';
import { TillClient, type Err } from '../../../../lib/client';
import { TillClientProvider } from '../../../../lib/client-context';
import type { Desk } from '../../../../lib/desk';
import { Done } from './Done';
import { ItemRoom, useItemRoom } from './ItemRoom';

let desk: Desk;
const Hand = () => {
  desk = useItemRoom().desk;
  return null;
};
beforeEach(() => {
  vi.useFakeTimers();
  const client = new TillClient(async () => ({ status: 200, body: { ok: true } }));
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <ItemRoom id="it_1">
            <Hand />
            <Done />
          </ItemRoom>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const say = (undo?: () => Promise<Err | null>) => act(async () => void (await desk.run({ name: 'A', why: (e) => e.error, act: async () => ({ done: { text: 'Gebucht', ...(undo === undefined ? {} : { undo }) } }) })));
const line = () => screen.queryByRole('status');

describe('the line', () => {
  it('goes after eight seconds, and not while the pointer is on it', async () => {
    await say();
    await pass(7900);
    expect(line()).not.toBeNull();
    fireEvent.pointerEnter(line()!);
    await pass(20_000);
    expect(line()).not.toBeNull();
    fireEvent.pointerLeave(line()!);
    await pass(8100);
    expect(line()).toBeNull();
  });
  it('stays while something is written, its own way back too', async () => {
    let end: (e: Err | null) => void = () => undefined;
    await say(() => new Promise((r) => (end = r)));
    fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await pass(20_000);
    expect(line()).toHaveTextContent('Gebucht');
    await act(async () => end(null));
    expect(line()).toBeNull();
  });
  it('a refused way back stays until it is closed, and is offered again only when it may go through', async () => {
    for (const [refusal, again] of [[{ ok: false, error: 'store_busy', retryable: true }, true], [{ ok: false, error: 'period_locked' }, false]] as [Err, boolean][]) {
      await say(async () => refusal);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' })));
      await pass(20_000);
      expect(line()).toHaveTextContent(`Nicht rückgängig gemacht: Gebucht. ${refusal.error}`);
      expect(screen.queryByRole('button', { name: 'Rückgängig' }) !== null).toBe(again);
      await act(async () => desk.close(desk.now().line!.id));
    }
  });
});
