/** The undo toast of a page that stores at once (S23, S24): the last act first, one after the other, never past a refusal. */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../i18n';
import { useUndoToast } from './UndoToast';

function Page({ first, second }: { first: () => Promise<boolean | 'gone'>; second: () => Promise<boolean | 'gone'> }) {
  const undo = useUndoToast();
  return (
    <>
      <button type="button" onClick={() => undo.say('Erste', first)}>
        eins
      </button>
      <button type="button" onClick={() => undo.say('Zweite', second)}>
        zwei
      </button>
      <button type="button" onClick={() => undo.refuse('Geht nicht', { label: 'Dahin', run: () => undo.say('Dort') })}>
        nein
      </button>
      <input aria-label="Feld" />
      {undo.toast}
    </>
  );
}
const mount = (first: () => Promise<boolean | 'gone'> = vi.fn(async () => true), second: () => Promise<boolean | 'gone'> = vi.fn(async () => true)) => {
  render(
    <I18nProvider initialLocale="de-CH">
      <Page first={first} second={second} />
    </I18nProvider>,
  );
  return { first, second };
};
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));

describe('UndoToast', () => {
  it('takes back the last act by the button and the one before it by Ctrl Z', async () => {
    const { first, second } = mount();
    await press('eins');
    await press('zwei');
    await press('Rückgängig');
    expect(await screen.findByText('Zurückgenommen: Zweite')).toBeInTheDocument();
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(await screen.findByText('Zurückgenommen: Erste')).toBeInTheDocument();
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(first).toHaveBeenCalledOnce();
  });

  it('a step with nothing left to take back leaves the line without a word, and the one before it is next', async () => {
    const first = vi.fn(async () => true as const);
    const second = vi.fn(async () => 'gone' as const);
    mount(first, second);
    await press('eins');
    await press('zwei');
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(second).toHaveBeenCalledOnce());
    expect(screen.queryByText(/Zurückgenommen/)).toBeNull();
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(await screen.findByText('Zurückgenommen: Erste')).toBeInTheDocument();
    expect(second).toHaveBeenCalledOnce();
  });

  it('a step the engine refused to take back stays the next one', async () => {
    const first = vi.fn(async () => false);
    mount(first);
    await press('eins');
    await press('Rückgängig');
    await waitFor(() => expect(first).toHaveBeenCalledOnce());
    expect(screen.queryByText(/Zurückgenommen/)).toBeNull();
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(first).toHaveBeenCalledTimes(2));
  });

  it('an act stored while an undo still runs is not the one that is lost', async () => {
    // The undo of «Erste» is under way when «Zweite» is stored. The finished undo must take «Erste» off the steps, not
    // whatever is last by then: else «Zweite» could never be taken back and «Erste» would be taken back twice.
    let finish: (done: boolean) => void = () => undefined;
    const first = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const second = vi.fn(async () => true);
    mount(first, second);
    await press('eins');
    await press('Rückgängig');
    await waitFor(() => expect(first).toHaveBeenCalledOnce());
    await press('zwei');
    finish(true);
    // The newer act keeps its line and its button; the finished undo does not write over it.
    await waitFor(() => expect(screen.getByText('Zweite')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Rückgängig' })).toBeInTheDocument();
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(second).toHaveBeenCalledOnce());
    expect(await screen.findByText('Zurückgenommen: Zweite')).toBeInTheDocument();
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it('a refusal that arrives while an undo runs stays, and an undo that throws leaves its step', async () => {
    let finish: (done: boolean) => void = () => undefined;
    const first = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const second = vi.fn(async (): Promise<boolean> => {
      throw new Error('Netz weg');
    });
    mount(first, second);
    await press('eins');
    await press('Rückgängig');
    await waitFor(() => expect(first).toHaveBeenCalledOnce());
    await press('nein');
    finish(true);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Geht nicht'));
    expect(screen.queryByText(/Zurückgenommen/)).toBeNull();
    // The step whose undo throws is still the next one, and nothing is locked.
    await press('zwei');
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(second).toHaveBeenCalledOnce());
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(second).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Zurückgenommen/)).toBeNull();
    expect(first).toHaveBeenCalledOnce();
  });

  it('a press takes back the act it began on, although a newer one takes its place before the finger lifts', async () => {
    const { first, second } = mount();
    await press('eins');
    const button = screen.getByRole('button', { name: 'Rückgängig' });
    fireEvent.pointerDown(button);
    fireEvent.click(screen.getByRole('button', { name: 'zwei' }));
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    await waitFor(() => expect(first).toHaveBeenCalledOnce());
    expect(second).not.toHaveBeenCalled();
    // The newer act keeps its line and its button, and a press let go elsewhere holds nothing.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Rückgängig' }));
    fireEvent.pointerUp(document.body);
    fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(second).toHaveBeenCalledOnce());
    expect(first).toHaveBeenCalledOnce();
  });

  it('a press let go elsewhere holds nothing: the next click takes back the act on the line', async () => {
    const { first, second } = mount();
    await press('eins');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Rückgängig' }));
    fireEvent.pointerUp(document.body);
    fireEvent.click(screen.getByRole('button', { name: 'zwei' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(second).toHaveBeenCalledOnce());
    expect(first).not.toHaveBeenCalled();
  });

  it('leaves Ctrl Z in a field to the field', async () => {
    const { first } = mount();
    await press('eins');
    await userEvent.click(screen.getByRole('textbox', { name: 'Feld' }));
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(first).not.toHaveBeenCalled();
  });

  it('a refusal is an alert with the way to its repair, and offers no undo', async () => {
    mount();
    await press('nein');
    expect(screen.getByRole('alert')).toHaveTextContent('Geht nicht');
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    await press('Dahin');
    expect(await screen.findByText('Dort')).toBeInTheDocument();
  });
});
