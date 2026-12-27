/**
 * Non-author critic, round 5 of the invoice page (docs/critics/invoice-page-r5.md). An open finding is `it.fails` with its
 * number. Against the real engine. Invented data only.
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
import { QuotesSurface } from '../Quotes';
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
                <Route path="/quotes/*" element={<QuotesSurface />} />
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
const main = () => [...document.querySelectorAll<HTMLButtonElement>('.beleg-page button')].find((b) => /^(Ausstellen|Senden)$/.test(b.textContent ?? '')) as HTMLButtonElement;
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
const ownFields = async () => {
  for (const [k, v] of [['creditorName', 'Muster Haustechnik GmbH'], ['creditorStreet', 'Musterweg'], ['creditorBuildingNo', '1'], ['creditorZip', '8000'], ['creditorTown', 'Zürich'], ['iban', 'CH9300762011623852957']] as const) await typed(`press:${k}`, v);
};
const customerFields = async (of: string, country = 'CH') => {
  for (const [k, v] of [['customerStreet', 'Beispielgasse'], ['customerZip', '3000'], ['customerCity', 'Bern'], ['customerCountry', country]] as const) await typed(`press:${k}:${of}`, v);
};

describe('K1 HIGH: a press that was taken back issues when the popup is opened again', () => {
  const takenBack = async (again: boolean) => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-123.456.788');
    book.then('update_company_profile', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(popup()).toBeNull());
    if (again) {
      fireEvent.click(main());
      await waitFor(() => expect(popup()).not.toBeNull());
    }
    await answer(book);
    await wait(200);
    return status(book, id);
  };
  it('Escape alone takes the press back', async () => {
    expect(await takenBack(false)).toBe('draft');
  });
  it('Escape, then the popup opened again and nothing pressed in it: still a draft', async () => {
    expect(await takenBack(true)).toBe('draft');
  });
  it('the same over the address of the customer', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await customerFields(book.contactId);
    book.then('update_contact', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(popup()).toBeNull());
    fireEvent.click(main());
    await waitFor(() => expect(popup()).not.toBeNull());
    await answer(book);
    await wait(200);
    expect(status(book, id)).toBe('draft');
  });
});

describe('K2 MEDIUM: the first invoice of a company, both addresses asked for', () => {
  it('own address, account and the address of the customer typed, one press: it is issued', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await ownFields();
    await customerFields(book.contactId);
    // The second of the two calls takes as long as any call over a network.
    book.then('update_contact', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    await wait(30);
    await answer(book);
    await wait(200);
    expect(status(book, id)).toBe('issued');
  });
  it('the address of the customer is refused after the own one was stored: the page says so', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await ownFields();
    await customerFields(book.contactId, 'Schweiz');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(500);
    expect(status(book, id)).toBe('draft');
    expect(alerts()).not.toBe('');
  });
});

describe('K3 MEDIUM: «kein Zahlteil» does nothing while something else is missing', () => {
  it('before the first line it leads somewhere', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    const id = book.draft([]);
    show(book, id);
    await field('set:supplyDate');
    fireEvent.click(await screen.findByRole('button', { name: /kein Zahlteil/ }));
    await wait(100);
    expect(popup()).not.toBeNull();
  });
  it('EUR without a rate', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    const id = book.draft([montage], { currency: 'EUR' });
    show(book, id);
    await field('set:supplyDate');
    await wait(100);
    fireEvent.click(await screen.findByRole('button', { name: /kein Zahlteil/ }));
    await wait(100);
    expect(popup()).not.toBeNull();
  });
});

describe('the lesser ones', () => {
  it('L1 the sheet beside the page is read again once the own number is stored', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-123.456.788');
    book.then('issue_invoice', 'cut');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(300);
    expect(vat(book)).toBe('CHE-123.456.788 MWST');
    expect(status(book, id)).toBe('draft');
    expect(popup()?.textContent).not.toContain('fehlt deine MWST-Nummer');
  });
  it('L2 a number stored elsewhere meanwhile is not replaced without a word', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
    act(() => void window.dispatchEvent(new Event('focus')));
    await wait(100);
    await typed('press:vatNumber', 'CHE-222.222.225');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(300);
    expect(vat(book)).toBe('CHE-111.111.118 MWST');
  });
  it('L3 a popup that closes under the fingers does not put the cursor on Ausstellen', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    const street = await field(`press:customerStreet:${book.contactId}`);
    act(() => street.focus());
    fireEvent.change(street, { target: { value: 'Obere' } });
    book.other(id, [{ op: 'line_add', ref: 'x', line: { description: 'Agent', taxCode: 'UST81' } }]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await wait(200);
    expect(document.activeElement).not.toBe(main());
  });
});

describe('what holds: the VAT number', () => {
  it('typed and closed over, then nothing carries VAT any more: it is in the list, and dropping it frees the issue', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-123.456.788');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await wait(30);
    book.other(id, [{ op: 'line_set', lineId: book.read(id).lines[0]?.id, fields: { taxCode: 'EXPORT0' } }]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await wait(200);
    fireEvent.click(main());
    await wait(200);
    expect(document.querySelector('.beleg-open')?.textContent).toContain('CHE-123.456.788');
    fireEvent.click(document.querySelector('.beleg-open button[aria-label^="Verwerfen"]') as HTMLElement);
    await wait(60);
    fireEvent.click(main());
    await waitFor(() => expect(popup()).not.toBeNull());
  });
  for (const wrong of ['123', 'CHE-123.456', 'CHE-123.456.7890', 'DE123456789', 'abc'])
    it(`«${wrong}» holds the press and stores nothing`, async () => {
      const book = paid();
      const id = book.draft([montage]);
      show(book, id);
      await openPopup();
      await typed('press:vatNumber', wrong);
      fireEvent.click(inPopup('Ausstellen'));
      await wait(200);
      expect(status(book, id)).toBe('draft');
      expect(vat(book)).toBeNull();
      expect(at('press:vatNumber')?.value).toBe(wrong);
      expect(at('press:vatNumber')?.getAttribute('aria-invalid')).toBe('true');
    });
  it('a quote goes out with it, also under refuse without it', async () => {
    const book = paid();
    book.must('settings_set', { key: 'invoices.issue_without_vat_number', value: 'refuse' });
    const id = book.draft([montage], { type: 'quote' });
    show(book, id);
    await openPopup();
    fireEvent.click(inPopup('Als versendet markieren'));
    await wait(300);
    expect(status(book, id)).toBe('sent');
  });
  it('two presses over a slow line issue once', async () => {
    const book = paid();
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    book.then('issue_invoice', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(30);
    const again = inPopup('Ausstellen');
    if (again !== undefined) fireEvent.click(again);
    fireEvent.click(main());
    await answer(book);
    expect(book.asked.filter((a) => a.verb === 'issue_invoice')).toHaveLength(1);
    expect(status(book, id)).toBe('issued');
  });
  it('the currency is refused with a way out, and the way out works', async () => {
    const book = paid();
    const pipe = book.item('Rohr', 2730, { unit: 'm' });
    const id = book.draft([montage, { itemId: pipe, fillFromItem: true }]);
    const edit = (ops: Record<string, unknown>[]) => book.other(id, ops);
    expect(() => edit([{ op: 'set', fields: { currency: 'EUR' } }])).toThrow();
    edit([{ op: 'line_remove', lineId: book.read(id).lines[1]?.id }]);
    edit([{ op: 'set', fields: { currency: 'EUR' } }]);
    expect((book.read(id).document as unknown as { currency: string }).currency).toBe('EUR');
  });
});
