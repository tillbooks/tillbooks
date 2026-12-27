/**
 * One press of Ausstellen owns everything from the first thing it stores to its answer, and the popup is closed by the
 * person, by the way to what is missing, or by the issue: by nothing else (critic r5: K1, K2, K3). Real engine, invented data.
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import { allowConsole } from '../../../test-console';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook } from './draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const OWN = { iban: 'CH9300762011623852957', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } };
function show(book: EngineBook, path: string) {
  allowConsole(/not wrapped in act/);
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[`/documents/${path}`]}>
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
const at = (key: string) => document.querySelector<HTMLInputElement>(`[data-field="${key}"]`);
const field = async (key: string) => {
  await waitFor(() => expect(at(key)).not.toBeNull());
  return at(key) as HTMLInputElement;
};
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const popup = () => document.querySelector<HTMLElement>('.beleg-issue');
const main = () => [...document.querySelectorAll<HTMLButtonElement>('.beleg-page button')].find((b) => b.textContent === 'Ausstellen') as HTMLButtonElement;
const inPopup = (name: string) => [...(popup()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === name) as HTMLButtonElement;
const typed = async (key: string, text: string) => {
  const el = await field(key);
  act(() => el.focus());
  fireEvent.change(el, { target: { value: text } });
  act(() => at(key)?.blur());
};
const answer = async (book: EngineBook) => {
  await wait(20);
  while (book.held() > 0) {
    book.release();
    await wait(30);
  }
  await wait(60);
};
const openPopup = async () => {
  await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
  await wait(30);
  fireEvent.click(main());
  await waitFor(() => expect(popup()).not.toBeNull());
};


const FULL = { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' };
const vat = (book: EngineBook) => (book.must('get_company_profile').profile as { mwstNo: string | null }).mwstNo;
const status = (book: EngineBook, id: string) => book.read(id).document.status;
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map((x) => x.textContent ?? '').join(' ').trim();
/** A company with its account and a customer with an address: only the VAT number is missing. */
const paid = () => {
  const book = engineBook();
  book.must('set_creditor_profile', OWN);
  book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
  return book;
};

