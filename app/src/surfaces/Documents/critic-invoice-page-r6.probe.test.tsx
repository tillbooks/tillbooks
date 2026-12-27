/**
 * Critic round 6, not the author's: the new control of the popup of Ausstellen, against the real engine. Invented data only.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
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
const EVERYTHING: Capabilities = { whoami: null, can: () => true, refresh: () => undefined };
function show(book: EngineBook, path: string, rights = EVERYTHING) {
  allowConsole(/not wrapped in act/);
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesContext.Provider value={rights}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/documents/${path}`]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
                  <Route path="/quotes/*" element={<QuotesSurface />} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesContext.Provider>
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

type Row = Record<string, unknown>;
const last = (book: EngineBook) => ({ issues: book.count('issue_invoice'), sends: book.count('send_invoice') });
const address = (book: EngineBook) => ((book.must('get_contact', { contactId: book.contactId }).contact as Row).address ?? {}) as Row;
const look = () => act(() => void window.dispatchEvent(new Event('focus')));
const escape = () => fireEvent.keyDown(document.body, { key: 'Escape' });
const page = () => document.body.textContent ?? '';
const ready = (book: EngineBook) => book.must('update_company_profile', { mwstNo: 'CHE-111.111.118 MWST' });
/** Everything there but the VAT number, typed; the first press is held while it is stored. */
const pressed = async (button = 'Ausstellen') => {
  const book = paid();
  book.must('update_contact', { contactId: book.contactId, patch: { email: 'rechnung@muster.example' } });
  const id = book.draft([montage]);
  show(book, id);
  await openPopup();
  await typed('press:vatNumber', 'CHE-123.456.788');
  book.then('update_company_profile', 'hold');
  fireEvent.click(inPopup(button));
  await waitFor(() => expect(book.held()).toBe(1));
  return { book, id };
};
/** Everything there but the address of the customer. */
const noAddress = () => {
  const book = engineBook();
  book.must('set_creditor_profile', OWN);
  ready(book);
  return book;
};

describe('held: a press and what happens beside it', () => {
  it('taken back and opened again, the button waits for the first press, then issues once', async () => {
    const { book, id } = await pressed();
    escape();
    await wait(10);
    fireEvent.click(main());
    await waitFor(() => expect(popup()).not.toBeNull());
    expect(inPopup('Ausstellen')).toBeDisabled();
    fireEvent.click(inPopup('Ausstellen'));
    await answer(book);
    await wait(150);
    expect(status(book, id)).toBe('draft');
    await waitFor(() => expect(inPopup('Ausstellen')).toBeEnabled());
    fireEvent.click(inPopup('Ausstellen'));
    await wait(200);
    expect(status(book, id)).toBe('issued');
    expect(last(book).issues).toBe(1);
  }, 30_000);
  it('Ausstellen in the head, pressed over it, takes it back too', async () => {
    const { book, id } = await pressed();
    fireEvent.click(main());
    await wait(10);
    expect(popup()).toBeNull();
    await answer(book);
    await wait(150);
    expect(status(book, id)).toBe('draft');
  }, 30_000);
  it('both buttons, again and again: one issue, one send', async () => {
    const { book, id } = await pressed('Ausstellen und senden');
    fireEvent.click(inPopup('Ausstellen'));
    fireEvent.click(inPopup('Ausstellen und senden'));
    await answer(book);
    await wait(200);
    expect(status(book, id)).not.toBe('draft');
    expect(last(book)).toEqual({ issues: 1, sends: 1 });
  }, 30_000);
  it('a price typed on the page meanwhile is stored, and the new total asks for another press', async () => {
    const { book, id } = await pressed();
    const line = book.read(id).lines[0]?.id as string;
    const el = await field(`line:${line}:price`);
    act(() => el.focus());
    fireEvent.change(el, { target: { value: '250' } });
    await answer(book);
    await wait(300);
    expect(status(book, id)).toBe('draft');
    expect(book.read(id).lines[0]?.unitPriceMinor).toBe(25000);
    expect(alerts()).toContain('eben geändert');
    expect(popup()?.textContent).toContain('810.75');
  }, 30_000);
  it('an agent gives the draft another customer while the address is stored: nothing is issued', async () => {
    const book = noAddress();
    const other = (book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH' }).contact as Row).id;
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await customerFields(book.contactId);
    book.then('update_contact', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    book.other(id, [{ op: 'set', fields: { contactId: other } }]);
    await answer(book);
    await wait(300);
    expect(status(book, id)).toBe('draft');
    expect(alerts()).toContain('eben geändert');
  }, 30_000);
  for (const type of ['quote', 'credit_note'] as const)
    it(`${type}: the answer lost, closed, opened, pressed again: issued once, under one key`, async () => {
      const book = paid();
      ready(book);
      let id = book.draft([montage], type === 'quote' ? { type } : {});
      if (type === 'credit_note') {
        book.must('issue_invoice', { invoiceId: id });
        const made = book.must('create_credit_note', { fromInvoiceId: id });
        id = ((made.document ?? made.creditNote) as Row).id as string;
      }
      show(book, id);
      const [verb, press, said] = type === 'credit_note' ? ['issue_credit_note', 'Ausstellen', 'ist ausgestellt.'] : ['quotes_send', 'Als versendet markieren', 'O-2026-0001'];
      await openPopup();
      book.then(verb, 'lose');
      fireEvent.click(inPopup(press));
      await wait(100);
      expect(alerts()).toContain('nicht ein zweites Mal');
      escape();
      fireEvent.click(main());
      await wait(80);
      if (popup() !== null) fireEvent.click(inPopup(press));
      await wait(300);
      expect(page()).toContain(said);
      expect(new Set(book.asked.filter((a) => a.verb === verb).map((a) => a.input.idempotencyKey)).size).toBe(1);
    }, 30_000);
  it('without the right to issue: the chip shows what is missing, no field, no way to issue', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, id, { whoami: null, can: (c) => !['issue', 'send', 'manage_settings'].includes(c), refresh: () => undefined });
    await waitFor(() => expect(document.querySelector('.beleg-lt.is-total')).not.toBeNull());
    fireEvent.click(await screen.findByText('kein Zahlteil'));
    await waitFor(() => expect(popup()).not.toBeNull());
    expect(popup()?.textContent).toContain('Dir fehlt das Recht zum Ausstellen');
    expect(popup()?.querySelectorAll('input').length).toBe(0);
    expect(inPopup('Ausstellen')).toBeDisabled();
    expect(status(book, id)).toBe('draft');
  }, 30_000);
});

