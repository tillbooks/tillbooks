/**
 * The independent critic's probes on the quantity of a Serie line (judged at e1991071cb), against the real engine:
 * what is stored is what was typed, or the save is refused at the line. Findings Q-1 and on are in
 * `docs/planning/lane-rulings/serie-quantity-critic.md`; an open one stands as `it.fails`. Invented data.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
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
import SalesOrders from '../SalesOrders';
import Recurring from './index';
import { parseQuantityMilli } from './RecurringEditor';
import { serieLinePayload } from './serieLine';

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const WORDS = 'Diese Menge ist keine Zahl. Schreibe zum Beispiel 1.5.';
const LINE: Row = { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { percentBp: 1000 } };
const SECOND: Row = { description: 'Reinigung', quantityMilli: 5000, unitPriceMinor: 2000, taxCode: 'UST81' };
type Stored = Row & { lines: Row[]; nextOnly?: Row[]; pendingChange?: { lines?: Row[] } & Row };
const stored = (book: EngineBook) => (book.must('list_recurring_schedules').schedules as Row[])[0] as Stored;
const serie = (book: EngineBook, lines: Row[] = [LINE], more: Row = {}) =>
  book.must('create_recurring_schedule', { interval: 'monthly', anchorDate: '2099-01-01', contactId: book.contactId, name: 'Wartung', lines, ...more }).schedule as Row & { lines: Row[] };
/** As over HTTP: what JSON does not carry does not arrive. */
const overWire = (book: EngineBook): Transport => (verb, input) => book.transport(verb, JSON.parse(JSON.stringify(input)) as Row);
const show = (book: EngineBook, at = '/recurring', page: ReactNode = <Recurring />) =>
  render(
    <TillClientProvider client={new TillClient(overWire(book))}>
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
const openForm = async (book: EngineBook) => {
  show(book);
  await userEvent.click(await screen.findByText('Wartung'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
};
const save = async () => {
  await userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Serie speichern|Sichern)/ }));
  await new Promise((go) => setTimeout(go, 150));
};
const type = async (field: HTMLElement, text: string) => {
  await userEvent.clear(field);
  if (text !== '') await userEvent.type(field, text);
};
const calls = (book: EngineBook) => book.count('update_recurring_schedule');
const rows = () => [...document.querySelectorAll<HTMLElement>('.recurring__lineRow')];
const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent);

it.each<[string, number | null]>([
  ['', null], ['   ', null], [' 2 ', 2000], ['1 000', 1000000], ['1\u00a0000', 1000000], ['1\u202f000', 1000000],
  ["1'000", 1000000], ['1\u2019000', 1000000], ["1'000.5", 1000500], ['1\u2019000,5', 1000500],
  ['1.000,5', null], ['1,000.5', null], ['1,2,3', null], ['1.5', 1500], ['1,5', 1500], ['1,234', 1234], ['1.2345', null], ['0,0001', null],
  ['.5', null], [',5', null], ['5.', null], ['5,', null], ['0', 0], ['0,0', 0], ['-0', 0], ['-1', null], ['\u22121', null], ['+1', null],
  ['1e3', null], ['0x10', null], ['drei', null], ['3 Std', null], ['1/2', null], ['\u00bd', null], ['\uff13', null], ['\u0663', null], ['Infinity', null], ['NaN', null],
  ['9007199254740.991', 9007199254740991], ['9007199254741', null], ['99999999999999999999999', null],
])('«%s» reads as %s thousandths', (typed, milli) => {
  const read = parseQuantityMilli(typed);
  expect(read === null ? null : read + 0).toBe(milli);
});

it.each<[string, number | null]>([["1'000", 1000000], ['1\u2019000,25', 1000250], ['1.000,5', null], ['1.2345', null], ['   ', null], ['+3', null], ['1e3', null], ['\uff13', null], ['99999999999999999999', null]])(
  'typed into a stored line, «%s» is stored as it reads or refused; price, discount and id stay',
  async (typed, milli) => {
    const book = engineBook();
    const before = serie(book).lines[0] as Row;
    await openForm(book);
    await type(screen.getByDisplayValue('3'), typed);
    await save();
    expect(calls(book)).toBe(milli === null ? 0 : 1);
    expect(stored(book).lines[0]).toMatchObject({ id: before.id, quantityMilli: milli ?? 3000, unitPriceMinor: 1000, discount: { percentBp: 1000 } });
    expect(alerts()).toEqual(milli === null ? [WORDS] : []);
  },
);

