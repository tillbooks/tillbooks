/**
 * The independent critic's probes on the Serie form (judged at 12b54429f1), against the real engine. F1 to F5 are the
 * findings of `docs/planning/lane-rulings/serie-discount-kept-critic.md`, repaired since. Invented data.
 */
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
import { Quotes } from '../Quotes';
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
const serieOf = (book: EngineBook, line: Row, more: Row = {}) => book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [line], ...more });
const stored = (book: EngineBook) => (book.must('list_recurring_schedules').schedules as Row[])[0] as Row & { lines: Row[]; nextOnly?: Row[] };
const openForm = async (book: EngineBook) => {
  show(book, '/recurring', <Recurring />);
  await userEvent.click(await screen.findByText('Wartung'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
};
const save = async () => userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Serie speichern|Sichern)/ }));
const updates = (book: EngineBook) => book.asked.filter((a) => a.verb === 'update_recurring_schedule').map((a) => a.input);

const cancel = async () => userEvent.click((await screen.findAllByRole('button', { name: /^Abbrechen/ }))[0] as HTMLElement);
const saves = async (book: EngineBook, count: number) => {
  await save();
  await waitFor(() => expect(updates(book)).toHaveLength(count));
};

it('the answer is lost and the person changes one more thing before saving again: that is another change, with its own key, and it is stored', async () => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  book.then('update_recurring_schedule', 'lose');
  await saves(book, 1);
  await userEvent.type(screen.getByDisplayValue('Montage'), ' vor Ort');
  await saves(book, 2);
  await waitFor(() => expect(stored(book).lines[0]?.description).toBe('Montage vor Ort'));
  expect(stored(book).lines[0]?.discount).toEqual({ percentBp: 1000 });
  expect(updates(book)[1]?.idempotencyKey).not.toBe(updates(book)[0]?.idempotencyKey);
});

it('F1: the form was read before the Serie had a discount, and somebody gave one since: saving the form does not take it away unseen', async () => {
  const book = engineBook();
  const { discount: _none, ...plain } = LINE;
  const s = book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [plain] }).schedule as Row;
  await openForm(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: { lines: [LINE] } });
  await saves(book, 1);
  expect(stored(book).lines[0]?.discount).toEqual({ percentBp: 1000 });
});

it('F2: the answer was lost, the form closed, the price changed by somebody else: the form opened again and saved says «saved» only when it is', async () => {
  const book = engineBook();
  const s = serie(book);
  await openForm(book);
  book.then('update_recurring_schedule', 'lose');
  await saves(book, 1);
  await cancel();
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: { lines: [{ ...(s.lines as Row[])[0], unitPriceMinor: 2000 }] } });
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  expect(screen.getByDisplayValue('10.00')).toBeInTheDocument();
  await saves(book, 2);
  expect(await screen.findByText('Die Serie ist gespeichert.')).toBeInTheDocument();
  expect(stored(book).lines[0]?.unitPriceMinor).toBe(1000);
});

it('F2: a one-off line whose answer was lost and which is billed since: the same one typed into a new form for the next invoice is stored', async () => {
  const book = engineBook();
  // Not registered for VAT, so the one-off line needs no code.
  book.must('vat_configure', { method: 'none', timing: 'soll', registered: false });
  book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: new Date().toISOString().slice(0, 10), contactId: book.contactId, name: 'Wartung', lines: [{ ...LINE, taxCode: undefined }] });
  const oneOff = async () => {
    const group = await screen.findByRole('group', { name: 'Änderung' });
    await userEvent.click(within(group).getByRole('button', { name: /Position|hinzufügen/ }));
    await userEvent.type(within(group).getByRole('textbox', { name: 'Nur nächste Rechnung 1' }), 'Einsatz');
    await userEvent.type(within(group).getAllByRole('textbox')[2] as HTMLElement, '50');
  };
  await openForm(book);
  await oneOff();
  book.then('update_recurring_schedule', 'lose');
  await saves(book, 1);
  await cancel();
  expect(stored(book).nextOnly).toHaveLength(1);
  book.must('run_due_recurring');
  expect(stored(book).nextOnly ?? []).toHaveLength(0);
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  await oneOff();
  await saves(book, 2);
  expect(await screen.findByText('Die Serie ist gespeichert.')).toBeInTheDocument();
  expect(stored(book).nextOnly).toHaveLength(1);
});

