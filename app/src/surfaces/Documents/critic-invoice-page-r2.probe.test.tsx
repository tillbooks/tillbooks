/**
 * Independent check of the invoice page (unit 1c, critic round 2, 23.12.2026), against the real engine. Every test says
 * what the page has to do; the ones named G1, L2 and L3 failed then (docs/critics/invoice-page-r2.md). Invented data only.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { ALLOW_ALL, CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import DocumentsSurface from './index';
import { engineBook, type EngineBook, type Row } from './page/draftHarness';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

function show(book: EngineBook, path: string, rights: Capabilities = ALLOW_ALL) {
  return render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <CapabilitiesContext.Provider value={rights}>
        <I18nProvider>
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
                  <Route path="*" element={<p>weg</p>} />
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
const montage = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' };
const line = (book: EngineBook, id: string, n = 0) => book.read(id).lines[n]!;
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
/** A book that can issue: published sample QR-IBAN, invented addresses. */
const ready = (book: EngineBook) => {
  book.must('set_creditor_profile', { iban: 'CH4431999123000889012', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } });
  book.must('update_contact', { contactId: book.contactId, patch: { address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' } } });
};
const retype = async (label: string, text: string) => {
  const field = (await screen.findByLabelText(label)) as HTMLInputElement;
  await userEvent.clear(field);
  if (text !== '') await userEvent.type(field, text);
  await userEvent.tab();
  return field;
};
/** Press Ausstellen in the head and in the popup, as far as the page lets one. */
const issue = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
  const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
  await waitFor(() => expect(within(popup).getByRole('button', { name: 'Ausstellen' })).toBeEnabled());
  await userEvent.click(within(popup).getByRole('button', { name: 'Ausstellen' }));
};


const day = (label: string) => screen.findByRole('textbox', { name: label }) as Promise<HTMLInputElement>;
const typeDay = async (label: string, text: string) => {
  const field = await day(label);
  await userEvent.clear(field);
  await userEvent.type(field, text);
  await userEvent.tab();
  return field;
};
const marked = (field: HTMLInputElement) => field.getAttribute('aria-invalid') === 'true';

describe('a date is an entry like every other', () => {
  it('G1: a day that is no date holds Ausstellen', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    const field = await typeDay('Datum', '31.02.2026');
    expect(marked(field)).toBe(true);
    await issue().catch(() => undefined);
    await pause(300);
    expect([field.value, book.read(id).document.status]).toEqual(['31.02.2026', 'draft']);
  });

  it('G1: a period end the engine refused stays marked after the next act', async () => {
    const book = engineBook();
    const id = book.draft([{ ...montage, supplyDate: '2026-12-01' }]);
    show(book, `/documents/${id}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Position 1 öffnen' }));
    const field = await typeDay('Position 1: Leistung bis', '15.11.2026');
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    await retype('Menge, Position 1', '4');
    await waitFor(() => expect(line(book, id).quantityMilli).toBe(4000));
    await pause(200);
    expect(field.value !== '15.11.2026' || marked(field)).toBe(true);
  });

  it('G1: Ausstellen holds while a refused period end stands in its field', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([{ ...montage, supplyDate: '2026-12-01' }]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(await screen.findByRole('button', { name: 'Position 1 öffnen' }));
    const field = await typeDay('Position 1: Leistung bis', '15.11.2026');
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    await issue().catch(() => undefined);
    await pause(300);
    expect([field.value, book.read(id).document.status]).toEqual(['15.11.2026', 'draft']);
  });

  it('G1: a day that was typed and not left is asked about before the window closes', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    const field = await day('Datum');
    await userEvent.clear(field);
    await userEvent.type(field, '01.12.2026');
    await pause(1000);
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented || book.read(id).document.supplyDate === '2026-12-01').toBe(true);
  });

  it('G1: a day that was typed is stored when the page is left with the back button', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const page = show(book, `/documents/${id}`);
    const field = await day('Datum');
    await userEvent.clear(field);
    await userEvent.type(field, '01.12.2026');
    page.unmount();
    await pause(500);
    expect(book.read(id).document.supplyDate).toBe('2026-12-01');
  });
});

/** An invoice drawn from a confirmed order, by default over ten pieces; invented. */
function fromOrder(book: EngineBook, itemId = book.item('Mineral', 10000), quantityMilli = 10000, unitPriceMinor = 10000) {
  const order = book.must('sales_order_create', { contactId: book.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli, unitPriceMinor, taxCode: 'UST81' }] }) as Row;
  const salesOrderId = (order.salesOrder as Row).id as string;
  book.must('sales_order_confirm', { salesOrderId });
  return book.must('sales_order_invoice', { salesOrderId }).invoiceId as string;
}


/** The engine refuses this verb from now on. */
const refuses = (book: EngineBook, verb: string, error: string) => ({ ...book, transport: (async (v: string, input: Row) => (v === verb ? { status: 422, body: { ok: false, error } } : book.transport(v, input))) as EngineBook['transport'] });

describe('refused every change', () => {
  it('L3: words in the last line stay in sight', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(refuses(book, 'document_edit', 'permission_denied'), `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt nach Bern{Tab}');
    await pause(400);
    const shown = [...document.querySelectorAll('textarea,input')].map((e) => (e as HTMLInputElement).value).join('|') + document.body.textContent;
    expect(shown).toContain('Anfahrt nach Bern');
  });
});

describe('over the order', () => {
  it('L2: the mark is there although the first reading of the order was lost', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    const id = fromOrder(book);
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: line(book, id).id, fields: { quantityMilli: 12000 } }] });
    book.then('sales_order_get', 'cut');
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await pause(7000);
    expect(document.body.textContent).toMatch(/über Auftrag/);
  }, 15000);
});

describe('the reason, its first answer lost', () => {
  it('is not asked for again and is booked once', async () => {
    const book = engineBook();
    ready(book);
    book.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    const id = fromOrder(book);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await retype('Preis, Position 1', '90');
    await issue();
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    await userEvent.type(await within(popup).findByLabelText('Grund'), 'Mündlich');
    book.then('issue_invoice', 'cut');
    const go = () => within(popup).getByRole('button', { name: 'Ausstellen' });
    await userEvent.click(go());
    await waitFor(() => expect(go()).toBeEnabled());
    await userEvent.click(go());
    await pause(500);
    if (book.read(id).document.status === 'draft') await userEvent.click(go());
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
  });
});