describe('one press of Ausstellen', () => {
  it('while it books, Escape does not close the popup, and a refusal is read there', async () => {
    const book = paid();
    book.must('settings_set', { key: 'invoices.issue_without_vat_number', value: 'refuse' });
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    book.then('issue_invoice', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.click(main());
    await wait(30);
    expect(popup()).not.toBeNull();
    await answer(book);
    expect(status(book, id)).toBe('draft');
    expect(popup()?.textContent).toContain('MWST-Nummer fehlt');
    // Answered, it closes again.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(popup()).toBeNull());
  }, 30_000);

  it('what comes to stand in the way is said in the open popup, holds its button and leads there', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    const number = await field('press:vatNumber');
    act(() => number.focus());
    book.other(id, [{ op: 'line_add', ref: 'x', line: { description: 'Agent', taxCode: 'UST81' } }]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(inPopup('1 ohne Preis')).toBeDefined());
    expect(document.activeElement).toBe(at('press:vatNumber'));
    expect(inPopup('Ausstellen')).toBeDisabled();
    fireEvent.click(inPopup('1 ohne Preis'));
    await waitFor(() => expect(popup()).toBeNull());
    await waitFor(() => expect((document.activeElement as HTMLElement).dataset.field).toMatch(/:price$/));
  }, 30_000);

  it('nothing is stored while something typed for the press can not be', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-123.456.788');
    await typed('press:creditorStreet', 'Musterweg');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(100);
    expect(alerts()).not.toBe('');
    expect(book.asked.filter((a) => a.verb === 'update_company_profile' || a.verb === 'set_creditor_profile')).toEqual([]);
    expect(vat(book)).toBeNull();
  }, 30_000);

  it('a number with a swapped digit is not stored, and the page says what is wrong with it', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-222.222.252');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(alerts()).toContain('Letzte Ziffer passt nicht'));
    expect(vat(book)).toBeNull();
    expect(status(book, id)).toBe('draft');
  }, 30_000);

  it('a number the company got meanwhile stays, and the page names it', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-222.222.225');
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(alerts()).toContain('CHE-111.111.118 MWST'));
    expect(vat(book)).toBe('CHE-111.111.118 MWST');
    expect(status(book, id)).toBe('draft');
  }, 30_000);

  it('an address the company got between the page asking and storing stays: the engine refuses the older version', async () => {
    const book = engineBook();
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    for (const [key, text] of [['creditorStreet', 'Musterweg'], ['creditorZip', '8000'], ['creditorTown', 'Zürich'], ['iban', OWN.iban]] as const) await typed(`press:${key}`, text);
    book.then('get_company_profile', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    const theirs = { street: 'Hafenweg', buildingNo: '1', zip: '4057', town: 'Basel', country: 'CH' };
    book.must('set_creditor_profile', { address: theirs });
    await answer(book);
    await waitFor(() => expect(alerts()).toContain('Die Adresse wurde inzwischen geändert'));
    expect((book.must('get_company_profile').profile as { creditorAddress: unknown }).creditorAddress).toEqual(theirs);
    expect(status(book, id)).toBe('draft');
  }, 30_000);

  for (const [value, said] of [['allow', true], ['refuse', false]] as const)
    it(`${value}: «ohne Zahlteil ausgestellt» is ${said ? '' : 'not '}said`, async () => {
      const book = engineBook();
      book.must('set_creditor_profile', OWN);
      book.must('settings_set', { key: 'invoices.issue_without_payment_part', value });
      const id = book.draft([montage]);
      show(book, id);
      await openPopup();
      await field(`press:customerStreet:${book.contactId}`);
      expect(popup()?.textContent?.includes('ohne Zahlteil ausgestellt')).toBe(said);
    }, 30_000);

  it('two accounts of turnover stand together, the VAT last (the picked page)', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    const accounts = (book.must('list_accounts').accounts as { id: string; number: string }[]);
    const other = accounts.find((a) => a.number === '3400');
    expect(other, 'the chart of a new book has 3400').toBeDefined();
    const itemId = book.item('Schulung', 36000, { revenueAccountId: other?.id });
    const id = book.draft([montage, { itemId, fillFromItem: true, quantityMilli: 1000 }, { ...montage, description: 'Anfahrt' }]);
    show(book, id);
    await openPopup();
    const rows = () => [...(popup()?.querySelectorAll('.entry-preview-lines tbody tr') ?? [])].map((r) => (r.textContent ?? '').slice(0, 4));
    await waitFor(() => expect(rows()).toEqual(['1100', '3200', '3400', '2200']));
    expect(status(book, id)).toBe('draft');
  }, 30_000);

  it('the booking stands there before the press, also while an address or the account is asked for', async () => {
    const lines = () => [...(popup()?.querySelectorAll('.entry-preview-lines tbody tr') ?? [])].map((r) => (r.textContent ?? '').slice(0, 4));
    for (const [allow, lack] of [[false, 'address'], [true, 'address'], [true, 'account'], [false, 'account']] as const) {
      const book = engineBook();
      if (lack === 'address') book.must('set_creditor_profile', OWN);
      else book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
      if (allow) book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
      const id = book.draft([montage]);
      show(book, id);
      await openPopup();
      await waitFor(() => expect(lines()).toEqual(['1100', '3200', '2200']));
      expect(document.querySelector('[data-field^="press:c"]'), 'it is asked for in the same window').not.toBeNull();
      expect(status(book, id)).toBe('draft');
      cleanup();
      resetSettingsCatalogForTests();
      sessionStorage.clear();
    }
  }, 60_000);

  it('what no field here can mend is said beside the booking', async () => {
    const book = paid();
    const id = book.draft([{ ...montage, quantityMilli: 1000, unitPriceMinor: 100_000_000_000 }]);
    show(book, id);
    await openPopup();
    await waitFor(() => expect(popup()?.querySelector('.entry-preview-said')?.textContent ?? '').not.toBe(''));
    expect(popup()?.querySelector('.entry-preview-lines')).not.toBeNull();
  }, 30_000);
});