it('F5: the same article picked again on a stored line keeps its discount, as on an invoice', async () => {
  const book = engineBook();
  const itemId = book.item('Montage', 1000);
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [{ ...LINE, itemId }] });
  await openForm(book);
  const field = await screen.findByRole('combobox', { name: 'Beschreibung 1' });
  await userEvent.clear(field);
  await userEvent.type(field, 'Mont');
  await userEvent.click(await screen.findByRole('option', { name: /Montage/ }));
  await saves(book, 1);
  expect(stored(book).lines[0]?.itemId).toBe(itemId);
  expect(stored(book).lines[0]?.discount).toEqual({ percentBp: 1000 });
});

it('F4: the answer to a draft order is lost and the person saves again: the engine answers what it did, the form closes', async () => {
  const book = engineBook();
  const made = book.must('sales_order_create', { contactId: book.contactId, lines: [LINE] });
  show(book, `/sales-orders/${((made.order ?? made.salesOrder) as Row).id as string}`, <SalesOrders />);
  const press = async (count: number) => {
    await userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Sichern|Auftrag speichern)/ }));
    await waitFor(() => expect(book.count('sales_order_update')).toBe(count));
  };
  await userEvent.click(await screen.findByText('Muster AG'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  book.then('sales_order_update', 'lose');
  await press(1);
  await press(2);
  await waitFor(() => expect(screen.queryByRole('button', { name: /^(Speichern|Sichern|Auftrag speichern)/ })).toBeNull());
});

// Round 2, judged at eaad1cd99b.

const boxed = (book: EngineBook): string => {
  const itemId = book.item('Sirup', 1000, { unit: 'piece' });
  book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
  return itemId;
};
const units = (book: EngineBook, value: 'on' | 'off') => book.must('settings_set', { key: 'items.units', value });
const pickAgain = async (name: string) => {
  const field = await screen.findByRole('combobox', { name });
  await userEvent.clear(field);
  await userEvent.type(field, 'Sir');
  await userEvent.click(await screen.findByRole('option', { name: /Sirup/ }));
};
const settled = () => new Promise((go) => setTimeout(go, 150));
const IN_BOXES: Row = { description: 'Sirup', quantityMilli: 3000, unitPriceMinor: 12000, taxCode: 'UST81', unit: 'box', unitNum: 12, unitDen: 1 };
const offer = async (line: Row, book: EngineBook) => {
  const id = (book.must('quotes_create', { contactId: book.contactId, validUntil: '2099-01-31', lines: [line] }).document as Row).id as string;
  return { id, open: async () => {
    // These drive the form; the page every offer opens on by default has tests of its own.
    book.must('settings_set', { key: 'documents.editor_layout_default', value: 'classic' });
    show(book, '/quotes', <Quotes />);
    await userEvent.click(await screen.findByText('Muster AG'));
    await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
    await screen.findByDisplayValue('3');
  } };
};
const saveOffer = async (book: EngineBook) => {
  await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => expect(book.count('quotes_update')).toBe(1));
  await settled();
};

it('R2-1: units on, the same article picked again on an offer line and the quantity set to 1: 1 is stored, not the 3 of before', async () => {
  const book = engineBook();
  units(book, 'on');
  const { id, open } = await offer({ itemId: book.item('Sirup', 1000, { unit: 'piece' }), description: 'Sirup', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81' }, book);
  await open();
  await pickAgain('Bezeichnung');
  await userEvent.clear(screen.getByDisplayValue('3'));
  await userEvent.type(screen.getByRole('textbox', { name: 'Menge' }), '1');
  await saveOffer(book);
  expect(book.read(id).lines[0]?.quantityMilli).toBe(1000);
});

it('an offer line keeps its discount when its article is picked again, units off, and the quantity 1 is stored', async () => {
  const book = engineBook();
  const { id, open } = await offer({ itemId: book.item('Sirup', 1000, { unit: 'piece' }), description: 'Sirup', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { percentBp: 1000 }, optional: true }, book);
  await open();
  await pickAgain('Bezeichnung');
  await userEvent.clear(screen.getByDisplayValue('3'));
  await userEvent.type(screen.getByRole('textbox', { name: 'Menge' }), '1');
  await userEvent.click(screen.getByRole('checkbox'));
  await saveOffer(book);
  expect(book.read(id).lines[0]).toMatchObject({ quantityMilli: 1000, lineTotalMinor: 900, optional: false });
});

it('R2-2: the form says «Öffne die Serie neu»: opened again, it can be saved', async () => {
  const book = engineBook();
  const { discount: _none, ...plain } = LINE;
  const s = book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [plain] }).schedule as Row;
  await openForm(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: { lines: [LINE] } });
  await userEvent.type(screen.getByDisplayValue('Montage'), ' neu');
  await saves(book, 1);
  await screen.findByText(/Öffne die Serie neu/);
  await cancel();
  await userEvent.click(screen.getAllByText('Wartung')[0] as HTMLElement); // the Serie closes
  await waitFor(() => expect(screen.queryByRole('button', { name: /Bearbeiten/ })).toBeNull());
  await userEvent.click(screen.getAllByText('Wartung')[0] as HTMLElement);
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  await userEvent.type(screen.getByDisplayValue('Montage'), ' neu');
  await saves(book, 2);
  await settled();
  expect(stored(book).lines[0]?.description).toBe('Montage neu');
});