it('the refusal stands at the second line, the rest of the form stays, and the corrected one saves everything', async () => {
  const book = engineBook();
  const before = serie(book, [LINE, SECOND]).lines;
  await openForm(book);
  await type(screen.getByDisplayValue('Montage'), 'Montage vor Ort');
  await type(screen.getByDisplayValue('20.00'), '25.00');
  await type(screen.getByDisplayValue('5'), 'fünf');
  await save();
  expect(calls(book)).toBe(0);
  expect(within(rows()[0] as HTMLElement).queryByRole('alert')).toBeNull();
  expect(within(rows()[1] as HTMLElement).getByRole('alert').textContent).toBe(WORDS);
  expect(alerts()).toHaveLength(1);
  expect(screen.getByDisplayValue('Montage vor Ort')).toBeInTheDocument();
  expect(screen.getByDisplayValue('25.00')).toBeInTheDocument();
  await type(screen.getByDisplayValue('fünf'), '2,5');
  await save();
  expect(alerts()).toEqual([]);
  expect(stored(book).lines).toMatchObject([
    { id: before[0]?.id, description: 'Montage vor Ort', quantityMilli: 3000, unitPriceMinor: 1000, discount: { percentBp: 1000 } },
    { id: before[1]?.id, quantityMilli: 2500, unitPriceMinor: 2500 },
  ]);
});

it('a line above that is left empty does not move the refusal to another line', async () => {
  const book = engineBook();
  serie(book, [LINE, SECOND]);
  await openForm(book);
  await userEvent.clear(screen.getByDisplayValue('Montage'));
  await userEvent.clear(screen.getByDisplayValue('10.00'));
  await userEvent.clear(screen.getByDisplayValue('5'));
  await save();
  expect(within(rows()[1] as HTMLElement).getByRole('alert').textContent).toBe(WORDS);
  expect(calls(book)).toBe(0);
});

it('a line left empty, its quantity too, does not hold up the save', async () => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  await userEvent.click(screen.getByRole('button', { name: 'Position hinzufügen' }));
  await userEvent.clear([...(rows()[1] as HTMLElement).querySelectorAll('input')][1] as HTMLElement);
  await save();
  expect(calls(book)).toBe(1);
  expect(stored(book).lines).toHaveLength(1);
});

it('what the line says for the verb never leaves an unread quantity out: the engine refuses it, too', () => {
  const line = { description: 'Montage', quantity: 'drei', unitPrice: '10.00', taxCode: 'UST81', lineId: 'l1' };
  const said = serieLinePayload(line, { catalog: null, units: new Map(), fallbackDescription: '', stored: true });
  expect(said.quantityMilli).toBe(-1);
  const book = engineBook();
  const s = serie(book);
  expect(() => book.must('update_recurring_schedule', { scheduleId: s.id, patch: { lines: [{ ...said, id: s.lines[0]?.id }] } })).toThrow(/"field":"quantityMilli".*invalid_input|invalid_input.*"field":"quantityMilli"/);
});

it('a new line in a stored Serie: refused, then stored as typed', async () => {
  const book = engineBook();
  book.must('vat_configure', { method: 'none', timing: 'soll', registered: false });
  serie(book, [{ ...LINE, taxCode: undefined }]);
  await openForm(book);
  await userEvent.click(screen.getByRole('button', { name: /Position hinzufügen|Weitere Position|Position$/ }));
  const row = rows()[1] as HTMLElement;
  const [text, quantity, , price] = [...row.querySelectorAll('input')] as HTMLInputElement[];
  await type(text as HTMLElement, 'Reinigung');
  await type(price as HTMLElement, '20');
  await type(quantity as HTMLElement, '');
  await save();
  expect(calls(book)).toBe(0);
  expect(within(rows()[1] as HTMLElement).getByRole('alert').textContent).toBe(WORDS);
  await type(quantity as HTMLElement, '0,25');
  await save();
  expect(stored(book).lines[1]).toMatchObject({ description: 'Reinigung', quantityMilli: 250, unitPriceMinor: 2000 });
});

