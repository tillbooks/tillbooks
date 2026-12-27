/** The tab «Einheiten» on the real engine: what is typed is what the book holds, and every way back leads there. Invented data only. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Desk } from '../../../../lib/desk';

import { formatDate } from '../../../../i18n';
import { bookToday } from '../../../../lib/bookDay';
import { item, key, newBook, open, run, S, type Row } from '../engineBook';
import { dayAfter, nextFreeDay } from './model';

/** The desks of the items opened here, to put a line on one as another tab of the page would. */
const desks: Desk[] = [];
vi.mock('../../../../lib/desk', async (original) => {
  const real = await original<typeof import('../../../../lib/desk')>();
  const deskOf: typeof real.deskOf = (...args) => {
    const d = real.deskOf(...args);
    if (!desks.includes(d)) desks.push(d);
    return d;
  };
  return { ...real, deskOf };
});

let id = '';
const set = (unit: string, num: number, more: Row = {}) => run('item_unit_set', { itemId: id, unit, num, den: 1, idempotencyKey: key(), ...more });
const units = (): Row[] => run('item_unit_list', { itemId: id }).units;
const unit = (name: string): Row => units().find((u) => u.unit === name) as Row;
const box = (at: string) => document.querySelector(`[data-at="${at}"]`) as HTMLInputElement;
const day = (at: string) => document.querySelector(`[data-field="${at}"]`) as HTMLInputElement;
const type = (el: HTMLInputElement, text: string) => {
  fireEvent.focus(el);
  fireEvent.change(el, { target: { value: text } });
  fireEvent.blur(el);
};
const says = (text: string | RegExp) => waitFor(() => expect(document.querySelector('.ip-done')).toHaveTextContent(text));
const undo = () => fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
const show = async () => {
  open(`/items/${id}?tab=einheiten`);
  await screen.findByRole('table', { name: 'Einheiten' });
};
/** One row stands open when the page is opened (the unit with a new size, else the smallest). */
const fold = (name: string, open: boolean) => {
  const button = screen.getByRole('button', { name: `${name}, Grössen nach Datum` });
  if (button.getAttribute('aria-expanded') !== String(open)) fireEvent.click(button);
};
const unfold = (name: string) => fold(name, true);
const first = () => nextFreeDay([], bookToday());

beforeEach(() => {
  desks.length = 0;
  newBook();
  id = item('LED-Röhre 120 cm', { unit: 'piece', defaultUnitPriceMinor: 1200 });
  set('Karton', 12, { gtin: '2000000000121' });
  set('Palette', 480);
});
afterEach(cleanup);

describe('the table', () => {
  it('stands between «Kosten» and «Stammdaten», the smallest unit first, each in the next smaller one', async () => {
    await show();
    const tabs = screen.getAllByRole('tab').map((x) => x.textContent);
    expect(tabs.indexOf('Einheiten')).toBe(tabs.indexOf('Stammdaten') - 1);
    const rows = within(screen.getByRole('table', { name: 'Einheiten' })).getAllByRole('rowheader').map((x) => x.querySelector('.ieu-name > span:last-child')?.textContent);
    expect(rows).toEqual(['Stück Haupteinheit', 'Karton', 'Palette']);
    expect(document.querySelector('[data-unit="Palette"]')).toHaveTextContent('40 Kartons');
  });
  it('is not there while the company keeps one unit', async () => {
    run('settings_set', { key: 'items.units', value: 'off' });
    open(`/items/${id}`);
    await screen.findByRole('tab', { name: 'Kosten' });
    expect(screen.queryByRole('tab', { name: 'Einheiten' })).toBeNull();
  });
});

