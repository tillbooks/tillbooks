/**
 * The company's own VAT number is missing on an invoice that shows VAT (owner, 23.12.2026): the page says it, issues
 * all the same, and takes the number on the spot. Against the real engine; all data invented.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
import { engineBook, type EngineBook } from './draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const KEY = 'invoices.issue_without_vat_number';
const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };

function show(book: EngineBook, id: string, rights: Capabilities = ALLOW_ALL) {
  render(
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

/** A book whose payment part is complete; only the VAT number is open. */
function world(mode?: string) {
  const book = engineBook();
  book.must('set_creditor_profile', { iban: 'CH4431999123000889012', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } });
  book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' } } });
  if (mode !== undefined) book.must('settings_set', { key: KEY, value: mode });
  const id = book.draft([montage]);
  const number = () => (book.must('get_company_profile', {}).profile as { mwstNo: string | null }).mwstNo;
  return { book, id, number, status: () => book.read(id).document.status };
}

async function openIssue(id: string, book: EngineBook, rights?: Capabilities) {
  show(book, id, rights);
  await screen.findByTestId('beleg-total');
  await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
  return screen.findByRole('dialog', { name: /ausstellen/i });
}
const go = (popup: HTMLElement) => userEvent.click(within(popup).getByRole('button', { name: 'Ausstellen' }));

describe('an invoice without the company\'s VAT number', () => {
  it('says so and issues when the field stays empty', async () => {
    const w = world();
    const popup = await openIssue(w.id, w.book);
    expect(popup).toHaveTextContent(/MWST-Nummer/);
    expect(await within(popup).findByLabelText('Deine MWST-Nummer')).toHaveValue('');
    await go(popup);
    await waitFor(() => expect(w.status()).toBe('issued'));
    expect(w.number()).toBeNull();
  }, 30000);

  it('takes the number, stores it in the company and prints it', async () => {
    const w = world();
    const popup = await openIssue(w.id, w.book);
    await userEvent.type(await within(popup).findByLabelText('Deine MWST-Nummer'), 'che 123456788');
    await go(popup);
    await waitFor(() => expect(w.status()).toBe('issued'));
    expect(w.number()).toBe('CHE-123.456.788 MWST');
  }, 30000);

  it('a number that is none holds the press and stores nothing', async () => {
    const w = world();
    const popup = await openIssue(w.id, w.book);
    const field = await within(popup).findByLabelText('Deine MWST-Nummer');
    await userEvent.type(field, '123');
    await go(popup);
    expect(await within(popup).findByRole('alert')).toBeInTheDocument();
    expect(field).toHaveFocus();
    expect([w.status(), w.number()]).toEqual(['draft', null]);
  }, 30000);

  it('refuse: the press without it is refused in words, with it the invoice goes out', async () => {
    const w = world('refuse');
    const popup = await openIssue(w.id, w.book);
    const field = await within(popup).findByLabelText('Deine MWST-Nummer');
    await go(popup);
    await waitFor(() => expect(within(popup).getAllByRole('alert').length).toBeGreaterThan(0));
    expect(popup).not.toHaveTextContent('needs_vat_number');
    expect(w.status()).toBe('draft');
    await userEvent.type(field, 'CHE-123.456.788');
    await go(popup);
    await waitFor(() => expect(w.status()).toBe('issued'));
  }, 30000);

  it('a person who may not change the company sees the sentence and no field', async () => {
    const w = world();
    const popup = await openIssue(w.id, w.book, { ...ALLOW_ALL, can: (c: string) => c !== 'manage_settings' && c !== 'manage_company' } as Capabilities);
    await waitFor(() => expect(popup).toHaveTextContent(/MWST-Nummer/));
    expect(within(popup).queryByLabelText('Deine MWST-Nummer')).toBeNull();
  }, 30000);
});
