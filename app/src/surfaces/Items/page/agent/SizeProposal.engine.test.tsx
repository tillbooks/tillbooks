/** A new size as the agent's proposal, on the real engine: nothing is stored before «Übernehmen», and then exactly what was shown. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { formatDate } from '../../../../i18n';
import { bookToday } from '../../../../lib/bookDay';
import { nextFreeDay } from '../einheiten/model';
import { item, key, newBook, open, run, S, type Row } from '../engineBook';

let id = '';
const carton = (): Row => (run('item_unit_list', { itemId: id }).units as Row[]).find((u) => u.unit === 'Karton') as Row;
const panel = () => screen.getByRole('complementary', { name: 'Agent' });
const day = () => nextFreeDay([], bookToday());
const show = async (tab = 'einheiten') => {
  open(`/items/${id}?tab=${tab}`);
  await userEvent.click(await screen.findByRole('button', { name: 'Agent' }));
  return within(panel()).findByRole('textbox', { name: 'Frage' });
};

beforeEach(() => {
  newBook();
  id = item('LED-Röhre 120 cm', { unit: 'piece', defaultUnitPriceMinor: 1200 });
  run('item_unit_set', { itemId: id, unit: 'Karton', num: 12, den: 1, idempotencyKey: key() });
});
afterEach(cleanup);

it('shows the size before and the new one, stores with «Übernehmen», and the foot of the page takes it back', async () => {
  const field = await show();
  await userEvent.type(field, `Karton ab ${formatDate(day())} 10`);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(panel()).toHaveTextContent(/Karton ab [0-9.]+:12 → 10 Stück/));
  expect(carton().changes ?? []).toEqual([]);
  await userEvent.click(within(panel()).getByRole('button', { name: 'Übernehmen' }));
  await waitFor(() => expect(carton().changes).toMatchObject([{ validFrom: day(), num: 10, den: 1 }]));
  expect(await within(panel()).findByText('Übernommen.')).toBeInTheDocument();
  await waitFor(() => expect(field).toHaveFocus());
  // The table beside it has the new day too.
  await waitFor(() => expect(document.querySelector(`[data-at="size:Karton:${day()}"], [data-unit="Karton"]`)).not.toBeNull());
  await userEvent.type(field, 'Was ändert sich?{Enter}');
  await waitFor(() => expect(panel()).toHaveTextContent(new RegExp(`Kartonab ${formatDate(day()).replaceAll('.', '\\.')}12\\sStück → 10\\sStück`)));
  fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
  await waitFor(() => expect(carton().changes ?? []).toEqual([]));
});

it('stores nothing with «Lassen»', async () => {
  await userEvent.type(await show('preise'), `Karton ab ${formatDate(day())} 10{Enter}`);
  await userEvent.click(await within(panel()).findByRole('button', { name: 'Lassen' }));
  expect(panel()).toHaveTextContent('Gelassen, nichts geändert.');
  expect(carton().changes ?? []).toEqual([]);
});

it('writes over no size that somebody else changed meanwhile', async () => {
  await userEvent.type(await show(), `Karton ab ${formatDate(day())} 10{Enter}`);
  await within(panel()).findByRole('button', { name: 'Übernehmen' });
  run('item_unit_set', { itemId: id, unit: 'Karton', num: 14, den: 1, correct: true, idempotencyKey: key() });
  await userEvent.click(within(panel()).getByRole('button', { name: 'Übernehmen' }));
  expect(await within(panel()).findByText('Inzwischen 14')).toBeInTheDocument();
  expect(carton()).toMatchObject({ num: 14 });
  expect(carton().changes ?? []).toEqual([]);
});

it('offers the sentences of the picked page about this item on the tab of the units, and answers each', async () => {
  run('item_unit_set', { itemId: id, unit: 'Palette', num: 480, den: 1, idempotencyKey: key() });
  const field = await show();
  const offered = () => within(within(panel()).getByRole('list', { name: 'Fragen' })).getAllByRole('button').map((b) => b.textContent);
  await waitFor(() => expect(offered()[0]).toBe('Wie viele Stück sind 5 Paletten?'));
  await userEvent.click(within(panel()).getByRole('button', { name: 'Wie viele Stück sind 5 Paletten?' }));
  await waitFor(() => expect(panel()).toHaveTextContent(/5\sPalette.*2'400\sStück/));
  // An order without its size: TILL asks for it, and nothing is made up.
  await userEvent.type(field, `Karton ab ${formatDate(day())} neu{Enter}`);
  await waitFor(() => expect(panel()).toHaveTextContent('Wie viele Stück enthält Karton neu?'));
  await userEvent.type(field, 'Karton neu 8 Stück{Enter}');
  await waitFor(() => expect(panel()).toHaveTextContent('Ab wann enthält Karton 8 Stück? Nenne einen Tag.'));
  await userEvent.type(field, 'Was ändert sich am 31.02.2027?{Enter}');
  await waitFor(() => expect(panel()).toHaveTextContent('Diesen Tag gibt es nicht.'));
  expect(carton().changes ?? []).toEqual([]);
});

it('sends what it does not read to the last word to the person\u2019s agent, and never answers half of it', async () => {
  const field = await show();
  await userEvent.type(field, 'Wie viele Stück sind 5 Kartons?{Enter}');
  await waitFor(() => expect(panel()).toHaveTextContent(/60\sStück/));
  for (const typed of ['Wie viele Stück sind 5 Kartons und 3 Säcke?', 'Welche Aufträge mit Karton am 1. März?', 'Was sind die Kosten je Karton?', 'Wie viele Kartons sind 1.000 Stück?']) {
    const before = S.calls.filter((c) => c.action === 'item_answer').length;
    await userEvent.type(field, `${typed}{Enter}`);
    await waitFor(() => expect(panel().querySelector('.iask-talk > li')).toHaveTextContent('Wartet, bis ein Agent verbunden ist.'));
    expect([typed, S.calls.filter((c) => c.action === 'item_answer').length]).toEqual([typed, before]);
  }
});

it('opens the agent with the orders written in a unit that is still needed', async () => {
  const order = run('sales_order_create', { contactId: S.book.customers[0], lines: [{ itemId: id, quantityMilli: 5000, unit: 'Karton' }], idempotencyKey: key() }).salesOrder;
  open(`/items/${id}?tab=einheiten`);
  await userEvent.click(await screen.findByRole('button', { name: 'Karton entfernen' }));
  await userEvent.click(await screen.findByRole('button', { name: /^Aufträge\s1$/ }));
  await waitFor(() => expect(panel()).toHaveTextContent('Aufträge mit Karton'));
  await waitFor(() => expect(panel()).toHaveTextContent(new RegExp(order.number)));
  expect(S.calls.filter((c) => c.action === 'item_answer').at(-1)?.input).toMatchObject({ question: 'unit_kept', unit: 'Karton', records: 'orders' });
});

it('answers for the one supplier a question names', async () => {
  run('settings_set', { key: 'purchasing.purchase_units', value: true, idempotencyKey: key() });
  const field = await (async () => {
    const vendor = (name: string) => run('create_contact', { name, partyRole: 'vendor', idempotencyKey: key() }).contact.id;
    for (const [name, factor] of [['Muster Licht AG', 12], ['Beispiel Leuchten GmbH', 6]] as const) run('supplier_price_upsert', { supplierContactId: vendor(name), itemId: id, priceRappen: 7440, currency: 'CHF', validFrom: '2026-01-01', purchaseUnit: 'Karton', purchaseFactor: factor, idempotencyKey: key() });
    return show();
  })();
  await waitFor(() => expect(S.calls.some((c) => c.action === 'item_answer' && (c.input as Row).question === 'unit_packs')).toBe(true));
  await userEvent.type(field, 'Wie packt Muster Licht?{Enter}');
  const turn = () => panel().querySelector('.iask-talk > li');
  await waitFor(() => expect(turn()).toHaveTextContent('Muster Licht AG'));
  expect(turn()).not.toHaveTextContent('Beispiel Leuchten');
  await userEvent.type(field, 'Seit wann enthält ein Karton 12 Stück?{Enter}');
  await waitFor(() => expect(turn()).toHaveTextContent(/12\sStück.*von Anfang an/));
  expect(turn()).not.toHaveTextContent('Haupteinheit');
  await userEvent.type(field, 'Wann ändert sich der Karton?{Enter}');
  await waitFor(() => expect(turn()).toHaveTextContent('Es ist keine neue Grösse geplant.'));
  await userEvent.type(field, 'Was passiert am 1. März?{Enter}');
  await waitFor(() => expect(turn()).toHaveTextContent(/Am 01\.03\.20\d\d ändert sich keine Grösse\./));
  await userEvent.type(field, 'Welche Serien behalten den alten Karton?{Enter}');
  await waitFor(() => expect(turn()).toHaveTextContent('Keine offene Serie behält eine Grösse von Karton.'));
  await userEvent.type(field, 'Wer liefert in Kartons?{Enter}');
  await waitFor(() => expect(turn()).toHaveTextContent('Beispiel Leuchten GmbH'));
  // What the page adds for itself never reaches the engine.
  expect(S.calls.filter((c) => c.action === 'item_answer').every((c) => !('of' in (c.input as Row)) && !('only' in (c.input as Row)))).toBe(true);
});

it('takes no proposal back over a size the same person changed meanwhile', async () => {
  await userEvent.type(await show(), `Karton ab ${formatDate(day())} 10{Enter}`);
  await within(panel()).findByRole('button', { name: 'Übernehmen' });
  const size = document.querySelector('[data-at="size:Karton"]') as HTMLInputElement;
  fireEvent.focus(size);
  fireEvent.change(size, { target: { value: '14' } });
  fireEvent.blur(size);
  await waitFor(() => expect(carton()).toMatchObject({ num: 14 }));
  await waitFor(() => expect(document.querySelector('.ip-done')).toHaveTextContent('Karton: 12 → 14'));
  await userEvent.click(within(panel()).getByRole('button', { name: 'Übernehmen' }));
  expect(await within(panel()).findByText('Inzwischen 14')).toBeInTheDocument();
  expect(carton().changes ?? []).toEqual([]);
});

it('never stores a proposal on another item, not even on one of the same name and the same units', async () => {
  const other = item('LED-Röhre 120 cm', { unit: 'piece', defaultUnitPriceMinor: 1200 });
  run('item_unit_set', { itemId: other, unit: 'Karton', num: 12, den: 1, idempotencyKey: key() });
  await userEvent.type(await show(), `Karton ab ${formatDate(day())} 10{Enter}`);
  const take = await within(panel()).findByRole('button', { name: 'Übernehmen' });
  for (const way of ['Nächster Artikel', 'Vorheriger Artikel']) {
    const go = screen.queryByRole('button', { name: way });
    if (go !== null && !(go as HTMLButtonElement).disabled) {
      await userEvent.click(go);
      break;
    }
  }
  await waitFor(() => expect(S.calls.some((c) => c.action === 'item_unit_list' && (c.input as Row).itemId === other)).toBe(true));
  if (take.isConnected) {
    await userEvent.click(take);
    expect(await within(panel()).findByText('Dieser Vorschlag gehört zu einem anderen Artikel.')).toBeInTheDocument();
  }
  for (const itemId of [id, other]) expect((run('item_unit_list', { itemId }).units as Row[])[0]?.changes ?? []).toEqual([]);
  expect(S.calls.filter((c) => c.action === 'item_unit_set')).toEqual([]);
});

/** What the page holds is old: a colleague changed the units, and nothing told the page. Every answer is the book's of now. */
it('answers from the book as it stands when the question is asked, never from what the page had read', async () => {
  run('settings_set', { key: 'purchasing.purchase_units', value: true, idempotencyKey: key() });
  const vendor = (name: string) => run('create_contact', { name, partyRole: 'vendor', idempotencyKey: key() }).contact.id;
  run('supplier_price_upsert', { supplierContactId: vendor('Muster Licht AG'), itemId: id, priceRappen: 7440, currency: 'CHF', validFrom: '2026-01-01', purchaseUnit: 'Karton', purchaseFactor: 12, idempotencyKey: key() });
  run('supplier_price_upsert', { supplierContactId: vendor('Beispiel Leuchten GmbH'), itemId: id, priceRappen: 7440, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: key() });
  const [first, later] = [day(), nextFreeDay([{ ...carton(), changes: [{ validFrom: day(), num: 1, den: 1 }] }] as never, day())];
  run('item_unit_set', { itemId: id, unit: 'Karton', num: 10, den: 1, validFrom: first, idempotencyKey: key() });
  const field = await show();
  await waitFor(() => expect(S.calls.some((c) => c.action === 'item_answer' && (c.input as Row).question === 'unit_packs')).toBe(true));
  const turn = () => panel().querySelector('.iask-talk > li');
  const says = async (typed: string, what: RegExp | string) => {
    await userEvent.type(field, `${typed}{Enter}`);
    await waitFor(() => expect(turn()).toHaveTextContent(what));
  };
  // The colleague moves the planned day; the page still holds the old one.
  run('item_unit_set', { itemId: id, unit: 'Karton', movedFrom: first, validFrom: later, num: 10, den: 1, idempotencyKey: key() });
  await says('Wann ändert sich der Karton?', formatDate(later));
  expect(turn()).not.toHaveTextContent(formatDate(first));
  // On the old day it holds 12 again: 10 from there is a change, not «schon».
  await says(`Karton ab ${formatDate(first)} 10`, /12 → 10 Stück/);
  await says(`Karton ab ${formatDate(later)} 10`, 'schon');
  // Of the one supplier the question names, and of no other.
  await says('Wie gross ist der Karton bei Beispiel Leuchten GmbH?', 'Von Beispiel Leuchten GmbH ist dafür keine Packung erfasst.');
});

