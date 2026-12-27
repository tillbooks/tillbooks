/**
 * Independent check of the invoice page (unit 1c, critic round 1, 22.12.2026), against the real engine. Every test says
 * what the page has to do; the ones named F1 to F8 failed then. Invented data only.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { DraftStore } from './page/draftStore';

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

describe('what stands in a field is what is stored and booked', () => {
  it('F1: a price the engine refused stays marked as not stored after the next act', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await retype('Preis, Position 1', '-50');
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    await userEvent.type(await last(), 'Anfahrt{Tab}');
    await waitFor(() => expect(book.read(id).lines).toHaveLength(2));
    await pause(200);
    const field = screen.getByLabelText('Preis, Position 1') as HTMLInputElement;
    expect(field.value === '100.00' || field.getAttribute('aria-invalid') === 'true').toBe(true);
  });

  it('F1: Ausstellen holds while a field shows a price the engine refused', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    const field = await retype('Preis, Position 1', '-50');
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    await issue().catch(() => undefined);
    await pause(300);
    expect([field.value, book.read(id).document.status]).toEqual(['-50', 'draft']);
  });

  it('F2: Ausstellen holds while a quantity was emptied and not stated again', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    const field = await retype('Menge, Position 1', '');
    await issue().catch(() => undefined);
    await pause(300);
    expect([field.value, book.read(id).document.status]).toEqual(['', 'draft']);
  });

  it('F3: closing the tab with words in the last line asks first', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt nach Bern');
    await pause(1000);
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented || book.read(id).lines.length === 2).toBe(true);
  });

  it('F3: leaving with the keyboard or the back button keeps the words in the last line', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const page = show(book, `/documents/${id}`);
    await userEvent.type(await last(), 'Anfahrt nach Bern');
    page.unmount();
    await pause(500);
    expect(book.read(id).lines.map((l) => l.description)).toEqual(['Montage', 'Anfahrt nach Bern']);
  });

  it('a field left by leaving the page is stored', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const page = show(book, `/documents/${id}`);
    const field = await screen.findByLabelText('Menge, Position 1');
    await userEvent.clear(field);
    await userEvent.type(field, '7');
    page.unmount();
    await pause(500);
    expect(line(book, id).quantityMilli).toBe(7000);
  });
});

describe('an old answer never replaces a newer one', () => {
  it('F5: a slow read that left before an edit does not bring the old amounts back', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const store = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
    await store.load();
    book.other(id, [{ op: 'set', fields: { notes: 'vom Agenten' } }]);
    book.then('get_document', 'hold');
    const slow = store.check();
    await Promise.resolve();
    await store.edit([{ op: 'line_set', lineId: line(book, id).id, fields: { unitPriceMinor: 99900 } }]);
    expect(store.get().view?.lines[0]?.unitPriceMinor).toBe(99900);
    book.release();
    await slow;
    expect(store.get().view?.lines[0]?.unitPriceMinor).toBe(99900);
  });

  it('F5: nor does it when nobody else wrote at all', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    const store = new DraftStore(new TillClient(book.transport), book.workspaceId, id);
    await store.load();
    book.then('get_document', 'hold');
    const slow = store.check();
    await Promise.resolve();
    await store.edit([{ op: 'line_add', line: { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' } }]);
    book.release();
    await slow;
    expect(store.get().view?.lines).toHaveLength(2);
  });
});

describe('issuing', () => {
  it('F4: a price typed while the popup is open, its call lost on the way, is not left behind', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    const go = within(popup).getByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect(go).toBeEnabled());
    const field = screen.getByLabelText('Preis, Position 1') as HTMLInputElement;
    book.then('document_edit', 'cut');
    await userEvent.clear(field);
    await userEvent.type(field, '500');
    await userEvent.click(go);
    await pause(1500);
    const now = book.read(id);
    expect([now.document.status, now.lines[0]?.unitPriceMinor]).not.toEqual(['issued', 10000]);
  });

  it('Enter twice issues once', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    const go = within(popup).getByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect(go).toBeEnabled());
    book.then('issue_invoice', 'hold');
    await userEvent.dblClick(go);
    await pause(100);
    expect(book.count('issue_invoice')).toBe(1);
    act(() => book.release());
    await waitFor(() => expect(book.read(id).document.status).toBe('issued'));
  });

  it('F6: no amount is booked that the page could not show, when the paper cannot be read', async () => {
    const book = engineBook();
    ready(book);
    const id = book.draft([montage]);
    book.then('document_sheet', 'cut', 'cut', 'cut', 'cut');
    show(book, `/documents/${id}`);
    await screen.findByLabelText('Preis, Position 1');
    await issue().catch(() => undefined);
    await pause(300);
    expect(book.read(id).document.status).toBe('draft');
  });
});

/** An invoice drawn from a confirmed order, by default over ten pieces; invented. */
function fromOrder(book: EngineBook, itemId = book.item('Mineral', 10000), quantityMilli = 10000, unitPriceMinor = 10000) {
  const order = book.must('sales_order_create', { contactId: book.contactId, lines: [{ itemId, description: 'Mineral', quantityMilli, unitPriceMinor, taxCode: 'UST81' }] }) as Row;
  const salesOrderId = (order.salesOrder as Row).id as string;
  book.must('sales_order_confirm', { salesOrderId });
  return book.must('sales_order_invoice', { salesOrderId }).invoiceId as string;
}

