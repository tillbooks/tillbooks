/**
 * Non-author critic, round 4 of the invoice page (docs/critics/invoice-page-r4.md). The findings were `it.fails` and are
 * repaired. Two of them say in one place what a person does or reads now; each place names it. Against the real engine.
 * Invented data only.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { allowConsole } from '../../test-console';
import DocumentsSurface from './index';
import { engineBook, type EngineBook } from './page/draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
async function show(book: EngineBook, id: string) {
  allowConsole(/not wrapped in act/);
  render(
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
  await waitFor(() => expect(at('set:supplyDate')).not.toBeNull());
}
const at = (key: string) => document.querySelector<HTMLInputElement>(`[data-field="${key}"]`);
const field = async (key: string) => {
  await waitFor(() => expect(at(key)).not.toBeNull());
  return at(key) as HTMLInputElement;
};
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const issueButton = () => [...document.querySelectorAll<HTMLButtonElement>('.beleg-page button')].find((b) => b.textContent === 'Ausstellen') as HTMLButtonElement;
const typed = async (key: string, text: string) => {
  const el = await field(key);
  act(() => el.focus());
  fireEvent.change(el, { target: { value: text } });
  act(() => at(key)?.blur());
};
/** The answers that were held come back. */
const answer = async (book: EngineBook) => {
  await wait(20);
  while (book.held() > 0) {
    book.release();
    await wait(20);
  }
  await wait(60);
};

describe('J1: the last choice of a person counts, also while the one before is on its way', () => {
  it('MWST 2.6 % and back to 8.1 %', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const line = book.read(id).lines[0]?.id as string;
    await show(book, id);
    press('Position 1 öffnen');
    await waitFor(() => expect(screen.getByRole('radio', { name: '2.6 %' })).toBeTruthy());
    book.then('document_edit', 'hold');
    fireEvent.click(screen.getByRole('radio', { name: '2.6 %' }));
    await wait(20);
    fireEvent.click(screen.getByRole('radio', { name: '8.1 %' }));
    await answer(book);
    expect(book.read(id).lines.find((l) => l.id === line)?.taxCode).toBe('UST81');
  });

  it('a due date typed, then the terms of the company: the page shows the terms, and stores the date', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    await show(book, id);
    fireEvent.click(await field('set:dueDate:card'));
    book.then('document_edit', 'hold');
    await typed('set:dueDate', '01.02.2027');
    await wait(20);
    if (at('set:dueDate') === null) fireEvent.click(await field('set:dueDate:card'));
    fireEvent.click(document.querySelector('.beleg-due .beleg-o') as HTMLElement);
    await wait(5);
    expect(at('set:dueDate:card')?.textContent).not.toContain('01.02.2027');
    await answer(book);
    expect(book.read(id).document.dueDate ?? null).toBeNull();
  });

  it('answered before the second choice, it holds', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    await show(book, id);
    press('Position 1 öffnen');
    await waitFor(() => expect(screen.getByRole('radio', { name: '2.6 %' })).toBeTruthy());
    fireEvent.click(screen.getByRole('radio', { name: '2.6 %' }));
    await waitFor(() => expect(book.read(id).lines[0]?.taxCode).toBe('UST26'));
    await wait(40);
    fireEvent.click(screen.getByRole('radio', { name: '8.1 %' }));
    await waitFor(() => expect(book.read(id).lines[0]?.taxCode).toBe('UST81'));
  });
});

describe('J2: what was typed in the popup of Ausstellen', () => {
  it('an address typed for the customer before is stored, or the issue waits for it', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', { iban: 'CH9300762011623852957', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } });
    book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH', address: { street: 'Beispielgasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' } });
    const id = book.draft([montage]);
    await show(book, id);
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    fireEvent.click(issueButton());
    const street = `press:customerStreet:${book.contactId}`;
    await typed(street, 'Bahnhofstrasse');
    fireEvent.keyDown(document.querySelector('.beleg-issue') as HTMLElement, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('.beleg-issue')).toBeNull());
    fireEvent.click(await field('customer'));
    fireEvent.click(await screen.findByRole('option', { name: /Beispiel Gastro/ }));
    await waitFor(() => expect(book.read(id).document.contactId).not.toBe(book.contactId));
    await wait(80);
    // The list said «Wird beim Ausstellen gespeichert», and nothing did. It names the customer the address belongs to now,
    // and the issue waits for the person's word on it.
    press(/nicht gespeichert$/);
    expect(document.querySelector('.beleg-open')?.textContent).toContain('Gehört zu Muster AG, nicht zu diesem Beleg');
    press(/nicht gespeichert$/);
    fireEvent.click(issueButton());
    await wait(80);
    expect(document.querySelector('.beleg-issue')).toBeNull();
    expect(document.querySelector('.beleg-open')?.textContent).toContain('Bahnhofstrasse');
    expect(book.read(id).document.status).toBe('draft');
    press(/^Verwerfen/);
    fireEvent.click(issueButton());
    await waitFor(() => expect(document.querySelector('.beleg-issue')).not.toBeNull());
  });
});

