/** Words put right on an invoice that is out («A list of corrections», Dominic's pick), against the real engine. Invented data only. */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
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

function show(book: EngineBook, id: string) {
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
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
    </TillClientProvider>,
  );
}
function issued(setting = 'on'): { book: EngineBook; id: string } {
  const book = engineBook();
  book.must('settings_set', { key: 'documents.edit_after_issue', value: setting });
  book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const id = book.draft([{ description: 'Wartung', unitPriceMinor: 18000, taxCode: 'UST81' }], { reference: '4410-C', notes: 'Rampe\nhinten' });
  book.must('issue_invoice', { invoiceId: id });
  return { book, id };
}
const list = () => screen.getByRole('region', { name: 'Nachträge' });
const lines = () => within(list()).getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell').slice(0, 3).map((c) => c.firstChild?.textContent));
const after = (book: EngineBook, id: string) => (book.read(id) as unknown as { afterIssue?: { issued: Row; changes: Row[] } }).afterIssue;

describe('Nachträge', () => {
  it('puts the reference right as a dated line, leaves what was issued, and «Rückgängig» takes the line away again', async () => {
    const { book, id } = issued();
    show(book, id);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Nachtrag' }));
    const store = screen.getByRole('button', { name: 'Nachtragen' });
    expect(store).toBeDisabled();
    const word = screen.getByRole('textbox', { name: 'Heute' });
    expect(word).toHaveValue('4410-C');
    await user.clear(word);
    await user.type(word, '4410-D{Enter}');
    await waitFor(() => expect(lines()).toEqual([['Bestellnummer Kunde', '4410-C', '4410-D']]));
    expect(screen.queryByRole('textbox', { name: 'Heute' })).toBeNull();
    expect(after(book, id)?.issued).toEqual({ reference: '4410-C' });
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    // The line goes; the books keep both steps.
    await waitFor(() => expect(lines()).toEqual([]));
    expect(after(book, id)?.changes.map((c) => [c.from, c.to])).toEqual([['4410-C', '4410-D'], ['4410-D', '4410-C']]);
    expect(list().querySelectorAll('s').length).toBe(0);
  });

  it('«Rückgängig» leaves a word that somebody else put right since, and says so', async () => {
    const { book, id } = issued();
    show(book, id);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Nachtrag' }));
    const word = screen.getByRole('textbox', { name: 'Heute' });
    await user.clear(word);
    await user.type(word, '4410-D{Enter}');
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    book.must('issued_document_edit', { documentId: id, fields: { reference: '4410-E' } });
    await user.click(undo);
    expect(await screen.findByText('Bestellnummer Kunde wurde inzwischen wieder geändert. Nichts zurückgenommen.')).toBeInTheDocument();
    expect(after(book, id)?.changes.map((c) => c.to)).toEqual(['4410-D', '4410-E']);
    // Each line says what stood there before it.
    await waitFor(() => expect(lines()).toEqual([['Bestellnummer Kunde', '4410-C', '4410-D'], ['Bestellnummer Kunde', '4410-D', '4410-E']]));
  });

  it('a note keeps its lines, an empty word takes it away, and a lost answer writes one line', async () => {
    const { book, id } = issued();
    show(book, id);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Nachtrag' }));
    await user.click(screen.getByRole('combobox', { name: 'Wort' }));
    await user.click(await screen.findByRole('option', { name: 'Interne Notiz' }));
    const note = screen.getByRole('textbox', { name: 'Heute' });
    expect(note).toHaveValue('Rampe\nhinten');
    await user.type(note, ' links');
    book.then('issued_document_edit', 'lose');
    await user.click(screen.getByRole('button', { name: 'Nachtragen' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Nachtragen' }));
    await waitFor(() => expect(after(book, id)?.changes.map((c) => c.to)).toEqual(['Rampe\nhinten links']));
    await waitFor(() => expect(lines()).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Nachtrag' }));
    await user.clear(screen.getByRole('textbox', { name: 'Heute' }));
    await user.click(screen.getByRole('button', { name: 'Nachtragen' }));
    await waitFor(() => expect(lines()[1]).toEqual(['Bestellnummer Kunde', '4410-C', '–']));
  });

  it('switched off, nothing is offered; what was put right before stays to be read', async () => {
    const { book, id } = issued('off');
    const first = show(book, id);
    await screen.findByText('Wartung');
    expect(screen.queryByRole('region', { name: 'Nachträge' })).toBeNull();
    first.unmount();
    book.must('settings_set', { key: 'documents.edit_after_issue', value: 'on' });
    book.must('issued_document_edit', { documentId: id, fields: { title: 'Lieferung' } });
    book.must('settings_set', { key: 'documents.edit_after_issue', value: 'off' });
    show(book, id);
    await waitFor(() => expect(lines()).toEqual([['Titel', '–', 'Lieferung']]));
    expect(screen.queryByRole('button', { name: 'Nachtrag' })).toBeNull();
  });
});