const pick = async (row: number, word: string) => {
  const field = await screen.findByRole('combobox', { name: `Beschreibung ${row}` });
  await userEvent.clear(field);
  await userEvent.type(field, word.slice(0, 3));
  await userEvent.click(await screen.findByRole('option', { name: new RegExp(word) }));
};

it('an article picked on a stored line, and one sold in boxes: an unread quantity is refused, a comma is stored', async () => {
  const book = engineBook();
  book.must('settings_set', { key: 'items.units', value: 'on' });
  const itemId = book.item('Sirup', 1000, { unit: 'piece' });
  book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
  book.must('update_item', { itemId, patch: { unitSales: 'box' } });
  const boxed = { description: 'Sirup', itemId, quantityMilli: 3000, unitPriceMinor: 12000, taxCode: 'UST81', unit: 'box', unitNum: 12, unitDen: 1, discount: { percentBp: 1000 } };
  const before = serie(book, [boxed, SECOND]).lines;
  await openForm(book);
  await type(screen.getByDisplayValue('3'), '');
  await save();
  expect(calls(book)).toBe(0);
  expect(within(rows()[0] as HTMLElement).getByRole('alert').textContent).toBe(WORDS);
  await type(within(rows()[0] as HTMLElement).getAllByRole('textbox')[0] as HTMLElement, '1,5');
  await pick(2, 'Sirup');
  await type(screen.getByDisplayValue('5'), 'x');
  await save();
  expect(calls(book)).toBe(0);
  expect(within(rows()[1] as HTMLElement).getByRole('alert').textContent).toBe(WORDS);
  await type(screen.getByDisplayValue('x'), '2,5');
  await save();
  expect(stored(book).lines).toMatchObject([
    { id: before[0]?.id, itemId, quantityMilli: 1500, unit: 'box', unitNum: 12, unitPriceMinor: 12000, discount: { percentBp: 1000 } },
    { id: before[1]?.id, itemId, quantityMilli: 2500, unit: 'box', unitNum: 12, unitPriceMinor: 12000 },
  ]);
});

it('a planned change and an introductory price: an unread quantity is refused, and nothing is planned', async () => {
  const book = engineBook();
  book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  serie(book);
  await openForm(book);
  await type(screen.getByLabelText('Einführungspreis für Rechnungen'), '2');
  await type(screen.getByDisplayValue('3'), '1.000,5');
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  await type(screen.getByDisplayValue('1.000,5'), '1,5');
  await save();
  expect(calls(book)).toBe(1);
  expect(JSON.stringify(stored(book))).toContain('"quantityMilli":1500');
  expect(JSON.stringify(stored(book))).toContain('"quantityMilli":3000');
});