describe('a size typed', () => {
  it('corrects the one in force, and goes back', async () => {
    await show();
    type(box('size:Karton'), '14');
    await says('Karton: 12 → 14 Stück, berichtigt');
    expect(unit('Karton')).toMatchObject({ num: 14, gtin: '2000000000121' });
    expect(unit('Karton').changes ?? []).toEqual([]);
    undo();
    await waitFor(() => expect(unit('Karton').num).toBe(12));
    await waitFor(() => expect(box('size:Karton').value).toBe('12'));
  });
  it('Ctrl+Z takes the last act back, with its message there and after it was closed; in a field with something typed it is the field\'s own', async () => {
    await show();
    type(box('size:Karton'), '14');
    await says('Karton: 12 → 14 Stück, berichtigt');
    // Something typed and not stored: the key belongs to the field.
    fireEvent.change(box('size:Palette'), { target: { value: '500' } });
    fireEvent.keyDown(box('size:Palette'), { key: 'z', ctrlKey: true });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(unit('Karton').num).toBe(14);
    fireEvent.keyDown(box('size:Palette'), { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(unit('Karton').num).toBe(12));
    await waitFor(() => expect(box('size:Karton').value).toBe('12'));
    // Once: a second Ctrl+Z has nothing to take back.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(unit('Karton').num).toBe(12);
    // The message closed by hand: the act is still the last one.
    type(box('size:Karton'), '9');
    await says('Karton: 12 → 9 Stück, berichtigt');
    fireEvent.click(within(document.querySelector('.ip-done') as HTMLElement).getByRole('button', { name: 'Schliessen' }));
    await waitFor(() => expect(document.querySelector('.ip-done')).toBeNull());
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
    await waitFor(() => expect(unit('Karton').num).toBe(12));
    await waitFor(() => expect(box('size:Karton').value).toBe('12'));
  });
  it('Ctrl+Z is the tab\'s own: not from a dialog over it, not from a field elsewhere on the page, and not at all where the person turned it off', async () => {
    await show();
    const still = async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(unit('Karton').num).toBe(14);
    };
    type(box('size:Karton'), '14');
    await says('Karton: 12 → 14 Stück, berichtigt');
    // An empty field outside the tab.
    const other = document.body.appendChild(document.createElement('input'));
    other.focus();
    fireEvent.keyDown(other, { key: 'z', ctrlKey: true });
    await still();
    other.remove();
    // A dialog lies over the page: the key is not the tab's, wherever it was pressed.
    // Modal or not: a hint that stands open is a dialog too.
    const over = document.body.appendChild(document.createElement('div'));
    over.setAttribute('role', 'dialog');
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await still();
    over.remove();
    // The step is still there once the dialog is gone.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(unit('Karton').num).toBe(12));
  });
  it('Ctrl+Z never takes back what another tab of the item left at the foot', async () => {
    await show();
    const other = vi.fn(async () => null);
    await act(async () => {
      for (const desk of desks) desk.tell({ text: 'Lieferant vorgezogen', bad: false, undo: other });
    });
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(desks.length).toBeGreaterThan(0);
    expect(other).not.toHaveBeenCalled();
  });
  it('Ctrl+Z pressed while the desk is busy is not lost: the next press takes the act back', async () => {
    // LOADING-PROOF-EXEMPT: "busy" is a person's other act that the test holds open itself, not a skeleton; the test reads the unit in the book.
    await show();
    type(box('size:Karton'), '14');
    await says('Karton: 12 → 14 Stück, berichtigt');
    const desk = desks.find((d) => d.now().line !== null) as Desk;
    let free = (): void => undefined;
    const wait = new Promise<void>((r) => (free = r));
    let held: Promise<unknown> = Promise.resolve();
    await act(async () => {
      held = desk.run({ name: 'Anderes', why: (e) => e.error, act: async () => { await wait; return { done: null }; } });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(desk.now().busy).toBe(true);
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(unit('Karton').num).toBe(14);
    await act(async () => {
      free();
      await held;
    });
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(unit('Karton').num).toBe(12));
  });
  it('Ctrl+Z does nothing where the person turned the key off; the message still takes it back', async () => {
    run('prefs_set', { key: 'items.unit_undo_key', value: false });
    await show();
    type(box('size:Karton'), '14');
    await says('Karton: 12 → 14 Stück, berichtigt');
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(unit('Karton').num).toBe(14);
    undo();
    await waitFor(() => expect(unit('Karton').num).toBe(12));
  });
  it('holds only from today when that is what was meant', async () => {
    await show();
    type(box('size:Karton'), '14');
    fireEvent.click(await screen.findByRole('button', { name: 'Erst ab heute' }));
    await says(`Karton: 12 → 14 Stück ab ${formatDate(bookToday())}`);
    expect(unit('Karton')).toMatchObject({ num: 14, first: { num: 12, den: 1 }, changes: [{ validFrom: bookToday(), num: 14, den: 1 }] });
    undo();
    await waitFor(() => expect(unit('Karton')).toMatchObject({ num: 12 }));
  });
  it('starts today and offers nothing where the company set it so', async () => {
    run('settings_set', { key: 'items.unit_change_from', value: 'today' });
    await show();
    await waitFor(() => expect(S.calls.some((c) => c.action === 'settings_get' && c.input.key === 'items.unit_change_from')).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    type(box('size:Karton'), '14');
    await says(`Karton: 12 → 14 Stück ab ${formatDate(bookToday())}`);
    expect(screen.queryByRole('button', { name: 'Erst ab heute' })).toBeNull();
    expect(unit('Karton').first).toMatchObject({ num: 12 });
  });
  it('stays in its field with the reason when it cannot be one', async () => {
    await show();
    for (const [text, why] of [['', 'Zahl fehlt'], ['0', 'Grösser als 0'], ['zwölf', 'Keine Zahl']] as const) {
      type(box('size:Karton'), text);
      expect(await screen.findByText(why)).toBeInTheDocument();
      expect(box('size:Karton').value).toBe(text);
    }
    fireEvent.keyDown(box('size:Karton'), { key: 'Escape' });
    expect(box('size:Karton').value).toBe('12');
    expect(unit('Karton').num).toBe(12);
  });
  it('never replaces a size its writer did not see', async () => {
    await show();
    const field = box('size:Karton');
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: '14' } });
    set('Karton', 16, { correct: true });
    fireEvent.blur(field);
    expect(await screen.findByText('Inzwischen 16')).toBeInTheDocument();
    expect(unit('Karton').num).toBe(16);
    expect(field.value).toBe('14');
    // Seen now: the second try is meant.
    fireEvent.blur(field);
    await says('Karton: 16 → 14 Stück, berichtigt');
    expect(unit('Karton').num).toBe(14);
  });
  it('typed twice in quick succession ends at the last one', async () => {
    await show();
    type(box('size:Karton'), '14');
    type(box('size:Karton'), '15');
    await waitFor(() => expect(unit('Karton').num).toBe(15));
    await waitFor(() => expect(box('size:Karton').value).toBe('15'));
    expect(screen.queryByText(/Inzwischen/)).toBeNull();
  });
});

