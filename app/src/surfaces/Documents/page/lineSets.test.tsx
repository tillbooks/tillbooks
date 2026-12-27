/** Saved sets of lines on the page («In the search field», Dominic's pick), against the real engine. Invented data only. */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { ALLOW_ALL, CapabilitiesContext, type Capabilities } from '../../../lib/capabilities';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook, type Row } from './draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

function show(book: EngineBook, id: string, rights: Capabilities = ALLOW_ALL) {
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <CapabilitiesContext.Provider value={rights}>
        <I18nProvider>
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/documents/${id}`]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </CapabilitiesContext.Provider>
    </TillClientProvider>,
  );
}
const last = () => screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' });
const options = () => screen.queryAllByRole('option').map((o) => o.textContent);
const sets = (book: EngineBook) => (book.must('line_sets_list').lineSets as Row[]).map((s) => [s.name, s.lineCount]);
const save = (book: EngineBook, name: string, rows: Row[]) => (book.must('line_set_save', { name, rows }).lineSet as Row).id as string;
const words = (book: EngineBook, id: string) => book.read(id).lines.map((l) => [l.description, l.quantityMilli, l.unitPriceMinor]);

describe('Vorlagen in the last line', () => {
  it('a press into the empty field lists them with their total, one is added at once, and one undo takes it off', async () => {
    const book = engineBook();
    const item = book.item('Wasserfilter', 3950);
    save(book, 'Jahresservice', [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 18000, taxCode: 'UST81' }, { itemId: item, quantityMilli: 4000, taxCode: 'UST81' }]);
    const id = book.draft([{ description: 'Anfahrt', unitPriceMinor: 5000, taxCode: 'UST81' }]);
    show(book, id);
    const user = userEvent.setup();
    await user.click(await last());
    expect(await screen.findByRole('option', { name: /Jahresservice/ })).toHaveTextContent('Jahresservice2 Positionen338.00');
    await user.click(screen.getByRole('option', { name: /Jahresservice/ }));
    expect(await screen.findByText(/2 Positionen eingefügt/)).toBeInTheDocument();
    expect(words(book, id)).toEqual([['Anfahrt', 1000, 5000], ['Wartung', 1000, 18000], ['Wasserfilter', 4000, 3950]]);
    expect(options()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(words(book, id)).toEqual([['Anfahrt', 1000, 5000]]));
  });

  it('typing finds sets and articles; Enter takes the article it always took, the set only where no article fits', async () => {
    const book = engineBook();
    book.item('Service-Paket', 9000);
    save(book, 'Service Region', [{ description: 'Pauschale', unitPriceMinor: 1500, taxCode: 'UST81' }]);
    const id = book.draft([]);
    show(book, id);
    const user = userEvent.setup();
    await user.type(await last(), 'service');
    await screen.findByRole('option', { name: /Service Region/ });
    expect(options()).toEqual(['Service Region1 Position15.00', expect.stringContaining('Service-Paket'), 'Als freier Text: service']);
    expect(screen.getByRole('option', { name: /Service-Paket/ })).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(words(book, id).map((l) => l[0])).toEqual(['Service-Paket']));
    await user.type(await last(), 'region');
    await waitFor(() => expect(screen.getByRole('option', { name: /Service Region/ })).toHaveAttribute('aria-selected', 'true'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(words(book, id).map((l) => l[0])).toEqual(['Service-Paket', 'Pauschale']));
    expect(await last()).toHaveValue('');
  });

  it('the cursor that comes back by itself opens nothing, Enter in the open empty list takes nothing, Escape closes it', async () => {
    const book = engineBook();
    save(book, 'Satz', [{ description: 'Pauschale', unitPriceMinor: 1500, taxCode: 'UST81' }]);
    const id = book.draft([]);
    show(book, id);
    const user = userEvent.setup();
    const field = await last();
    act(() => field.focus());
    expect(options()).toEqual([]);
    expect(book.count('line_sets_list')).toBe(0);
    await user.keyboard('{ArrowDown}');
    await screen.findByRole('option', { name: /Satz/ });
    await user.keyboard('{Enter}');
    expect(book.count('document_edit')).toBe(0);
    await user.keyboard('{Escape}');
    expect(options()).toEqual([]);
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await waitFor(() => expect(words(book, id)).toEqual([['Pauschale', 1000, 1500]]));
  });

  it('an article that was marked stays marked when the sets arrive above it', async () => {
    const book = engineBook();
    book.item('Service klein', 9000);
    book.item('Service gross', 12000);
    save(book, 'Service Region', [{ description: 'Pauschale', unitPriceMinor: 1500, taxCode: 'UST81' }]);
    const id = book.draft([]);
    book.then('line_sets_list', 'hold');
    show(book, id);
    const user = userEvent.setup();
    await user.type(await last(), 'service');
    const second = (await screen.findAllByRole('option'))[1]!;
    await user.hover(second);
    const chosen = second.textContent;
    expect(chosen).toMatch(/^Service (klein|gross)/);
    expect(screen.queryByRole('option', { name: /Service Region/ })).toBeNull();
    act(() => book.release());
    await screen.findByRole('option', { name: /Service Region/ });
    expect(screen.getByRole('option', { selected: true }).textContent).toBe(chosen);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(book.read(id).lines.map((l) => [l.description, l.unitPriceMinor])).toEqual([chosen!.includes('gross') ? ['Service gross', 12000] : ['Service klein', 9000]]));
  });

  it('a set that no longer fits is named with the row and the reason, and the words stand there again', async () => {
    const book = engineBook();
    const item = book.item('Dichtung', 1200);
    save(book, 'Alt', [{ itemId: item, quantityMilli: 1000 }]);
    book.must('archive_item', { itemId: item });
    const id = book.draft([]);
    show(book, id);
    const user = userEvent.setup();
    await user.type(await last(), 'alt');
    await user.click(await screen.findByRole('option', { name: /^Alt/ }));
    expect(await screen.findByText(/«Alt» passt hier nicht\. Dichtung: /)).toBeInTheDocument();
    expect(book.read(id).lines).toEqual([]);
  });
});

describe('keeping ticked rows as a Vorlage', () => {
  it('ticks two positions, names them, and the set is in the list at the next press', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'A', unitPriceMinor: 100, taxCode: 'UST81' }, { description: 'B', unitPriceMinor: 200, taxCode: 'UST81' }, { description: 'C', unitPriceMinor: 300, taxCode: 'UST81' }]);
    show(book, id);
    const user = userEvent.setup();
    await user.click(await last());
    await waitFor(() => expect(book.count('line_sets_list')).toBe(1));
    expect(screen.queryByRole('button', { name: /als Vorlage sichern/ })).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: 'Position 1 auswählen' }));
    await user.click(screen.getByRole('checkbox', { name: 'Position 3 auswählen' }));
    await user.click(screen.getByRole('button', { name: '2 Positionen als Vorlage sichern' }));
    const name = screen.getByRole('textbox', { name: 'Name der Vorlage' });
    expect(name).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Sichern' })).toBeDisabled();
    await user.type(name, 'Zwei{Enter}');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name der Vorlage' })).toBeNull());
    expect(sets(book)).toEqual([['Zwei', 2]]);
    expect(screen.getByRole('checkbox', { name: 'Position 1 auswählen' })).not.toBeChecked();
    await user.click(await last());
    expect(await screen.findByRole('option', { name: /Zwei/ })).toHaveTextContent('4.00');
    expect(book.read(id).lines.length).toBe(3);
  });

  it('a name that is taken is said at the field, and a lost answer keeps one set, not two', async () => {
    const book = engineBook();
    save(book, 'Da', [{ description: 'x', unitPriceMinor: 1, taxCode: 'UST81' }]);
    const id = book.draft([{ description: 'A', unitPriceMinor: 100, taxCode: 'UST81' }]);
    show(book, id);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'Position 1 auswählen' }));
    await user.click(screen.getByRole('button', { name: '1 Position als Vorlage sichern' }));
    await user.type(screen.getByRole('textbox', { name: 'Name der Vorlage' }), 'da{Enter}');
    expect(await screen.findByText('Eine Vorlage «Da» gibt es schon.')).toBeInTheDocument();
    book.then('line_set_save', 'lose');
    await user.type(screen.getByRole('textbox', { name: 'Name der Vorlage' }), 'mals{Enter}');
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Sichern' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name der Vorlage' })).toBeNull());
    expect(sets(book).map((s) => s[0])).toEqual(['damals', 'Da']);
  });

  it('nobody without the right to write a document is asked to keep one', async () => {
    const book = engineBook();
    const id = book.draft([{ description: 'A', unitPriceMinor: 100, taxCode: 'UST81' }]);
    show(book, id, { ...ALLOW_ALL, can: (c: string) => c !== 'issue' } as Capabilities);
    expect(await screen.findByRole('group', { name: /^Position 1/ })).toBeInTheDocument();
    expect(within(document.body).queryByRole('checkbox', { name: 'Position 1 auswählen' })).toBeNull();
  });
});