describe('J3: the unit in the one line of the phone', () => {
  const phone = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: /max-width: 760px/.test(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  it('«30 m Spezialrohr»: the page reads metres, and the line has none', async () => {
    phone();
    const book = engineBook();
    book.item('Kupferrohr', 2730, { unit: 'm' });
    const id = book.draft([montage]);
    await show(book, id);
    const last = await field('last');
    act(() => last.focus());
    fireEvent.change(last, { target: { value: '30 m Spezialrohr' } });
    await waitFor(() => expect(document.querySelector('.beleg-read')?.textContent).toMatch(/30\s*m\s*Spezialrohr/));
    fireEvent.keyDown(last, { key: 'Enter' });
    await waitFor(() => expect(book.read(id).lines).toHaveLength(2));
    const line = book.read(id).lines[1];
    expect(line?.quantityMilli).toBe(30000);
    expect(`${line?.unitLabel ?? line?.unit ?? ''} ${line?.description ?? ''}`).toMatch(/\bm\b/);
  });
  it('«2 Std Kupferrohr»: the page reads hours, and bills metres', async () => {
    phone();
    const book = engineBook();
    book.item('Kupferrohr', 2730, { unit: 'm' });
    book.item('Montagestunde', 12500, { unit: 'hour' });
    const id = book.draft([montage]);
    await show(book, id);
    const last = await field('last');
    act(() => last.focus());
    fireEvent.change(last, { target: { value: '2 Std Kupferrohr' } });
    await waitFor(() => expect(document.querySelector('.beleg-read')?.textContent).toMatch(/2\s*Std\s*Kupferrohr/));
    fireEvent.keyDown(last, { key: 'Enter' });
    await wait(200);
    const line = book.read(id).lines[1];
    expect(line !== undefined && line.itemId !== null && line.quantityMilli === 2000 && (line.unit ?? 'm') === 'm').toBe(false);
  });
});

describe('J4: the cursor stays with what is being typed in the last line', () => {
  it('the line before is answered while the next one is typed', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    await show(book, id);
    const last = await field('last');
    act(() => last.focus());
    fireEvent.change(last, { target: { value: 'Regie' } });
    book.then('document_edit', 'hold');
    fireEvent.keyDown(last, { key: 'Tab' });
    await waitFor(() => expect(book.held()).toBe(1));
    expect(last.value).toBe('');
    // Tab goes to the quantity with the key now; who writes the next line first goes back to it, once.
    expect(document.activeElement).toBe(screen.getByLabelText('Menge, Position 2'));
    act(() => last.focus());
    fireEvent.change(last, { target: { value: 'Zwei' } });
    await answer(book);
    // Half a word is a line of its own by now, and the rest of it goes into the quantity of the line before.
    expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Regie']);
    expect(document.activeElement).toBe(at('last'));
  });
  it('the figures typed after an article do not become a line', async () => {
    const book = engineBook();
    book.item('Kupferrohr', 2730, { unit: 'm' });
    const id = book.draft([montage]);
    await show(book, id);
    const last = await field('last');
    act(() => last.focus());
    fireEvent.change(last, { target: { value: 'Kupfer' } });
    book.then('document_edit', 'hold');
    fireEvent.keyDown(last, { key: 'Enter' });
    await waitFor(() => expect(book.held()).toBe(1));
    fireEvent.change(last, { target: { value: '1' } });
    await answer(book);
    expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Kupferrohr']);
  });
});