describe('a size from a day on', () => {
  it('is entered in the opened row, moved, changed and taken away, each with its way back', async () => {
    await show();
    unfold('Karton');
    fireEvent.click(screen.getByRole('button', { name: 'Neue Grösse ab Datum' }));
    expect(box('new-size:Karton')).toHaveFocus();
    expect(day('new-day:Karton').value).toBe(formatDate(first()));
    fireEvent.change(box('new-size:Karton'), { target: { value: '10' } });
    fireEvent.keyDown(box('new-size:Karton'), { key: 'Enter' });
    await says(`Karton: 12 → 10 Stück ab ${formatDate(first())}`);
    expect(unit('Karton').changes).toMatchObject([{ validFrom: first(), num: 10, den: 1 }]);
    await waitFor(() => expect(box('new-size:Karton')).toBeNull());

    type(box(`size:Karton:${first()}`), '8');
    await says(`Karton: 10 → 8 Stück, ab ${formatDate(first())}`);
    undo();
    await waitFor(() => expect(unit('Karton').changes[0].num).toBe(10));

    const later = dayAfter(first());
    type(day(`day:Karton:${first()}`), formatDate(later));
    await says(`Karton: gilt ab ${formatDate(later)}`);
    expect(unit('Karton').changes).toMatchObject([{ validFrom: later, num: 10, den: 1 }]);

    await waitFor(() => expect(day(`day:Karton:${later}`)).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /^Karton ab .* entfernen$/ }));
    await says('entfernt, bleibt 12 Stück');
    expect(unit('Karton').changes ?? []).toEqual([]);
    undo();
    await waitFor(() => expect(unit('Karton').changes).toMatchObject([{ validFrom: later, num: 10, den: 1 }]));
  });
  it('says what is wrong with a day', async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    set('Karton', 8, { validFrom: dayAfter(first()), reason: 'neu' });
    await show();
    unfold('Karton');
    for (const [text, why] of [['morgen', 'TT.MM.JJJJ'], ['31.02.2031', 'Gibt es nicht'], [formatDate(bookToday()), 'Ab morgen'], [formatDate(dayAfter(first())), 'Gibt es schon']] as const) {
      type(day(`day:Karton:${first()}`), text);
      expect(await screen.findByText(why)).toBeInTheDocument();
    }
    expect(unit('Karton').changes.map((c: Row) => c.validFrom)).toEqual([first(), dayAfter(first())]);
  });
  it('stands on the closed row; the unit counted anew says it in its own column only, as on the picked page', async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    fold('Karton', false);
    expect(document.querySelector('[data-unit="Karton"]')).toHaveTextContent(`ab ${formatDate(first())} 10 Stück`);
    // Without room for a column of words (the table here stands beside its card) the row says «40 Kartons» alone; the card says the rest.
    expect(document.querySelector('[data-unit="Palette"]')).toHaveTextContent('40 Kartons');
    expect(document.querySelector('[data-unit="Palette"]')).not.toHaveTextContent(`ab ${formatDate(first())} 48 Kartons`);
  });
});