it('a new Serie: refused without a call, and the corrected one is created', async () => {
  const book = engineBook();
  show(book);
  await userEvent.click((await screen.findAllByRole('button', { name: /Neue Serie|Serie erstellen|Serie anlegen/ }))[0] as HTMLElement);
  await userEvent.type(await screen.findByLabelText('Name'), 'Wartung');
  await userEvent.click(screen.getByRole('combobox', { name: 'Kunde' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Muster AG' }));
  const [, quantity, , price] = [...(rows()[0] as HTMLElement).querySelectorAll('input')] as HTMLInputElement[];
  book.must('vat_configure', { method: 'none', timing: 'soll', registered: false });
  await type(price as HTMLElement, '10');
  await type(quantity as HTMLElement, '');
  await save();
  expect(book.count('create_recurring_schedule')).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  await type(quantity as HTMLElement, '1,5');
  await save();
  expect(stored(book).lines[0]).toMatchObject({ quantityMilli: 1500, unitPriceMinor: 1000 });
});

it.fails('Q-1: the quantity 0 is refused at its line, in words about the quantity', async () => {
  const book = engineBook();
  serie(book, [LINE, SECOND]);
  await openForm(book);
  await type(screen.getByDisplayValue('5'), '0');
  await save();
  expect(stored(book).lines[1]?.quantityMilli).toBe(5000);
  expect(within(rows()[1] as HTMLElement).queryByRole('alert')?.textContent ?? '').toMatch(/Menge/);
});

it('Q-2: the quantity corrected, then a price missing on another line: the first line carries no refusal any more', async () => {
  const book = engineBook();
  serie(book, [LINE, SECOND]);
  await openForm(book);
  await type(screen.getByDisplayValue('3'), 'x');
  await save();
  await type(screen.getByDisplayValue('x'), '4');
  await userEvent.clear(screen.getByDisplayValue('20.00'));
  await save();
  expect(calls(book)).toBe(0);
  expect(within(rows()[0] as HTMLElement).queryByRole('alert')).toBeNull();
});

it.fails('Q-3: with two one-off lines the refusal says which of them', async () => {
  const book = engineBook();
  book.must('prefs_set', { key: 'recurring.form_change', value: 'on' });
  const s = serie(book);
  book.must('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ ...LINE, quantityMilli: 7000 }, { ...LINE, quantityMilli: 8000 }] });
  await openForm(book);
  await userEvent.clear(screen.getByDisplayValue('8'));
  await save();
  const group = screen.getByRole('group', { name: 'Änderung' });
  expect(within(group).getAllByRole('textbox').filter((f) => f.getAttribute('aria-invalid') === 'true')).toHaveLength(1);
});

it.each([['maxOccurrences', 12], ['dueDays', 31], ['intervalCount', 13]])('Q-4: %s with a word behind the number is refused, not stored as none', async (key, was) => {
  const book = engineBook();
  serie(book, [LINE], { [key]: was });
  await openForm(book);
  await type(screen.getByDisplayValue(String(was)), `${was} x`);
  await save();
  expect(stored(book)[key]).toBe(was);
});

it('a change from a date: an unread quantity is refused and nothing is planned; the corrected one is planned under its id', async () => {
  const book = engineBook();
  const before = serie(book).lines[0] as Row;
  await openForm(book);
  await type(screen.getByLabelText('Gilt ab (optional)'), '01.03.2099');
  await userEvent.tab();
  await type(screen.getByDisplayValue('3'), '-1');
  await save();
  expect(calls(book)).toBe(0);
  expect(alerts()).toEqual([WORDS]);
  await type(screen.getByDisplayValue('-1'), '1,5');
  await save();
  expect(stored(book).lines[0]).toMatchObject({ quantityMilli: 3000 });
  expect(JSON.stringify(stored(book).pendingChange)).toContain('"quantityMilli":1500');
  expect(JSON.stringify(stored(book).pendingChange)).toContain(`"id":"${before.id as string}"`);
});

it.fails('Q-5: a line with a quantity and nothing else is not left out unseen', async () => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  await userEvent.click(screen.getByRole('button', { name: /Position hinzufügen|Weitere Position|Position$/ }));
  await type([...(rows()[1] as HTMLElement).querySelectorAll('input')][1] as HTMLElement, '4');
  await save();
  expect(calls(book) === 0 || stored(book).lines.length === 2).toBe(true);
});

it('the largest quantity that can be read exactly is stored to the thousandth', async () => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  await type(screen.getByDisplayValue('3'), '9007199254740.991');
  await save();
  expect(stored(book).lines[0]?.quantityMilli).toBe(9007199254740991);
});

it.each(['12,50', '1\u2019000', '-5', '1.234', 'x'])('the price «%s» is refused, never stored as another one', async (typed) => {
  const book = engineBook();
  serie(book);
  await openForm(book);
  await type(screen.getByDisplayValue('10.00'), typed);
  await save();
  expect(calls(book)).toBe(0);
  expect(stored(book).lines[0]?.unitPriceMinor).toBe(1000);
  expect(alerts()).toHaveLength(1);
});

it('Q-6: an order (another form, older): the quantity emptied is refused, not sent as 1', async () => {
  const book = engineBook();
  const made = book.must('sales_order_create', { contactId: book.contactId, lines: [LINE] });
  show(book, `/sales-orders/${((made.order ?? made.salesOrder) as Row).id as string}`, <SalesOrders />);
  await userEvent.click(await screen.findByText('Muster AG'));
  await userEvent.click(await screen.findByRole('button', { name: /Bearbeiten/ }));
  await userEvent.clear(screen.getByDisplayValue('3'));
  await userEvent.click(await screen.findByRole('button', { name: /^(Speichern|Sichern|Auftrag speichern)/ }));
  await new Promise((go) => setTimeout(go, 150));
  expect(book.asked.filter((a) => a.verb === 'sales_order_update').map((a) => (a.input.lines as Row[])[0]?.quantityMilli)).toEqual([]);
});
