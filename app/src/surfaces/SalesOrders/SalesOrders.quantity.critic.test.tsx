/**
 * The independent critic's probes on the quantity of an order line (judged at bd56d4bf0). Findings:
 * `docs/planning/lane-rulings/form-numbers-critic.md`. Invented data.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
import SalesOrders from './SalesOrders';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const WORDS = 'Gib eine Menge über 0 ein, zum Beispiel 2.5.';
const WHOLE = 'Gib eine ganze, positive Menge ein.';
const LINES: Row[] = [
  { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81' },
  { description: 'Beratung', quantityMilli: 2500, unitPriceMinor: 2000, taxCode: 'UST81' },
];
const overWire = (book: EngineBook): Transport => (verb, input) => book.transport(verb, JSON.parse(JSON.stringify(input)) as Row);
const quantities = (book: EngineBook, id: string) => (book.must('sales_order_get', { salesOrderId: id }).lines as Row[]).map((l) => l.qty);
async function openOrder(lines: (book: EngineBook) => Row[] = () => LINES, before: (book: EngineBook, id: string) => void = () => {}): Promise<{ book: EngineBook; id: string }> {
  const book = engineBook();
  const made = book.must('sales_order_create', { contactId: book.contactId, lines: lines(book) });
  const id = ((made.order ?? made.salesOrder) as Row).id as string;
  before(book, id);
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
/** The form is submitted as such: the number field's own check of whole steps is the browser's, not this test's. */
const save = async () => {
  await act(async () => {
    fireEvent.submit(document.getElementById('so-create-form') as HTMLElement);
    await new Promise((go) => setTimeout(go, 150));
  });
};

/** As the person does it: the button, with the browser's own check of the number field in front. */
const press = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
  await new Promise((go) => setTimeout(go, 150));
};
const fields = () => screen.getAllByLabelText('Menge', { selector: 'input' }) as HTMLInputElement[];
const marks = () => fields().map((f) => f.getAttribute('aria-invalid'));

it('by the button: an emptied quantity is refused at its line', async () => {
  const { book } = await openOrder(() => [LINES[0] as Row]);
  await userEvent.clear(fields()[0] as HTMLElement);
  await press();
  expect(book.count('sales_order_update')).toBe(0);
  expect(marks()).toEqual(['true']);
});

it('F-1: by the button: an order with a stored 2.5 is saved with 2.5', async () => {
  const { book, id } = await openOrder();
  await press();
  expect(book.count('sales_order_update')).toBe(1);
  expect(quantities(book, id)).toEqual([3000, 2500]);
});

it('a confirmed order: an emptied quantity is refused, a changed one is sent alone', async () => {
  const { book, id } = await openOrder(() => LINES, (b, o) => {
    b.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder' });
    b.must('sales_order_confirm', { salesOrderId: o });
  });
  await userEvent.clear(fields()[0] as HTMLElement);
  await save();
  expect(book.count('sales_order_update')).toBe(0);
  expect(marks()).toEqual(['true', null]);
  await userEvent.type(fields()[0] as HTMLElement, '4');
  await save();
  expect(quantities(book, id)).toEqual([4000, 2500]);
  expect(Object.keys(((book.asked.filter((a) => a.verb === 'sales_order_update')[0] as { input: Row }).input.lines as Row[])[0] as Row).sort()).toEqual(['quantityMilli', 'soLineId']);
});

it('an empty line above does not move the mark, and removing the marked line takes the sentence away', async () => {
  const { book } = await openOrder();
  const add = () => userEvent.click(screen.getByRole('button', { name: 'Position hinzufügen' }));
  await add();
  await userEvent.clear(fields()[2] as HTMLElement);
  await add();
  await userEvent.type(screen.getAllByLabelText('Beschreibung')[3] as HTMLElement, 'Fahrt');
  await userEvent.clear(fields()[3] as HTMLElement);
  await save();
  expect(book.count('sales_order_update')).toBe(0);
  expect(marks()).toEqual([null, null, null, 'true']);
  const remove = screen.getAllByRole('button', { name: /Position entfernen/ });
  await userEvent.click(remove[remove.length - 1] as HTMLElement);
  expect(marks()).toEqual([null, null, null]);
  expect(screen.queryByText(WORDS)).toBeNull();
});

it('a part of a stock-tracked article is refused by the engine and said in the form, never cut', async () => {
  const { book, id } = await openOrder((b) => [{ itemId: b.item('Schraube', 500, { trackStock: true, itemType: 'product' }), quantityMilli: 2000 }]);
  fireEvent.change(fields()[0] as HTMLElement, { target: { value: '2.5' } });
  await save();
  expect(quantities(book, id)).toEqual([2000]);
  expect(screen.getAllByRole('alert').map((a) => a.textContent).join(' ')).toContain(WHOLE);
});

it('a part of a service and of a charge line is stored as typed', async () => {
  const { book, id } = await openOrder((b) => [{ itemId: b.item('Beratung', 15000), quantityMilli: 1000 }, { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 900, ancillary: true }]);
  for (const f of fields()) fireEvent.change(f, { target: { value: '1.25' } });
  await save();
  expect(quantities(book, id)).toEqual([1250, 1250]);
});

it.each([['the button', () => userEvent.click(screen.getByRole('button', { name: 'Verwerfen' }))], ['Escape', () => userEvent.keyboard('{Escape}')]])(
  'F-5: a form left with %s after a refusal leaves no sentence behind on the order',
  async (_how, leave) => {
    await openOrder();
    await userEvent.clear(fields()[0] as HTMLElement);
    await save();
    // R-2: the sentence stands at the line alone, not in other words on the order behind the form.
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual([WORDS]);
    await leave();
    expect(document.getElementById('so-create-form')).toBeNull();
    expect(screen.queryAllByRole('alert')).toEqual([]);
  },
);

it('R-1: the arrow keys count whole units, and a part of one can still be typed', async () => {
  await openOrder();
  expect(fields()[0]).toHaveAttribute('step', 'any');
  expect(fields()[0]).toHaveAttribute('min', '0');
});
