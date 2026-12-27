/** ChoiceCell: where the keyboard stands after a choice. */
import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../i18n';
import { ChoiceAmount } from './ChoiceAmount';
import { ChoiceCell } from './ChoiceCell';
import { ChoiceDay } from './ChoiceDay';

/** A host as the pages are: it holds the open state and closes the list itself once the choice is stored. */
function Host() {
  const openState = useState(false);
  const [value, setValue] = useState('frei');
  return (
    <I18nProvider>
      <ChoiceCell
        label="Stand"
        value={value}
        openState={openState}
        choices={[
          { key: 'a', label: 'Frei', checked: value === 'frei', onPick: () => openState[1](false) },
          { key: 'b', label: 'Gesperrt', checked: value === 'gesperrt', onPick: () => { setValue('gesperrt'); openState[1](false); } },
        ]}
      />
      <button type="button">Daneben</button>
    </I18nProvider>
  );
}

describe('ChoiceCell', () => {
  it('after a choice the host stored, the keyboard stands on the value again', async () => {
    render(<Host />);
    const value = screen.getByRole('button', { name: 'Stand' });
    await userEvent.click(value);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gesperrt' }));
    expect(screen.queryByRole('radio', { name: 'Gesperrt' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stand' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Stand' })).toHaveTextContent('gesperrt');
  });

  it('Escape closes and gives the value the keyboard back', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Stand' }));
    await screen.findByRole('radio', { name: 'Frei' });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('radio', { name: 'Frei' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stand' })).toHaveFocus();
  });
});

describe('an amount typed in the list', () => {
  async function typed(onStore: (minor: number) => void) {
    render(
      <I18nProvider>
        <ChoiceCell label="Limite" value="keine" choices={[]} typed={() => <ChoiceAmount label="Betrag" currency="CHF" start={null} disabled={false} onBad={() => undefined} onStore={onStore} />} />
        <button type="button">Daneben</button>
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Limite' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Betrag' }), '700');
  }

  it('a press beside the list stores it, once', async () => {
    const onStore = vi.fn();
    await typed(onStore);
    await userEvent.click(screen.getByRole('button', { name: 'Daneben' }));
    expect(onStore.mock.calls).toEqual([[70000]]);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('Enter stores it once, also when the list is left afterwards', async () => {
    const onStore = vi.fn();
    await typed(onStore);
    await userEvent.keyboard('{Enter}');
    await userEvent.click(screen.getByRole('button', { name: 'Daneben' }));
    expect(onStore.mock.calls).toEqual([[70000]]);
  });

  it('Escape stores nothing', async () => {
    const onStore = vi.fn();
    await typed(onStore);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(onStore).not.toHaveBeenCalled();
  });

  it('a press on the value it hangs from stores it, once, and closes the list', async () => {
    const onStore = vi.fn();
    await typed(onStore);
    await userEvent.click(screen.getByRole('button', { name: 'Limite' }));
    expect(onStore.mock.calls).toEqual([[70000]]);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('another window comes to the front: half a figure stays typed and is not stored', async () => {
    const onStore = vi.fn();
    await typed(onStore);
    const field = screen.getByRole('textbox', { name: 'Betrag' });
    // The browser says blur, and the cursor still stands in the field.
    fireEvent.blur(field);
    expect(document.activeElement).toBe(field);
    expect(onStore).not.toHaveBeenCalled();
    await userEvent.type(field, '0');
    await userEvent.keyboard('{Enter}');
    expect(onStore.mock.calls).toEqual([[700000]]);
  });

  /** The list of a fee: choices, and an amount under them. */
  async function withChoices(onStore: (minor: number) => void, onPick: () => void) {
    render(
      <I18nProvider>
        <ChoiceCell label="Gebühr" value="40.00" choices={[{ key: 'none', label: 'Keine Gebühr', checked: false, onPick }]} typed={() => <ChoiceAmount label="Andere" currency="CHF" start={null} disabled={false} onBad={() => undefined} onStore={onStore} />} />
        <button type="button">Daneben</button>
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Gebühr' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Andere' }), '7');
  }

  it('a press on a choice wins over the figure typed', async () => {
    const [onStore, onPick] = [vi.fn(), vi.fn()];
    await withChoices(onStore, onPick);
    await userEvent.click(screen.getByRole('radio', { name: 'Keine Gebühr' }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onStore).not.toHaveBeenCalled();
  });

  it('a press on the empty ground of the list stores nothing', async () => {
    const onStore = vi.fn();
    await withChoices(onStore, () => undefined);
    await userEvent.click(screen.getByRole('dialog', { name: 'Gebühr' }));
    expect(onStore).not.toHaveBeenCalled();
  });

  it('Tab to a line of the list stores nothing, Tab out of the list stores once', async () => {
    const onStore = vi.fn();
    await withChoices(onStore, () => undefined);
    await userEvent.tab({ shift: true });
    expect(screen.getByRole('radio', { name: 'Keine Gebühr' })).toHaveFocus();
    expect(onStore).not.toHaveBeenCalled();
    await userEvent.tab();
    expect(screen.getByRole('textbox', { name: 'Andere' })).toHaveFocus();
    await userEvent.tab();
    expect(onStore.mock.calls).toEqual([[700]]);
  });

  it('refused after the list was left: the list comes back with the words', async () => {
    function Refused() {
      const [refusal, setRefusal] = useState<string | null>(null);
      return (
        <I18nProvider>
          <ChoiceCell label="Limite" value="keine" choices={[]} refusal={refusal} typed={() => <ChoiceAmount label="Betrag" currency="CHF" start={null} disabled={false} onBad={() => undefined} onStore={() => window.setTimeout(() => setRefusal('Geht nicht.'), 20)} />} />
          <button type="button">Daneben</button>
        </I18nProvider>
      );
    }
    render(<Refused />);
    await userEvent.click(screen.getByRole('button', { name: 'Limite' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Betrag' }), '700');
    await userEvent.click(screen.getByRole('button', { name: 'Daneben' }));
    expect(await screen.findByText('Geht nicht.')).toBeInTheDocument();
  });
});

describe('a day typed in the list', () => {
  async function typed(text: string, onStore: (day: string) => void, onBad: (why: string, typed: string) => void) {
    render(
      <I18nProvider>
        <ChoiceCell label="Fällig" value="31.01.2027" choices={[]} typed={() => <ChoiceDay label="Anderer Tag" start={null} after="2027-01-31" disabled={false} onBad={onBad} onStore={onStore} />} />
        <button type="button">Daneben</button>
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Fällig' }));
    const field = await screen.findByRole('textbox', { name: 'Anderer Tag' });
    await userEvent.type(field, text);
    return field;
  }

  it('Enter stores the day once', async () => {
    const [onStore, onBad] = [vi.fn(), vi.fn()];
    await typed('15.02.2027{Enter}', onStore, onBad);
    await userEvent.click(screen.getByRole('button', { name: 'Daneben' }));
    expect(onStore.mock.calls).toEqual([['2027-02-15']]);
    expect(onBad).not.toHaveBeenCalled();
  });

  it('what is no day is told as typed and marks the field, until something else is typed', async () => {
    const [onStore, onBad] = [vi.fn(), vi.fn()];
    const field = await typed('abc{Enter}', onStore, onBad);
    expect(onBad.mock.calls).toEqual([['no_day', 'abc']]);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await userEvent.type(field, 'd');
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(onStore).not.toHaveBeenCalled();
  });

  it('a day that is not after the printed one is told as such', async () => {
    const [onStore, onBad] = [vi.fn(), vi.fn()];
    await typed('31.01.2027{Enter}', onStore, onBad);
    expect(onBad.mock.calls).toEqual([['too_early', '31.01.2027']]);
    expect(onStore).not.toHaveBeenCalled();
  });

  it('another window comes to the front: the day is not stored; a press beside the list stores it', async () => {
    const [onStore, onBad] = [vi.fn(), vi.fn()];
    const field = await typed('15.02.2027', onStore, onBad);
    fireEvent.blur(field);
    expect(onStore).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Daneben' }));
    expect(onStore.mock.calls).toEqual([['2027-02-15']]);
  });
});