it('says when the units a sentence names are not there any more', async () => {
  const field = await show();
  await userEvent.type(field, 'Wie viele Stück sind 5 Kartons?');
  run('item_unit_set', { itemId: id, unit: 'Karton', remove: true, idempotencyKey: key() });
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(panel()).toHaveTextContent('Die Einheiten haben sich inzwischen geändert. Bitte frag nochmals.'));
});

it('says for whom a price is, and the price it comes from', async () => {
  run('update_item', { itemId: id, patch: { unitPrice: 'Karton', defaultUnitPriceMinor: 14400 }, idempotencyKey: key() });
  const field = await show();
  await userEvent.type(field, 'Was kostet ein Stück?{Enter}');
  await waitFor(() => expect(panel().querySelector('.iask-talk > li')).toHaveTextContent(/Für alle Kunden.*CHF\s12\.00\sje\sStück.*Der Preis ist.*CHF\s144\.00\sje\sKarton.*Karton zu 12\sStück|Für alle Kunden.*am.*CHF\s12\.00/));
  expect(panel()).toHaveTextContent(/Karton zu 12\sStück/);
});

it('answers for an item with only its main unit, and never says there is no order where there is one', async () => {
  id = item('Leuchte einzeln', { unit: 'piece', defaultUnitPriceMinor: 1490 });
  run('sales_order_create', { contactId: S.book.customers[0], lines: [{ itemId: id, quantityMilli: 5000 }], idempotencyKey: key() });
  const field = await show();
  const turn = () => panel().querySelector('.iask-talk > li');
  await waitFor(() => expect(S.calls.some((c) => c.action === 'item_answer' && (c.input as Row).question === 'unit_packs')).toBe(true));
  for (const [typed, what] of [
    ['Was ändert sich?', 'Es ist keine neue Grösse geplant.'],
    ['Welche Haupteinheit?', 'Stück'],
    ['Wer liefert?', 'Kein Lieferant hat dafür eine Packung.'],
    ['Was kostet ein Stück?', 'Für alle Kunden'],
    ['Welche Aufträge behalten die alte Grösse?', 'Kein offener Auftrag behält eine Grösse.'],
  ] as const) {
    await userEvent.type(field, `${typed}{Enter}`);
    await waitFor(() => expect([typed, turn()?.textContent?.replace(/\u00a0/g, ' ')]).toEqual([typed, expect.stringContaining(what)]));
  }
});

it('reads the English example of a price', async () => {
  expect((await import('./unitQuestion')).readQuestion('What does 1 piece cost from 15 February?', { units: [], word: (u) => u, stock: 'piece', today: '2026-12-24', format: 'ch' })).toMatchObject({ at: 'question', question: { kind: 'price', day: '2027-02-15' } });
});
