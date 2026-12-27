/** The quantity of an order line: what is typed is sent, or the save is refused at the line. Invented data. */
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import SalesOrders, { orderQuantityMilli } from './SalesOrders';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const WORDS = 'Gib eine Menge über 0 ein, zum Beispiel 2.5.';
const LINES: Row[] = [
  { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81' },
  { description: 'Beratung', quantityMilli: 2500, unitPriceMinor: 2000, taxCode: 'UST81' },
];
const overWire = (book: EngineBook): Transport => (verb, input) => book.transport(verb, JSON.parse(JSON.stringify(input)) as Row);
const quantities = (book: EngineBook, id: string) => (book.must('sales_order_get', { salesOrderId: id }).lines as Row[]).map((l) => l.qty);
async function openOrder(): Promise<{ book: EngineBook; id: string }> {
  const book = engineBook();
  const made = book.must('sales_order_create', { contactId: book.contactId, lines: LINES });
  const id = ((made.order ?? made.salesOrder) as Row).id as string;
  render(
    <TillClientProvider client={new TillClient(overWire(book))}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/sales-orders/${id}`]}><SalesOrders /></MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await userEvent.click(await screen.findByText('Muster AG'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  return { book, id };
}
const save = async () => {
  await userEvent.click(screen.getByRole('button', { name: /^(Speichern|Sichern|Auftrag speichern)/ }));
  await act(async () => {
    await new Promise((go) => setTimeout(go, 150));
  });
};

it.each<[string, number | null]>([['3', 3000], [' 3 ', 3000], ['2.5', 2500], ['0.001', 1], ['', null], ['0', null], ['-2', null], ['1.2345', null], ['1e3', null], ['x', null], ['99999999999999999999', null]])('«%s» reads as %s thousandths', (raw, milli) =>
  expect(orderQuantityMilli(raw)).toBe(milli));

it('an emptied quantity is refused at its line, nothing is sent, and the corrected one is stored', async () => {
  const { book, id } = await openOrder();
  await userEvent.clear(screen.getByDisplayValue('2.5'));
  await save();
  expect(book.count('sales_order_update')).toBe(0);
  const fields = screen.getAllByRole('spinbutton', { name: 'Menge' });
  expect(fields.map((f) => f.getAttribute('aria-invalid'))).toEqual([null, 'true']);
  expect(fields[1]).toHaveAccessibleDescription(WORDS);
  await userEvent.type(fields[1] as HTMLElement, '4');
  expect(screen.queryByText(WORDS)).toBeNull();
  await save();
  expect(quantities(book, id)).toEqual([3000, 4000]);
});

it('a stored part of a unit goes back as it is, not cut to a whole one', async () => {
  const { book, id } = await openOrder();
  await save();
  expect(book.count('sales_order_update')).toBe(1);
  expect(quantities(book, id)).toEqual([3000, 2500]);
});