it('R2-3: units off since, the article of a line in boxes picked again: the form says why in words', async () => {
  const book = engineBook();
  units(book, 'on');
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [{ ...IN_BOXES, itemId: boxed(book) }] });
  units(book, 'off');
  await openForm(book);
  await pickAgain('Beschreibung 1');
  await saves(book, 1);
  await settled();
  expect(screen.queryAllByText('setting_off')).toHaveLength(0);
  expect(screen.getByText(/Einheiten sind ausgeschaltet/)).toBeInTheDocument();
  expect(stored(book).lines[0]?.unitPriceMinor).toBe(12000);
});

it('R2-3: the same on an offer: the form says why in words, and nothing is stored', async () => {
  const book = engineBook();
  units(book, 'on');
  const { id, open } = await offer({ ...IN_BOXES, itemId: boxed(book) }, book);
  units(book, 'off');
  await open();
  await pickAgain('Bezeichnung');
  await saveOffer(book);
  expect(screen.getByText(/Einheiten sind ausgeschaltet/)).toBeInTheDocument();
  expect(book.read(id).lines[0]?.unitPriceMinor).toBe(12000);
});

it('R2-4: the article picked again and the unit field emptied: the line is not stored in boxes', async () => {
  const book = engineBook();
  units(book, 'on');
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [{ ...IN_BOXES, itemId: boxed(book) }] });
  await openForm(book);
  await pickAgain('Beschreibung 1');
  await userEvent.clear(screen.getByDisplayValue('box'));
  await saves(book, 1);
  await settled();
  expect(stored(book).lines[0]?.unitPriceMinor).toBe(1000);
});

it('the discounted line taken out and another added in the same form: the form says it is new, so it is stored', async () => {
  const book = engineBook();
  // Not registered for VAT, so the added line needs no code.
  book.must('vat_configure', { method: 'none', timing: 'soll', registered: false });
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [{ ...LINE, taxCode: undefined }] });
  await openForm(book);
  await userEvent.click(screen.getByRole('button', { name: /Position hinzufügen/ }));
  await userEvent.type(screen.getAllByPlaceholderText('Wartung').at(-1) as HTMLElement, 'Anfahrt');
  await userEvent.type(screen.getAllByRole('textbox', { name: /^Preis/ }).at(-1) as HTMLElement, '40');
  await userEvent.click(screen.getAllByRole('button', { name: /entfernen/i })[0] as HTMLElement);
  await saves(book, 1);
  await waitFor(() => expect(stored(book).lines.map((l) => [l.description, l.discount])).toEqual([['Anfahrt', undefined]]));
});

it('an order: the answer is lost, the form closed, the text changed by somebody else: the form opened again and saved is another save', async () => {
  const book = engineBook();
  const made = book.must('sales_order_create', { contactId: book.contactId, lines: [LINE] });
  const orderId = ((made.order ?? made.salesOrder) as Row).id as string;
  show(book, `/sales-orders/${orderId}`, <SalesOrders />);
  const press = async (count: number) => {
    await userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Sichern|Auftrag speichern)/ }));
    await waitFor(() => expect(book.count('sales_order_update')).toBe(count));
  };
  await userEvent.click(await screen.findByText('Muster AG'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  book.then('sales_order_update', 'lose');
  await press(1);
  await userEvent.click((await screen.findAllByRole('button', { name: /^(Verwerfen|Abbrechen|Schliessen)/ })).at(-1) as HTMLElement);
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  await press(2);
  const [first, second] = book.asked.filter((a) => a.verb === 'sales_order_update').map((a) => a.input.idempotencyKey);
  expect(second).not.toBe(first);
});

