/** What a save of the Serie form and of the order form does to the discount of a line, against the real engine. Invented data. */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import SalesOrders from '../SalesOrders';
import Recurring from './index';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const show = (book: EngineBook, at: string, page: ReactNode) =>
  render(
    <TillClientProvider client={new TillClient(book.transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[at]}>{page}</MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
const LINE: Row = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { percentBp: 1000 } };
const serie = (book: EngineBook) => book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [LINE] }).schedule as Row;
const stored = (book: EngineBook) => (book.must('list_recurring_schedules').schedules as Row[])[0] as Row & { lines: Row[]; nextOnly?: Row[] };
const openForm = async (book: EngineBook) => {
  show(book, '/recurring', <Recurring />);
  await userEvent.click(await screen.findByText('Wartung'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
};
const save = async () => userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Serie speichern|Sichern)/ }));
const updates = (book: EngineBook) => book.asked.filter((a) => a.verb === 'update_recurring_schedule').map((a) => a.input);

it('the answer is lost and the person saves again: one key, one change, and the discount stands', async () => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  book.then('update_recurring_schedule', 'lose');
  await save();
  await waitFor(() => expect(updates(book)).toHaveLength(1));
  await save();
  await waitFor(() => expect(updates(book)).toHaveLength(2));
  const [a, b] = updates(book);
  expect(b).toEqual(a);
  expect(typeof a?.idempotencyKey).toBe('string');
  expect(stored(book).lines[0]?.discount).toEqual({ percentBp: 1000 });
  // The next change is another one, also when it says the same.
  await waitFor(() => expect(screen.queryByRole('button', { name: /^(Speichern|Serie speichern|Sichern)/ })).toBeNull());
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  await save();
  await waitFor(() => expect(updates(book)).toHaveLength(3));
  expect(updates(book)[2]?.idempotencyKey).not.toBe(a?.idempotencyKey);
});

it('somebody else took the line out: the form says so in words, and nothing is saved', async () => {
  const book = engineBook();
  const s = serie(book);
  await openForm(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: { lines: [{ ...LINE, description: 'Reinigung' }] } });
  await save();
  expect(await screen.findByText(/Eine Position dieser Serie wurde inzwischen entfernt/)).toBeInTheDocument();
  expect(stored(book).lines.map((l) => l.description)).toEqual(['Reinigung']);
});

it('a one-off line keeps its discount and its article when its text is changed', async () => {
  const book = engineBook();
  const s = serie(book);
  const itemId = book.item('Einrichtung', 5000);
  book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ itemId, description: 'Einrichtung', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81', discount: { amountMinor: 500, grows: false } }] });
  await openForm(book);
  const group = await screen.findByRole('group', { name: 'Änderung' });
  await userEvent.type(within(group).getByRole('textbox', { name: 'Nur nächste Rechnung 1' }), ' vor Ort');
  await save();
  await waitFor(() => expect(updates(book)).toHaveLength(1));
  await waitFor(() => expect(stored(book).nextOnly?.[0]?.description).toBe('Einrichtung vor Ort'));
  expect(stored(book).nextOnly?.[0]).toMatchObject({ itemId, discount: { amountMinor: 500, grows: false } });
});

/** A form opened while the one-off line «Einsatz» was free, on a Serie that is due today. */
const oneOffForm = async (book: EngineBook) => {
  book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  const s = book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: new Date().toISOString().slice(0, 10), contactId: book.contactId, name: 'Wartung', lines: [LINE] }).schedule as Row;
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ description: 'Einsatz', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  await openForm(book);
  return { s, group: await screen.findByRole('group', { name: 'Änderung' }) };
};

it('a one-off line is taken off in a form while a run puts it on a draft: the form says so in words, and nothing is saved', async () => {
  const book = engineBook();
  const { group } = await oneOffForm(book);
  book.must('run_due_recurring');
  await userEvent.click(within(group).getByRole('button', { name: 'Entfernen' }));
  await save();
  expect(await screen.findByText(/ging inzwischen mit einem Entwurf/)).toBeInTheDocument();
  expect(stored(book).nextOnlyInDraft).toHaveLength(1);
});

it('a one-off line somebody else entered while the form was open stays', async () => {
  const book = engineBook();
  const { s, group } = await oneOffForm(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [...(stored(book).nextOnly as Row[]), { description: 'Anfahrt', unitPriceMinor: 3000, taxCode: 'UST81' }] });
  await userEvent.type(within(group).getByRole('textbox', { name: 'Nur nächste Rechnung 1' }), ' vor Ort');
  await save();
  await waitFor(() => expect(stored(book).nextOnly?.map((l) => l.description)).toEqual(['Anfahrt', 'Einsatz vor Ort']));
});

it('a draft order saved from its editor keeps the discount of a free line', async () => {
  const book = engineBook();
  const made = book.must('sales_order_create', { contactId: book.contactId, lines: [LINE] });
  const id = ((made.order ?? made.salesOrder) as Row).id as string;
  show(book, `/sales-orders/${id}`, <SalesOrders />);
  const lines = () => book.must('sales_order_get', { salesOrderId: id }).lines as Row[];
  await userEvent.click(await screen.findByText('Muster AG'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  await userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Sichern|Auftrag speichern)/ }));
  await waitFor(() => expect(book.count('sales_order_update')).toBe(1));
  await waitFor(() => expect(lines()[0]?.discountMinor).toBe(300));
});