describe('open, LOW', () => {
  it('L1 an address of the customer stored elsewhere meanwhile is not replaced without a word', async () => {
    const book = noAddress();
    book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Alte Strasse', houseNo: '1', zip: '', city: 'Bern', country: 'CH' } } });
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Neue Strasse', houseNo: '9', zip: '4000', city: 'Basel', country: 'CH' } } });
    await typed(`press:customerZip:${book.contactId}`, '3000');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(300);
    expect(address(book).street).toBe('Neue Strasse');
  }, 30_000);
  it('L1 the same for the account of the company', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', { creditorName: OWN.creditorName, address: OWN.address });
    book.must('update_contact', { contactId: book.contactId, patch: { address: FULL } });
    ready(book);
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:iban', 'CH9300762011623852957');
    book.must('set_creditor_profile', { iban: 'CH5604835012345678009' });
    fireEvent.click(inPopup('Ausstellen'));
    await wait(300);
    expect((book.must('get_company_profile').profile as Row).creditorIban).toBe('CH5604835012345678009');
  }, 30_000);
  it('L2 one part stored, the next refused: the cursor comes back to the button', async () => {
    const book = engineBook();
    book.must('set_creditor_profile', OWN);
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await typed('press:vatNumber', 'CHE-123.456.788');
    await customerFields(book.contactId, 'Schweiz');
    act(() => inPopup('Ausstellen').focus());
    book.then('document_sheet', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    // A browser takes the cursor off a button that is switched off; jsdom leaves it there.
    act(() => (document.activeElement as HTMLElement).blur());
    await waitFor(() => expect(alerts()).toContain('Ländercode'));
    await answer(book);
    await waitFor(() => expect(inPopup('Ausstellen')).toBeEnabled());
    await wait(50);
    expect(popup()?.contains(document.activeElement)).toBe(true);
  }, 30_000);
  it('L3 «Ausstellen und senden», its answer lost: the page says that nothing was sent', async () => {
    const book = paid();
    ready(book);
    book.must('update_contact', { contactId: book.contactId, patch: { email: 'rechnung@muster.example' } });
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    book.then('issue_invoice', 'lose');
    fireEvent.click(inPopup('Ausstellen und senden'));
    await wait(200);
    look();
    await wait(300);
    expect(popup()).toBeNull();
    expect(last(book).sends).toBe(0);
    expect(page()).toMatch(/noch nicht an .* versendet/);
  }, 30_000);
  it('L4 issued elsewhere, read here over a typed address: the popup does not speak of a changed draft', async () => {
    const book = noAddress();
    book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await customerFields(book.contactId);
    book.must('issue_invoice', { invoiceId: id });
    look();
    await wait(300);
    expect(popup()?.textContent ?? '').not.toContain('Entwurf wurde eben geändert');
  }, 30_000);
  it('L5 a reason typed, the answer lost: the next press goes on to the issued invoice', async () => {
    const book = paid();
    ready(book);
    book.must('settings_set', { key: 'documents.agreed_price_differs', value: 'reason' });
    const quoteId = (book.must('quotes_create', { contactId: book.contactId, lines: [montage] }).document as Row).id;
    book.must('quotes_send', { quoteId });
    book.must('quotes_accept', { quoteId });
    const id = (book.must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }).document as Row).id as string;
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: book.read(id).lines[0]!.id, fields: { unitPriceMinor: 9000 } }] });
    show(book, id);
    await openPopup();
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(at('press:reason')).not.toBeNull());
    await typed('press:reason', 'Mündlich vereinbart');
    book.then('issue_invoice', 'lose');
    fireEvent.click(inPopup('Ausstellen'));
    await wait(200);
    look();
    await wait(300);
    if (popup() !== null) fireEvent.click(inPopup('Ausstellen'));
    await wait(300);
    expect(status(book, id)).toBe('issued');
    expect(page()).not.toContain('1 nicht gespeichert');
  }, 30_000);
  it('L6 taken back while the first part is stored, the second is not stored any more', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, id);
    await openPopup();
    await ownFields();
    await customerFields(book.contactId);
    book.then('set_creditor_profile', 'hold');
    fireEvent.click(inPopup('Ausstellen'));
    await waitFor(() => expect(book.held()).toBe(1));
    escape();
    await answer(book);
    await wait(150);
    expect(status(book, id)).toBe('draft');
    expect(book.count('update_contact')).toBe(0);
  }, 30_000);
});