it('a one-off line with a discount: the discount is left to the engine, also of a line stored without an id (older data), which is read under one', async () => {
  for (const named of [true, false]) {
    const book = engineBook();
    const s = serie(book);
    book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
    const once: Row = { description: 'Einsatz', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81', discount: { amountMinor: 500, grows: false } };
    book.must('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [once] });
    if (!named) book.plant('UPDATE recurring_schedule SET next_only = ? WHERE id = ?', JSON.stringify([once]), s.id as string);
    await openForm(book);
    const group = await screen.findByRole('group', { name: 'Änderung' });
    await userEvent.type(within(group).getByRole('textbox', { name: 'Nur nächste Rechnung 1' }), ' vor Ort');
    await saves(book, 1);
    const [line] = updates(book)[0]?.nextOnly as Row[];
    expect(['id' in (line as Row), 'discount' in (line as Row)]).toEqual([true, false]);
    await waitFor(() => expect(stored(book).nextOnly?.[0]).toMatchObject({ description: 'Einsatz vor Ort', discount: { amountMinor: 500, grows: false } }));
    cleanup();
  }
});

// Round 3, judged at 31c5b086f7.

it('R3-1: units off (the default), an article with a unit picked on a stored line of a Serie with a discount: it is stored', async () => {
  const book = engineBook();
  const itemId = book.item('Sirup', 1000, { unit: 'piece' });
  serie(book);
  await openForm(book);
  await pickAgain('Beschreibung 1');
  await saves(book, 1);
  await settled();
  expect(stored(book).lines[0]?.itemId).toBe(itemId);
});

it('R3-1: units on, an article sold in boxes picked on a stored line without a unit: it comes in boxes, as on a new line', async () => {
  const book = engineBook();
  units(book, 'on');
  book.must('update_item', { itemId: boxed(book), patch: { unitSales: 'box' } });
  serie(book);
  await openForm(book);
  await pickAgain('Beschreibung 1');
  await saves(book, 1);
  await settled();
  expect(stored(book).lines[0]).toMatchObject({ unit: 'box', unitPriceMinor: 12000 });
});

it('a line somebody else took out: refused, and the Serie opened again can be saved', async () => {
  const book = engineBook();
  const s = book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines: [LINE, { ...LINE, description: 'Anfahrt' }] }).schedule as Row & { lines: Row[] };
  await openForm(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: { lines: [s.lines[0]] } });
  await saves(book, 1);
  await screen.findByText(/inzwischen entfernt/);
  await cancel();
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  expect(screen.queryByDisplayValue('Anfahrt')).toBeNull();
  await userEvent.type(screen.getByDisplayValue('Montage'), ' neu');
  await saves(book, 2);
  await waitFor(() => expect(stored(book).lines.map((l) => l.description)).toEqual(['Montage neu']));
});

// Round 4, judged at 7379bbdcb.

it('a unit typed on a line stays when the same article is picked again', async () => {
  const book = engineBook();
  units(book, 'on');
  serieOf(book, { ...LINE, itemId: boxed(book), unit: 'piece', unitNum: 1, unitDen: 1 });
  await openForm(book);
  await userEvent.type(screen.getByRole('textbox', { name: 'Einheit' }), 'box');
  await pickAgain('Beschreibung 1');
  await saves(book, 1);
  await settled();
  expect(stored(book).lines[0]).toMatchObject({ unit: 'box', unitNum: 12, unitPriceMinor: 12000, quantityMilli: 3000, discount: { percentBp: 1000 } });
});

it.each([['1,5', 1500], ['1.5', 1500], ['', null], ['drei', null], ['-2', null]])('R4-1: the quantity «%s» is stored as it reads, or refused at its line and nothing is stored', async (typed, milli) => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  const field = screen.getByDisplayValue('3');
  await userEvent.clear(field);
  if (typed !== '') await userEvent.type(field, typed);
  await save();
  await settled();
  expect(stored(book).lines[0]?.quantityMilli).toBe(milli ?? 3000);
  expect(book.count('update_recurring_schedule')).toBe(milli === null ? 0 : 1);
  if (milli === null) expect(screen.getByRole('alert').textContent).toBe('Diese Menge ist keine Zahl. Schreibe zum Beispiel 1.5.');
});

it('R4-1: a one-off line without a quantity is refused too', async () => {
  const book = engineBook();
  book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  const s = serie(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ ...LINE, description: 'Anfahrt', quantityMilli: 7000 }] });
  await openForm(book);
  await userEvent.clear(screen.getByDisplayValue('7'));
  await save();
  await settled();
  expect(stored(book).nextOnly?.[0]?.quantityMilli).toBe(7000);
  expect(screen.getByRole('alert').textContent).toBe('Diese Menge ist keine Zahl. Schreibe zum Beispiel 1.5.');
});

it('R4-2: a Serie in euros, an article with a price in francs only is picked: the refusal is a sentence, not its code', async () => {
  const book = engineBook();
  book.item('Sirup', 1000, { unit: 'piece' });
  book.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9400', asOf: '2026-01-05' });
  serieOf(book, LINE, { currency: 'EUR' });
  await openForm(book);
  await pickAgain('Beschreibung 1');
  await saves(book, 1);
  await settled();
  expect(screen.queryByText('currency_mismatch')).toBeNull();
});