describe('the rows and the keys, as on the picked page', () => {
  const opened = () => screen.getAllByRole('button', { name: /, Grössen nach Datum$/ }).map((x) => x.getAttribute('aria-expanded'));
  it('opens with the smallest unit, or with the one that gets a new size; the arrow folds it, its name does not', async () => {
    await show();
    expect(opened()).toEqual(['true', 'false']);
    fireEvent.click(within(document.querySelector('[data-unit="Karton"]') as HTMLElement).getByText('Karton'));
    expect(opened()).toEqual(['true', 'false']);
    fold('Karton', false);
    expect(opened()).toEqual(['false', 'false']);
    cleanup();
    set('Palette', 400, { validFrom: first(), reason: 'neu' });
    await show();
    expect(opened()).toEqual(['false', 'true']);
  });
  it('Enter in the line that converts goes on; what is no number gives back what stood there', async () => {
    await show();
    const [palette, karton, main] = [box('sum:Palette'), box('sum:Karton'), box('sum:piece')];
    fireEvent.focus(karton);
    karton.focus();
    fireEvent.change(karton, { target: { value: '20' } });
    expect([palette.value, main.value]).toEqual(['0.5', '240']);
    fireEvent.keyDown(karton, { key: 'Enter' });
    expect(main).toHaveFocus();
    karton.focus();
    fireEvent.change(karton, { target: { value: 'abc' } });
    expect([palette.value, main.value]).toEqual(['', '']);
    fireEvent.keyDown(karton, { key: 'Enter' });
    expect([palette.value, karton.value, main.value]).toEqual(['0.5', '20', '240']);
    // The cursor stays; and a number typed on the way to it, and never taken, is not what stood there.
    expect(karton).toHaveFocus();
    for (const text of ['7', 'abc']) fireEvent.change(karton, { target: { value: text } });
    fireEvent.keyDown(karton, { key: 'Enter' });
    expect(karton.value).toBe('20');
  });
  it('Escape gives back the size with all of it marked, and in a new row first what could not be stored', async () => {
    await show();
    const size = box('size:Karton');
    size.focus();
    fireEvent.change(size, { target: { value: '99' } });
    fireEvent.keyDown(size, { key: 'Escape' });
    expect([size.value, size.selectionStart, size.selectionEnd]).toEqual(['12', 0, 2]);
    fireEvent.click(screen.getByRole('button', { name: 'Einheit' }));
    fireEvent.change(box('new-name'), { target: { value: 'karton' } });
    fireEvent.keyDown(box('new-name'), { key: 'Enter' });
    expect(await screen.findByText('Gibt es schon')).toBeInTheDocument();
    fireEvent.keyDown(box('new-name'), { key: 'Escape' });
    expect(screen.queryByText('Gibt es schon')).toBeNull();
    expect(box('new-name')).toHaveValue('');
    fireEvent.keyDown(box('new-name'), { key: 'Escape' });
    expect(box('new-name')).toBeNull();
  });
  it('a day that cannot be keeps the cursor with all of it marked', async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    const field = day(`day:Karton:${first()}`);
    field.focus();
    fireEvent.change(field, { target: { value: '31.02.2027' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect([document.activeElement === field, field.selectionStart, field.selectionEnd]).toEqual([true, 0, 10]);
  });
});

describe('a unit', () => {
  it('is entered with its name and its size, and goes back', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Einheit' }));
    expect(box('new-name')).toHaveFocus();
    fireEvent.change(box('new-holds'), { target: { value: '5' } });
    fireEvent.keyDown(box('new-holds'), { key: 'Enter' });
    expect(await screen.findByText('Name fehlt')).toBeInTheDocument();
    fireEvent.change(box('new-name'), { target: { value: 'karton' } });
    fireEvent.keyDown(box('new-name'), { key: 'Enter' });
    expect(await screen.findByText('Gibt es schon')).toBeInTheDocument();
    fireEvent.change(box('new-name'), { target: { value: 'Bund' } });
    fireEvent.keyDown(box('new-name'), { key: 'Enter' });
    await says('Bund erfasst, 5 Stück');
    expect(unit('Bund')).toMatchObject({ num: 5, den: 1 });
    undo();
    await waitFor(() => expect(unit('Bund')).toBeUndefined());
  });
  it('that is used stays, and says by what', async () => {
    await show();
    fireEvent.click(screen.getByRole('combobox', { name: 'Neue Verkaufspositionen in' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Karton' }));
    await says('Neue Verkaufspositionen in Karton');
    expect(run('item_unit_list', { itemId: id }).pointers.unitSales).toBe('Karton');
    fireEvent.click(within(document.querySelector('[data-unit="Karton"]') as HTMLElement).getByRole('button', { name: /entfernen$/ }));
    expect(await screen.findByText('Wird gebraucht:')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Neue Verkaufspositionen' })).toBeInTheDocument();
    expect(unit('Karton').num).toBe(12);
  });
  it('with an order written in it: the doors count, the message names the size it keeps, the row unfolds its paper', async () => {
    const contactId = run('create_contact', { name: 'Muster Bau AG', partyRole: 'customer', email: 'einkauf@muster-bau.example', idempotencyKey: key() }).contact.id;
    const line = { itemId: id, description: 'LED-Röhre 120 cm', quantityMilli: 5000, unit: 'Karton', unitPriceMinor: 14280, taxCode: 'UST81' };
    for (let i = 0; i < 2; i += 1) run('sales_order_confirm', { salesOrderId: run('sales_order_create', { contactId, lines: [line], idempotencyKey: key() }).salesOrder.id, idempotencyKey: key() });
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    const card = (await screen.findByRole('heading', { name: `Ab ${formatDate(first())}` })).closest('section') as HTMLElement;
    expect(await within(card).findByRole('heading', { name: 'Schon erfasst, bleibt so' })).toBeInTheDocument();
    const row = within(card).getAllByRole('button', { name: /5\sKartons zu 12/ })[0] as HTMLElement;
    expect(row).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(card.querySelector('.ieu-paper')).toHaveTextContent(/Vom.*Menge5\sKartons = 60\sStück/);
    fireEvent.click(within(document.querySelector('[data-unit="Karton"]') as HTMLElement).getAllByRole('button', { name: /entfernen$/ })[0] as HTMLElement);
    expect(await screen.findByText('Wird gebraucht:')).toBeInTheDocument();
    expect(await screen.findByText(/^Aufträge\s2$/)).toBeInTheDocument();
    type(box('size:Karton'), '14');
    await says('Karton: 12 → 14 Stück, berichtigt. Schon Erfasstes behält 12');
  });
  it('that is not used goes, and comes back whole', async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    const before = unit('Karton');
    await show();
    fireEvent.click(within(document.querySelector('[data-unit="Karton"]') as HTMLElement).getByRole('button', { name: /entfernen$/ }));
    await says('Karton entfernt');
    expect(unit('Karton')).toBeUndefined();
    undo();
    await waitFor(() => expect(unit('Karton')).toEqual(before));
  });
  it('has its bar code, which never brings an older size back', async () => {
    await show();
    set('Karton', 20, { correct: true });
    type(box('code:Karton'), '12');
    expect(await screen.findByText('8 bis 14 Ziffern')).toBeInTheDocument();
    type(box('code:Karton'), '2000 0000 0012 2');
    // Somebody corrected the size meanwhile: said first, stored when it is meant.
    expect(await screen.findByText('Inzwischen geändert')).toBeInTheDocument();
    expect(unit('Karton')).toMatchObject({ num: 20, gtin: '2000000000121' });
    await waitFor(() => expect(box('size:Karton').value).toBe('20'));
    fireEvent.blur(box('code:Karton'));
    await says('Karton: Strichcode 2000000000122');
    expect(unit('Karton')).toMatchObject({ num: 20, gtin: '2000000000122' });
    undo();
    await waitFor(() => expect(unit('Karton')).toMatchObject({ num: 20, gtin: '2000000000121' }));
  });
});

describe('beside the table', () => {
  it('converts with every keystroke', async () => {
    await show();
    fireEvent.change(box('sum:Palette'), { target: { value: '5' } });
    expect([box('sum:Karton').value, box('sum:piece').value]).toEqual(['200', "2'400"]);
    fireEvent.change(box('sum:piece'), { target: { value: '100' } });
    expect(box('sum:Karton').value).toBe('≈ 8.333');
  });
  it('says what moves on the day: prices, the stock, the other units', async () => {
    run('stock_move', { itemId: id, reason: 'receipt', locationId: run('location_list').locations[0].id, qty: 1236, unitCostMinor: 700, idempotencyKey: key() });
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    const card = (await screen.findByRole('heading', { name: `Ab ${formatDate(first())}` })).closest('section') as HTMLElement;
    await waitFor(() => expect(card).toHaveTextContent('144.00 → 120.00'));
    expect(card).toHaveTextContent('Preise in CHF');
    expect(card).toHaveTextContent('40 Kartons → 48 Kartons');
    expect(card.textContent?.replaceAll('\u00a0', ' ')).toContain('103 Kartons → 123 Kartons und 6 Stück');
    fireEvent.click(within(card).getAllByRole('button', { name: /Alle Kunden/ })[0] as HTMLElement);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Preise' })).toHaveAttribute('aria-selected', 'true'));
  });
});

/** Somebody else writes while the page stands open: nothing they stored is lost, and nothing said here is false. */
describe('two people at one unit', () => {
  const undoAbsent = () => expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  const remove = () => fireEvent.click(within(document.querySelector('[data-unit="Karton"]') as HTMLElement).getByRole('button', { name: /entfernen$/ }));
  it('a unit is not removed with a day or a bar code nobody here saw', async () => {
    await show();
    set('Karton', 10, { validFrom: first(), reason: 'Kollege' });
    remove();
    expect(await screen.findByText('Inzwischen geändert')).toBeInTheDocument();
    expect(unit('Karton').changes).toMatchObject([{ validFrom: first(), num: 10, reason: 'Kollege' }]);
    cleanup();
    await show();
    set('Karton', 12, { correct: true, gtin: '2000000000555' });
    remove();
    expect(await screen.findByText('Inzwischen geändert')).toBeInTheDocument();
    expect(unit('Karton').gtin).toBe('2000000000555');
  });
  it('what somebody else had just stored has no way back from here', async () => {
    await show();
    set('Karton', 14, { correct: true });
    type(box('size:Karton'), '14');
    await says('Karton enthält schon 14 Stück');
    undoAbsent();
    unfold('Karton');
    fireEvent.click(await screen.findByRole('button', { name: 'Neue Grösse ab Datum' }));
    set('Karton', 10, { validFrom: first(), reason: 'Kollege: neue Verpackung' });
    fireEvent.change(box('new-size:Karton'), { target: { value: '10' } });
    fireEvent.keyDown(box('new-size:Karton'), { key: 'Enter' });
    await says(`Karton enthält ab ${formatDate(first())} schon 10 Stück`);
    undoAbsent();
    fireEvent.click(screen.getByRole('button', { name: 'Einheit' }));
    set('Bund', 5, { gtin: '2000000000999' });
    fireEvent.change(box('new-name'), { target: { value: 'Bund' } });
    fireEvent.change(box('new-holds'), { target: { value: '5' } });
    fireEvent.keyDown(box('new-holds'), { key: 'Enter' });
    await says('Bund enthält schon 5 Stück');
    undoAbsent();
    expect(unit('Bund').gtin).toBe('2000000000999');
    expect(unit('Karton').changes).toMatchObject([{ reason: 'Kollege: neue Verpackung' }]);
  });
  it('a removed unit that somebody entered again stays theirs, bar code and planned size included', async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    remove();
    await says('Karton entfernt');
    set('Karton', 12, { gtin: '2000000000555' });
    set('Karton', 8, { validFrom: first(), reason: 'Kollege' });
    const theirs = unit('Karton');
    undo();
    await says('Nicht rückgängig gemacht: Karton entfernt');
    expect(unit('Karton')).toEqual(theirs);
  });
  it('a new day somebody else planned meanwhile is not written over, nor a day before it passed by', async () => {
    await show();
    unfold('Karton');
    fireEvent.click(screen.getByRole('button', { name: 'Neue Grösse ab Datum' }));
    const [near, far] = [dayAfter(bookToday()), first()];
    set('Karton', 10, { validFrom: near, reason: 'Kollege' });
    set('Karton', 12, { validFrom: far, reason: 'Kollege' });
    const theirs = unit('Karton');
    fireEvent.change(box('new-size:Karton'), { target: { value: '8' } });
    fireEvent.keyDown(box('new-size:Karton'), { key: 'Enter' });
    expect(await screen.findByText('Inzwischen geändert')).toBeInTheDocument();
    expect(unit('Karton')).toEqual(theirs);
  });
  it('a planned size is not taken away with a word about a size that moved', async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    unfold('Karton');
    set('Karton', 14, { correct: true });
    fireEvent.click(screen.getByRole('button', { name: /^Karton ab .* entfernen$/ }));
    expect(await screen.findByText('Inzwischen geändert')).toBeInTheDocument();
    expect(unit('Karton')).toMatchObject({ num: 14, changes: [{ num: 10 }] });
  });
  it('the unit of new lines somebody else had just chosen stays chosen', async () => {
    await show();
    fireEvent.click(screen.getByRole('combobox', { name: 'Neue Verkaufspositionen in' }));
    const pick = await screen.findByRole('option', { name: 'Karton' });
    run('update_item', { itemId: id, patch: { unitSales: 'Karton' }, idempotencyKey: key() });
    fireEvent.click(pick);
    await says('Neue Verkaufspositionen in Karton');
    undoAbsent();
  });
  it('one person who types on before the page shows their last act is nobody else', async () => {
    await show();
    const [size, code] = [box('size:Karton'), box('code:Karton')];
    fireEvent.change(size, { target: { value: '14' } });
    fireEvent.change(code, { target: { value: '2000000000122' } });
    fireEvent.blur(size);
    fireEvent.blur(code);
    await waitFor(() => expect(unit('Karton')).toMatchObject({ num: 14, gtin: '2000000000122' }));
    expect(screen.queryByText(/Inzwischen/)).toBeNull();
  });
  it('a way back stops where somebody went on', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Einheit' }));
    fireEvent.change(box('new-name'), { target: { value: 'Bund' } });
    fireEvent.change(box('new-holds'), { target: { value: '5' } });
    fireEvent.keyDown(box('new-holds'), { key: 'Enter' });
    await says('Bund erfasst, 5 Stück');
    set('Bund', 6, { validFrom: first(), reason: 'Kollege' });
    undo();
    await says('Inzwischen geändert');
    expect(unit('Bund')).toMatchObject({ num: 5, changes: [{ num: 6 }] });
  });
  it('a planned day that was moved away is said at the foot, with what was typed, and nothing is stored', async () => {
    const [was, now] = [dayAfter(first()), first()];
    const plan = () => set('Karton', 10, { validFrom: was, reason: 'neu' });
    const moved = () => run('item_unit_set', { itemId: id, unit: 'Karton', movedFrom: was, validFrom: now, reason: 'Kollege', idempotencyKey: key() });
    const stands = () => expect(unit('Karton').changes).toMatchObject([{ validFrom: now, num: 10 }]);
    plan();
    await show();
    unfold('Karton');
    moved();
    fireEvent.click(screen.getByRole('button', { name: /^Karton ab .* entfernen$/ }));
    await says(`Karton ab ${formatDate(was)}: Inzwischen geändert`);
    stands();
    for (const act of [() => type(box(`size:Karton:${was}`), '8'), () => type(day(`day:Karton:${was}`), formatDate(dayAfter(was)))]) {
      cleanup();
      run('item_unit_set', { itemId: id, unit: 'Karton', movedFrom: now, validFrom: was, reason: 'neu', idempotencyKey: key() });
      await show();
      unfold('Karton');
      moved();
      act();
      await says('Inzwischen geändert');
      stands();
    }
  });
  it('the reason of a change stays with it, and comes back with it', async () => {
    set('Karton', 11, { validFrom: '2026-01-01', reason: 'Lieferant packt neu' });
    await show();
    type(box('size:Karton'), '9');
    await says('Karton: 11 → 9 Stück, berichtigt');
    undo();
    await waitFor(() => expect(unit('Karton').changes).toMatchObject([{ num: 11, reason: 'Lieferant packt neu' }]));
    await waitFor(() => expect(box('size:Karton').value).toBe('11'));
    type(box('size:Karton'), '9');
    fireEvent.click(await screen.findByRole('button', { name: 'Erst ab heute' }));
    await waitFor(() => expect(unit('Karton').changes).toMatchObject([{ num: 11, reason: 'Lieferant packt neu' }, { num: 9 }]));
  });
  it('a change without a reason comes back without one', async () => {
    set('Karton', 11, { validFrom: '2026-01-01' });
    const before = unit('Karton');
    await show();
    remove();
    await says('Karton entfernt');
    undo();
    await waitFor(() => expect(unit('Karton')).toEqual(before));
  });
});

/** The page has not read its own last act yet: docs/planning/design/unit-acts.md. */
describe('one person who is faster than the page', () => {
  const wait = (ms: number) => {
    const until = Date.now() + ms;
    return waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(until), { interval: 2, timeout: 3000 });
  };
  const slow = () => (S.between = () => new Promise<void>((r) => void setTimeout(r, 25)));
  const later = (n: number): string => dayAfter(n === 1 ? first() : later(n - 1));
  const x = (name: string | RegExp) => screen.getByRole('button', { name });
  const planned10 = async () => {
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    unfold('Karton');
    slow();
  };
  const changes = () => unit('Karton').changes ?? [];
  it('a size typed in the row of a day just moved goes with the day', async () => {
    await planned10();
    // The book holds the new day and the page has not read it yet: its reading is held until the size is typed, whatever the load.
    let read = () => {};
    const held = new Promise<void>((r) => (read = r));
    S.between = (a) => (a === 'item_unit_list' ? held : new Promise<void>((r) => void setTimeout(r, 25)));
    type(day(`day:Karton:${first()}`), formatDate(later(1)));
    await waitFor(() => expect(changes()).toMatchObject([{ validFrom: later(1), num: 10 }]), { interval: 2, timeout: 3000 });
    type(box(`size:Karton:${first()}`), '8');
    read();
    await waitFor(() => expect(changes()).toMatchObject([{ validFrom: later(1), num: 8, reason: 'neu' }]), { timeout: 3000 });
    await says(`Karton: 10 → 8 Stück, ab ${formatDate(later(1))}`);
    undo();
    await waitFor(() => expect(changes()).toMatchObject([{ validFrom: later(1), num: 10 }]), { timeout: 3000 });
  });
  it('a day typed twice ends at the second', async () => {
    await planned10();
    type(day(`day:Karton:${first()}`), formatDate(later(1)));
    await wait(12);
    type(day(`day:Karton:${first()}`), formatDate(later(2)));
    await waitFor(() => expect(changes().map((c: Row) => c.validFrom)).toEqual([later(2)]), { timeout: 3000 });
  });
  it('a second click on × is the first one: one word, one way back', async () => {
    await planned10();
    const before = unit('Karton');
    fireEvent.click(x(/^Karton ab .* entfernen$/));
    await wait(35);
    if (screen.queryByRole('button', { name: /^Karton ab .* entfernen$/ }) !== null) fireEvent.click(x(/^Karton ab .* entfernen$/));
    await says('entfernt, bleibt 12 Stück');
    await wait(200);
    undo();
    await waitFor(() => expect(unit('Karton')).toEqual(before), { timeout: 3000 });
    await waitFor(() => expect(box(`size:Karton:${first()}`)).not.toBeNull(), { timeout: 3000 });
    const whole = within(document.querySelector('[data-unit="Karton"]') as HTMLElement).getByRole('button', { name: /entfernen$/ });
    fireEvent.click(whole);
    await wait(35);
    fireEvent.click(whole);
    await says('Karton entfernt');
    await wait(200);
    await says('Karton entfernt');
    undo();
    await waitFor(() => expect(unit('Karton')).toEqual(before), { timeout: 3000 });
  });
  it('the unit of new lines chosen again and again ends at the last, and goes back to the one before', async () => {
    await show();
    const sells = () => run('item_unit_list', { itemId: id }).pointers.unitSales;
    slow();
    for (const name of ['Karton', 'Stück', 'Palette']) {
      fireEvent.click(screen.getByRole('combobox', { name: 'Neue Verkaufspositionen in' }));
      fireEvent.click(await screen.findByRole('option', { name }));
    }
    await says('Neue Verkaufspositionen in Palette');
    expect(sells()).toBe('Palette');
    undo();
    await waitFor(() => expect(sells()).toBeNull(), { timeout: 3000 });
  });
  it('never takes what somebody else entered since for its own', async () => {
    await show();
    const code = box('code:Karton');
    fireEvent.change(code, { target: { value: '2000000000122' } });
    type(box('size:Karton'), '14');
    await waitFor(() => expect(unit('Karton').num).toBe(14));
    set('Karton', 9, { validFrom: first(), reason: 'Kollege' });
    fireEvent.blur(code);
    // The card of the new day took the field's column: then the foot of the page says it.
    await says('Karton: Inzwischen geändert');
    expect(unit('Karton')).toMatchObject({ num: 14, gtin: '2000000000121', changes: [{ num: 9 }] });
  });
  it('a size that came back is another reading than the one an act was typed over', async () => {
    await show();
    type(box('size:Karton'), '14');
    await waitFor(() => expect(box('size:Karton').value).toBe('14'));
    await says('berichtigt');
    set('Karton', 12, { correct: true });
    type(box('size:Palette'), '490');
    await waitFor(() => expect(box('size:Karton').value).toBe('12'));
    set('Karton', 14, { correct: true });
    type(box('size:Karton'), '15');
    expect(await screen.findByText('Inzwischen 14')).toBeInTheDocument();
    expect(unit('Karton').num).toBe(14);
  });
});