describe('what the engine warns of is seen', () => {
  it('a lowered quantity that opens the order again says so', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    const id = fromOrder(book);
    show(book, `/documents/${id}`);
    await retype('Menge, Position 1', '4');
    await waitFor(() => expect(line(book, id).quantityMilli).toBe(4000));
    await waitFor(() => expect(document.body.textContent).toMatch(/Auftrag.*(offen|frei)|offen.*Auftrag/i));
  });

  it('F8: a lowered quantity of a line billed in boxes says that the order is open again', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    book.must('settings_set', { key: 'items.units', value: 'on' });
    const itemId = book.item('Mineral', 100, { unit: 'piece' });
    book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
    const id = fromOrder(book, itemId, 24000, 100);
    book.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: line(book, id).id, fields: { unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1200 } }] });
    show(book, `/documents/${id}`);
    await retype('Menge, Position 1', '1');
    await waitFor(() => expect(line(book, id).quantityMilli).toBe(1000));
    await pause(300);
    expect(document.body.textContent).toMatch(/offen/i);
  });

  it('F7: a price that differs from the order can be explained and issued', async () => {
    const book = engineBook();
    ready(book);
    book.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
    const id = fromOrder(book);
    show(book, `/documents/${id}`);
    await screen.findByTestId('beleg-total');
    await retype('Preis, Position 1', '90');
    await waitFor(() => expect(line(book, id).unitPriceMinor).toBe(9000));
    await issue();
    const popup = await screen.findByRole('dialog', { name: /ausstellen/i });
    await waitFor(() => expect(popup.textContent).toContain('Gib einen Grund an'));
    expect(popup.querySelector('[data-field="press:reason"]')).toBeInTheDocument();
  });
});

describe('a change of the article lands on its own line', () => {
  it('taking it right after a line above was removed', async () => {
    const book = engineBook();
    book.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
    const a = book.item('Rohr', 1000);
    const b = book.item('Bogen', 2000);
    const id = book.draft([{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }, { itemId: a, fillFromItem: true, quantityMilli: 1000 }, { itemId: b, fillFromItem: true, quantityMilli: 1000 }]);
    book.must('update_item', { itemId: a, patch: { defaultUnitPriceMinor: 1100 } });
    book.must('update_item', { itemId: b, patch: { defaultUnitPriceMinor: 2200 } });
    show(book, `/documents/${id}`);
    const take = await waitFor(() => {
      const at = document.querySelector<HTMLElement>(`[data-field="line:${line(book, id, 1).id}:change"]`);
      if (at === null) throw new Error('no mark');
      return at;
    });
    book.then('document_edit', 'hold');
    fireEvent.click(screen.getByRole('button', { name: /Position 1 entfernen|entfernen, Position 1/ }));
    fireEvent.click(take);
    await pause(100);
    act(() => book.release());
    await pause(500);
    expect(book.read(id).lines.map((l) => [l.description, l.unitPriceMinor])).not.toContainEqual(['Bogen', 2200]);
  });
});

describe('rights', () => {
  it('a person without the right to issue cannot open the issue', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`, { ...ALLOW_ALL, can: () => false } as Capabilities);
    await screen.findByLabelText('Preis, Position 1');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    await pause(200);
    expect(screen.queryByRole('dialog', { name: /ausstellen/i })).toBeNull();
    expect(book.count('issue_invoice')).toBe(0);
  });
});

describe('the rest of the picked page', () => {
  it('an amount of eight digits stands whole in the head', async () => {
    const book = engineBook();
    const id = book.draft([{ ...montage, quantityMilli: 1000, unitPriceMinor: 1234567890 }]);
    show(book, `/documents/${id}`);
    await waitFor(() => expect(screen.getByTestId('beleg-total').textContent).toContain("13'345'678.89"), { timeout: 4000 });
  });

  it('Swiss notation: each of these is the price it says or is marked', async () => {
    const book = engineBook();
    const id = book.draft([montage]);
    show(book, `/documents/${id}`);
    for (const [typed, minor] of [["1'234.50", 123450], ['1234,5', 123450], ['1\u2019234.50', 123450], ['12.-', null], ['abc', null], ['1.234', null]] as const) {
      const before = line(book, id).unitPriceMinor;
      const field = await retype('Preis, Position 1', typed);
      await pause(150);
      if (minor === null) expect([typed, field.getAttribute('aria-invalid'), line(book, id).unitPriceMinor]).toEqual([typed, 'true', before]);
      else expect([typed, line(book, id).unitPriceMinor]).toEqual([typed, minor]);
    }
  });
});