describe('the prices of a list', () => {
  const list = (name: string, rows: Row[]) => {
    const { priceList } = run('price_lists_upsert', { name, segment: name.toLowerCase(), idempotencyKey: key() });
    for (const row of rows) run('price_lists_set_price', { priceListId: priceList.id, itemId: id, validFrom: '2026-01-01', idempotencyKey: key(), ...row });
    return priceList.id;
  };
  it('say from which quantity to which they hold, and which figure is only converted', async () => {
    list('Mitte', [{ priceMinor: 900, unit: 'piece', minQtyMilli: 60_000 }, { priceMinor: 8000, unit: 'Karton', minQtyMilli: 10_000 }]);
    list('Beides', [{ priceMinor: 14400, unit: 'Karton' }, { priceMinor: 1300, unit: 'piece' }]);
    set('Karton', 10, { validFrom: first(), reason: 'neu' });
    await show();
    const card = (await screen.findByRole('heading', { name: `Ab ${formatDate(first())}` })).closest('section') as HTMLElement;
    await waitFor(() => expect(card).toHaveTextContent('Mitte'));
    const rows = within(card).getAllByRole('listitem').map((x) => x.textContent?.replaceAll('\u00a0', ' '));
    expect(rows.filter((x) => x?.startsWith('Mitte'))).toEqual([
      'Mitteab 10 Kartons, bleibt 80.00 je Kartongeht nicht auf → 8.00je Stück',
      // Five boxes are 50 from that day on, too few for the price from 60.
      'Mitteab 5 Kartons, unter 6 Kartons, anderer Preis108.00 → 120.00je Karton',
      'Mitteab 6 Kartons, unter 10 Kartons, bleibt 9.00 je Stück108.00 → 90.00je Karton',
    ]);
    // The figure no line is charged says so on hover, as the picked page has no word for it on the row.
    const hinted = Array.from(card.querySelectorAll('[title="umgerechnet"]')).map((x) => x.textContent ?? '');
    expect(hinted.some((x) => x.startsWith('Mitte'))).toBe(true);
    expect(hinted.some((x) => x.startsWith('Beides'))).toBe(true);
  });
});
