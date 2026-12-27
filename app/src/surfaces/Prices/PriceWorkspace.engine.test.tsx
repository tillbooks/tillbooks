/**
 * The page «Preise», view «Preisauskunft», on the REAL engine (root `dist/`, built first): every read goes through `handleRest`, the
 * arrangement through the real `prefs_set`. No answer here is written by hand. The book is `app/test-support/priceBook.mjs`, invented.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { priceBook } from '../../../test-support/priceBook.mjs';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { PricesSurface } from './index';


type Row = Record<string, unknown>;
let book: ReturnType<typeof priceBook>;
let calls: { action: string; input: Row; body: Row }[];
/** What stands between the page and the engine: a lost right, a slow answer. */
let between: ((action: string, input: Row) => RestResponse | Promise<void> | undefined) | null;

// The first book loads the whole engine (seconds, on a busy machine many); every one after it takes a few hundredths.
beforeAll(() => void priceBook(), 90_000);
beforeEach(() => {
  book = priceBook();
  calls = [];
  between = null;
});
afterEach(cleanup);

const transport: Transport = async (action, input) => {
  const first = between?.(action, input as Row);
  if (first !== undefined && !(first instanceof Promise)) return first;
  await first;
  const res = book.rest(action, input as Row) as unknown as RestResponse;
  calls.push({ action, input: input as Row, body: res.body as unknown as Row });
  return res;
};

let back: () => void;
function Where() {
  const at = useLocation();
  const go = useNavigate();
  back = () => go(-1);
  return <output data-testid="where">{at.pathname + at.search}</output>;
}

function open(question: Record<string, string | number> = {}) {
  const search = new URLSearchParams(Object.entries(question).map(([k, v]) => [k, String(v)])).toString();
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[`/prices${search === '' ? '' : `?${search}`}`]}>
                <Routes>
                  <Route path="/prices" element={<PricesSurface />} />
                  <Route path="*" element={null} />
                </Routes>
                <Where />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** The question of the approved page: 3 Bund for Muster Bau AG. */
const bau = () => ({ item: book.items.cable, contact: book.customers.bau, qty: 3000 });
const box = (name: string) => screen.getByRole('group', { name });
const price = async (words: string) => {
  const sentence = await screen.findByRole('group', { name: 'Frage' });
  await waitFor(() => expect(sentence.parentElement).toHaveTextContent(words));
};
const where = () => screen.getByTestId('where').textContent ?? '';
/** What the engine says to the same question, asked beside the page. */
const engine = (input: Row): Row => book.run('price_explain', input);
const newItem = (input: Row) => book.run('create_item', input).item as { id: string };
const lines = (name: string) => within(box(name)).getAllByRole('listitem').map((x) => x.textContent);

describe('the answer', () => {
  it('is the engine\'s, with every step and every price that did not count', async () => {
    open(bau());
    await price('CHF 37.00je Bund');
    expect(engine({ itemId: book.items.cable, contactId: book.customers.bau, quantityMilli: 3000, unit: 'Bund' }).priceMinor).toBe(3700);
    const stairs = box('Reihenfolge der Preisfindung');
    expect(within(stairs).getByRole('img')).toHaveAccessibleName('1 Grundpreis 37.00. Preis CHF 37.00');
    // Every figure in the unit that is asked; what the list says stands small below.
    expect(stairs).toHaveTextContent('Preis Muster Bau AG37.001.48 je m (1 Bund = 25 m), seit 01.02.2026');
    const unused = within(within(stairs).getByRole('list', { name: 'Nicht gezählt' })).getAllByRole('listitem').map((x) => x.textContent);
    expect(unused).toEqual(['Preis Muster Bau AG38.001.52 je m, ab 01.01.2027', 'Preis Handwerk36.00genauerer Preis gilt', 'Artikelpreis37.50genauerer Preis gilt']);
    expect(within(stairs).getByRole('link', { name: 'Preis Muster Bau AG' })).toHaveAttribute('href', `/items/${book.items.cable}?tab=preise`);
  });

  it('shows a percent of a group as a step down', async () => {
    open({ item: book.items.cable, contact: book.customers.technik });
    await price('CHF 34.50');
    const stairs = box('Reihenfolge der Preisfindung');
    expect(within(stairs).getByRole('img')).toHaveAccessibleName('1 Grundpreis 37.50, 2 Rabatt 34.50. Preis CHF 34.50');
    expect(stairs).toHaveTextContent('Preis Partner−3.00−8 %');
    expect(stairs).toHaveTextContent('Preis Handwerk36.00andere Gruppe gilt');
  });

  it('an amount off per metre on a price per roll: both per roll, the factor once, at the first figure of another unit', async () => {
    const tube = newItem({ name: 'Rohr', unit: 'm', defaultUnitPriceMinor: 150 });
    book.run('item_unit_set', { itemId: tube.id, unit: 'Bund', num: 25, den: 1 });
    book.run('update_item', { itemId: tube.id, patch: { priceGroup: 'Rohre' } });
    book.run('price_lists_set_group_price', { priceListId: book.lists.bau, priceGroup: 'Rohre', adjustMinor: -10, validFrom: '2026-01-05' });
    const other = newItem({ name: 'Rohr, je Bund', unit: 'm', defaultUnitPriceMinor: 3750 });
    book.run('item_unit_set', { itemId: other.id, unit: 'Bund', num: 25, den: 1 });
    book.run('update_item', { itemId: other.id, patch: { unitPrice: 'Bund', priceGroup: 'Rohre' } });
    open({ item: tube.id, contact: book.customers.bau, unit: 'Bund' });
    await price('CHF 35.00');
    const stairs = () => box('Reihenfolge der Preisfindung');
    expect(stairs()).toHaveTextContent('Artikelpreis37.501.50 je m (1 Bund = 25 m)');
    expect(stairs()).toHaveTextContent(/Preis Muster Bau AG−2.50−0.10 je m, seit/);
    expect(stairs()).not.toHaveTextContent('der genaueste gilt');
    cleanup();
    open({ item: other.id, contact: book.customers.bau, unit: 'Bund' });
    await price('CHF 35.00');
    expect(stairs()).toHaveTextContent('Artikelpreis37.50');
    expect(stairs()).toHaveTextContent('−0.10 je m (1 Bund = 25 m)');
  });

  it('a price that did not count and is not whole in the unit asked names its own', async () => {
    const glue = newItem({ name: 'Leim', unit: 'kg', defaultUnitPriceMinor: 1400 });
    book.run('item_unit_set', { itemId: glue.id, unit: 'Karton', num: 1, den: 8 });
    book.run('price_lists_set_price', { priceListId: book.lists.bau, itemId: glue.id, priceMinor: 1401, validFrom: '2027-01-01' });
    open({ item: glue.id, contact: book.customers.bau, unit: 'Karton' });
    await price('CHF 1.75');
    expect(box('Reihenfolge der Preisfindung')).toHaveTextContent('Preis Muster Bau AG14.01 je kg');
  });

  it('where the cheapest group counts, a dearer one says so; one at the same price or in another currency does not', async () => {
    book.run('settings_set', { key: 'items.price.segment_order', value: 'lowest_price' });
    const { box: tin } = book.items;
    const { contact: customer } = book.run('create_contact', { name: 'Beispiel Gruppen AG', partyRole: 'customer', segments: ['Handwerk', 'Partner', 'Gleich', 'Euro'] }) as unknown as { contact: { id: string } };
    const group = (segment: string, priceMinor: number, more = {}) => {
      const list = segment === 'Handwerk' ? book.lists.handwerk : segment === 'Partner' ? book.lists.partner : (book.run('price_lists_upsert', { name: segment, segment }) as unknown as { priceList: { id: string } }).priceList.id;
      book.run('price_lists_set_price', { priceListId: list, itemId: tin, priceMinor, validFrom: '2026-01-05', ...more });
    };
    group('Handwerk', 380);
    group('Partner', 390);
    group('Gleich', 380);
    group('Euro', 900, { currency: 'EUR' });
    open({ item: tin, contact: customer.id });
    await price('CHF 3.80');
    const said = box('Reihenfolge der Preisfindung').textContent!;
    expect(said).toContain('Preis Partner3.90günstigere Gruppe gilt');
    expect(said.match(/günstigere Gruppe gilt/g)).toHaveLength(1);
    expect(said).toContain('Preis Gleich3.80andere Gruppe gilt');
    expect(said).toContain('EUR 9.00andere Gruppe gilt');
  });

  it('where a price does not come out in whole Rappen in the unit asked, every price keeps its own unit and the change is a step', async () => {
    const screw = newItem({ name: 'Schraube', unit: 'kg', defaultUnitPriceMinor: 1090 });
    book.run('item_unit_set', { itemId: screw.id, unit: 'piece', num: 1, den: 200 });
    book.run('update_item', { itemId: screw.id, patch: { priceGroup: 'Schrauben' } });
    book.run('price_lists_set_group_price', { priceListId: book.lists.bau, priceGroup: 'Schrauben', adjustMinor: -90, validFrom: '2026-01-05' });
    open({ item: screw.id, contact: book.customers.bau, unit: 'piece' });
    await price('CHF 0.05');
    const stairs = box('Reihenfolge der Preisfindung');
    expect(within(stairs).getByRole('img')).toHaveAccessibleName('1 Grundpreis 10.90 je kg, 2 Rabatt 10.00 je kg, 3 Einheit 0.05. Preis CHF 0.05');
    expect(stairs).toHaveTextContent('Preis Muster Bau AG−0.90 je kg');
    expect(stairs).toHaveTextContent('1 kg = 200 Stück');
  });

  it('says when it changes, what others pay, and what more costs, each price from the engine', async () => {
    open(bau());
    await price('CHF 37.00');
    expect(lines('Wann ändert sich das?')).toEqual(['ab 01.01.2027Preis Muster Bau AG38.00']);
    expect(lines('Was zahlen andere?')).toEqual(['Alle37.50', 'Segment Handwerk36.00', 'Segment Partner34.50', 'Beispiel Import SARLEUR 38.75']);
    expect(box('Was kostet mehr davon?')).toHaveTextContent('Eine grössere Menge ändert nichts am Preis');
    // Every one of them is a cell of the one sheet that was asked.
    const sheets = calls.filter((c) => c.action === 'price_sheet');
    expect(sheets).toHaveLength(1);
    const cells = (sheets[0]!.body.rows as { cells: { priceMinor: number }[] }[])[0]!.cells.map((c) => c.priceMinor);
    expect(cells).toEqual(expect.arrayContaining([3750, 3600, 3450, 3875, 3800]));
  });

  it('names the quantities where a price changes, in the unit that is asked', async () => {
    open({ item: book.items.cable, contact: book.customers.elektro });
    await price('CHF 36.00');
    expect(lines('Was kostet mehr davon?')).toEqual(['ab 4 Bund35.00', 'ab 40 Bund34.00']);
    await userEvent.click(within(box('Was kostet mehr davon?')).getByRole('button', { name: /ab 4 Bund/ }));
    await price('CHF 35.00');
    expect(screen.getByRole('textbox', { name: 'Menge' })).toHaveValue('4');
    expect(lines('Was kostet mehr davon?')).toEqual(['ab 40 Bund34.00']);
  });

  it('on the last quantity step it does not deny that the price depends on the quantity', async () => {
    open({ item: book.items.cable, contact: book.customers.elektro, qty: 50000 });
    await price('CHF 34.00');
    expect(box('Reihenfolge der Preisfindung')).toHaveTextContent("ab 1'000 m");
    expect(box('Was kostet mehr davon?')).toHaveTextContent('Eine grössere Menge ändert nichts am Preis');
    expect(box('Was kostet mehr davon?')).not.toHaveTextContent('hängt');
  });

  it('the quantities that are not reached stand with the nearer one first', async () => {
    open({ item: book.items.cable, contact: book.customers.elektro });
    await price('CHF 36.00');
    const waiting = within(box('Reihenfolge der Preisfindung')).getAllByRole('listitem').map((x) => x.textContent!).filter((x) => /ab 1.*00 m/.test(x));
    expect(waiting).toEqual(['Preis Handwerk35.001.40 je m, ab 100 m', "Preis Handwerk34.001.36 je m, ab 1'000 m"]);
  });

  it('a change that does not touch this price is none, and is not denied', async () => {
    // From February 100 m cost less; one Bund does not.
    book.run('price_lists_set_price', { priceListId: book.lists.handwerk, itemId: book.items.cable, priceMinor: 139, validFrom: '2027-02-01', minQtyMilli: 100000 });
    open({ item: book.items.cable, contact: book.customers.elektro });
    await price('CHF 36.00');
    expect(box('Wann ändert sich das?')).toHaveTextContent('Keine Änderung in Sicht');
    expect(box('Wann ändert sich das?')).not.toHaveTextContent('erfasst');
  });
});

describe('what the page does not know, it does not say', () => {
  it('an archived customer is nobody\'s neighbour: no row without a name', async () => {
    open({ item: book.items.wide });
    await price('CHF 2.40');
    expect(lines('Was zahlen andere?')).toEqual(['Segment Partner2.21']);
    cleanup();
    // The only one with a price of their own: the rest pay the same.
    const alone = newItem({ sku: 'X-1', name: 'Kabelbinder', defaultUnitPriceMinor: 90, defaultTaxCode: 'UST81', kind: 'product', stockType: 'not_stocked' }).id;
    const list = (book.run('price_lists_list').priceLists as { id: string; name: string }[]).find((l) => l.name === 'Altkunde')!.id;
    book.run('price_lists_set_price', { priceListId: list, itemId: alone, priceMinor: 70, validFrom: '2026-01-05' });
    open({ item: alone });
    await price('CHF 0.90');
    expect(box('Was zahlen andere?')).toHaveTextContent('Niemand zahlt hier einen anderen Preis');
  });

  it.each([['archived', () => book.customers.gone], ['unknown', () => 'contact_99'], ['a supplier', () => (book.run('list_contacts', { partyRole: 'vendor' }).contacts as { id: string }[])[0]!.id]])('a customer who is %s is not «Alle»', async (_, contact) => {
    open({ item: book.items.wide, contact: contact()! });
    expect(await screen.findByText(/Dieser Kunde steht nicht zur Wahl/)).toBeInTheDocument();
    const sentence = screen.getByRole('group', { name: 'Frage' });
    expect(sentence).not.toHaveTextContent('Alle');
    expect(sentence).not.toHaveTextContent('CHF');
    expect(calls.some((c) => c.action === 'price_explain')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Kunde: Kunde wählen' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Alle' }));
    await price('CHF 2.40');
  });

  it('an archived item has no price here', async () => {
    book.run('archive_item', { itemId: book.items.switch });
    open({ item: book.items.switch });
    expect(await screen.findByText(/Dieser Artikel steht nicht zur Wahl/)).toBeInTheDocument();
  });

  it('a draft without a price of its own has none: no 0.00, no loss, no area', async () => {
    open({ item: book.items.draft });
    await price('Noch kein Preis');
    expect(engine({ itemId: book.items.draft, quantityMilli: 1000 }).priceMinor).toBe(0);
    const page = screen.getByTestId('prices-page');
    expect(page).not.toHaveTextContent('0.00');
    expect(page).not.toHaveTextContent('−');
    const stairs = box('Reihenfolge der Preisfindung');
    expect(stairs).toHaveTextContent('Artikelpreis–');
    expect(stairs).not.toHaveTextContent('Einstand');
    expect(stairs.querySelector('.stairs-svg')).toBeNull();
    expect(lines('Was zahlen andere?')).toEqual(['Muster Bau AG6.50']);
    expect(box('Was kostet mehr davon?')).toHaveTextContent('Noch kein Preis');
  });

  it('nor for a customer who has one: what everybody pays is «kein Preis», and the missing one did not lose', async () => {
    open({ item: book.items.draft, contact: book.customers.bau });
    await price('CHF 6.50je Stück');
    expect(lines('Was zahlen andere?')).toEqual(['Allekein Preis']);
    expect(box('Reihenfolge der Preisfindung')).not.toHaveTextContent('Artikelpreis');
    cleanup();
    // Before the day it begins there is none, and the day is named.
    open({ item: book.items.draft, contact: book.customers.bau, at: '2026-01-15' });
    await price('Noch kein Preis');
    expect(lines('Wann ändert sich das?')).toEqual(['ab 01.02.2026Preis Muster Bau AG6.50']);
    expect(box('Reihenfolge der Preisfindung')).toHaveTextContent('Preis Muster Bau AG6.50ab 01.02.2026');
    expect(box('Reihenfolge der Preisfindung')).not.toHaveTextContent('der genaueste gilt');
  });

  it('a percent of a price that is missing is none either; 0.00 in a list, and on an active item, is a price', async () => {
    book.run('update_item', { itemId: book.items.draft, patch: { priceGroup: 'Kabel' } });
    open({ item: book.items.draft, contact: book.customers.technik });
    await price('Noch kein Preis');
    cleanup();
    book.run('price_lists_set_price', { priceListId: book.lists.handwerk, itemId: book.items.draft, priceMinor: 0, validFrom: '2026-01-05' });
    open({ item: book.items.draft, contact: book.customers.elektro });
    await price('CHF 0.00');
    cleanup();
    const free = newItem({ sku: 'G-1', name: 'Muster gratis', defaultUnitPriceMinor: 0, defaultTaxCode: 'UST81', kind: 'product', stockType: 'not_stocked' }).id;
    open({ item: free });
    await price('CHF 0.00');
  });
});

describe('the question', () => {
  it('starts with everybody and an open item, and answers once the item is chosen', async () => {
    open();
    await screen.findByRole('group', { name: 'Frage' });
    expect(calls.some((c) => c.action === 'price_explain')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Artikel: Artikel wählen' }));
    await userEvent.type(screen.getByRole('combobox', { name: 'Artikel suchen' }), 'K-3150');
    await userEvent.keyboard('{Enter}');
    await price('CHF 37.50je Bund');
    expect(where()).toBe(`/prices?item=${book.items.cable}`);
    await userEvent.click(screen.getByRole('button', { name: 'Kunde: Alle' }));
    await userEvent.click(await screen.findByRole('option', { name: /Muster Bau AG/ }));
    await price('CHF 37.00');
    act(() => back());
    await price('CHF 37.50');
  });

  it('follows quantity, unit and day', async () => {
    open(bau());
    await price('CHF 37.00');
    const quantity = screen.getByRole('textbox', { name: 'Menge' });
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '0');
    expect(screen.getByRole('alert')).toHaveTextContent('Menge über 0');
    // The price of the quantity before is not the price of this one, and nothing is on its way.
    expect(screen.getByText('CHF 37.00').closest('[data-old="held"]')).not.toBeNull();
    expect(box('Was zahlen andere?').closest('[data-old="held"]')).not.toBeNull();
    expect(screen.queryByText('Preise laden')).toBeNull();
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '1500{Enter}');
    await waitFor(() => expect(where()).toContain('qty=1500000'));
    await userEvent.click(screen.getByRole('combobox', { name: 'Einheit' }));
    await userEvent.click(await screen.findByRole('option', { name: 'm' }));
    await price('CHF 1.48je m');
    await userEvent.click(within(box('Wann ändert sich das?')).getByRole('button', { name: /01\.01\.2027/ }));
    await price('CHF 1.52');
    expect(where()).toContain('at=2027-01-01');
    expect(screen.getByRole('textbox', { name: 'Tag' })).toHaveValue('01.01.2027');
  });

  it('a row of «Was zahlen andere?» asks for that customer; a group cannot be asked', async () => {
    open(bau());
    await price('CHF 37.00');
    const others = box('Was zahlen andere?');
    expect(within(others).queryByRole('button', { name: /Handwerk/ })).toBeNull();
    await userEvent.click(within(others).getByRole('button', { name: /Beispiel Import/ }));
    await price('EUR 38.75');
  });

  it('never shows the answer of the question before as the new one', async () => {
    open(bau());
    await price('CHF 37.00');
    let release = () => {};
    between = (action) => (action === 'price_explain' ? new Promise<void>((done) => (release = done)) : undefined);
    await userEvent.click(within(box('Was zahlen andere?')).getByRole('button', { name: /Alle/ }));
    expect(screen.getByText('CHF 37.00').closest('[data-old="wait"]')).not.toBeNull();
    // Its boxes keep their names and their room, and the page says that it is working.
    expect(box('Was zahlen andere?').closest('[data-old="wait"]')).not.toBeNull();
    expect(screen.getByText('Preise laden')).toBeInTheDocument();
    await act(async () => release());
    await price('CHF 37.50');
    expect(screen.queryByText('Preise laden')).toBeNull();
    expect(screen.getByText('CHF 37.50').closest('[data-old]')).toBeNull();
  });
});

describe('a long name', () => {
  it('shows itself whole on hover where it is cut, and only there', async () => {
    const wide = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
      return this.textContent!.startsWith('Muster Gebäudetechnik') ? 600 : 0;
    });
    open({ item: book.items.drum, contact: book.customers.lang });
    await price("CHF 1'234.50");
    const tip = (name: RegExp) => {
      const button = screen.getByRole('button', { name });
      return () => button.closest('.prices-name')!.querySelector('[role=tooltip]')!;
    };
    const who = tip(/^Kunde:/);
    const what = tip(/^Artikel:/);
    await userEvent.hover(screen.getByRole('button', { name: /^Kunde:/ }));
    expect(who()).toHaveTextContent('Muster Gebäudetechnik und Leitungsbau Ostschweiz Genossenschaft');
    await userEvent.hover(screen.getByRole('button', { name: /^Artikel:/ }));
    expect(what()).toBeEmptyDOMElement();
    wide.mockRestore();
  });

  it('has the line to itself: the price shares only the last one, with the day', async () => {
    open({ item: book.items.drum, contact: book.customers.lang });
    await price("CHF 1'234.50");
    const last = screen.getByText("CHF 1'234.50").closest('.prices-end')!;
    expect(last).toContainElement(screen.getByRole('textbox', { name: 'Tag' }));
    expect(last).not.toContainElement(screen.getByRole('button', { name: /^Kunde:/ }));
    expect(last).not.toContainElement(screen.getByRole('button', { name: /^Artikel:/ }));
  });
});

describe('what a person may see', () => {
  it('says nothing of what an item costs, and a price that did not count can be taken from the staircase', async () => {
    open(bau());
    await price('CHF 37.00');
    expect(engine({ itemId: book.items.cable, quantityMilli: 1000 })).not.toHaveProperty('margin');
    expect(screen.getByTestId('prices-page')).not.toHaveTextContent(/Einstand|Marge/);
    const stairs = box('Reihenfolge der Preisfindung');
    await userEvent.click(screen.getByRole('button', { name: 'Felder' }));
    await userEvent.click(screen.getAllByRole('button', { name: /^Preise, die nicht gelten/ })[0]!);
    expect(stairs).not.toHaveTextContent('genauerer Preis gilt');
    await waitFor(() => expect(JSON.stringify(book.run('prefs_list'))).toMatch(/"key":"prices.page_arrangement","value":\{"/));
  });

  it('works out no figure: every amount and every percent on it stands in an answer of the engine', { timeout: 60_000 }, async () => {
    book.run('settings_set', { key: 'items.price.kit_mode', value: 'sum_discounted' });
    book.run('update_item', { itemId: book.items.set, patch: { kitDiscountBp: 1000 } });
    const { id: screw } = newItem({ name: 'Schraube 4 × 40', unit: 'kg', defaultUnitPriceMinor: 1200, defaultTaxCode: 'UST81', kind: 'product', costPriceMinor: 1090 });
    book.run('item_unit_set', { itemId: screw, unit: 'piece', num: 1, den: 200 });
    const { cable, set, drum, wide, draft } = book.items;
    const { technik, elektro } = book.customers;
    const plain = (s: string) => s.replace(/['+−-]/g, '');
    for (const asked of [
      bau(), { item: cable, contact: technik, qty: 3000 }, { item: cable, contact: elektro, qty: 50000 }, { item: cable, contact: book.customers.import, qty: 3000 }, { item: set }, { item: drum }, { item: wide }, { item: draft }, { item: screw, unit: 'piece' }, { item: screw, unit: 'kg' },
    ] as Record<string, string | number>[]) {
      calls = [];
      open(asked);
      const page = await screen.findByTestId('prices-page');
      await waitFor(() => expect(within(page).getByRole('group', { name: 'Reihenfolge der Preisfindung' })).toHaveTextContent(/\d/));
      const said = new Set<string>();
      // Only what the engine calls an amount or a share: `priceMinor`, `effectMinor`, `bp`.
      const read = (x: unknown, key = ''): void => {
        if (Array.isArray(x)) x.forEach((y) => read(y, key));
        else if (typeof x === 'object' && x !== null) Object.entries(x).forEach(([k, y]) => read(y, k));
        else if (typeof x === 'number' && /Minor$/.test(key)) said.add((Math.abs(x) / 100).toFixed(2));
        else if (typeof x === 'number' && /[bB]p$/.test(key)) said.add(`${Math.abs(x) / 100} %`);
      };
      for (const c of calls.filter((x) => ['price_explain', 'price_sheet', 'price_rules_list'].includes(x.action))) read(c.body);
      // Dates and names of items are no figures: they are cut out before the page is read.
      const words = [...page.querySelectorAll('*')]
        .flatMap((x) => [x.getAttribute('aria-label') ?? '', [...x.childNodes].filter((y) => y.nodeType === 3).map((y) => y.textContent).join('')])
        .map((s) => s.replace(/\d{2}\.\d{2}\.\d{4}/g, '').replace(/\d × [\d.]+/g, ''));
      const figures = [...new Set(words.flatMap((s) => [...s.matchAll(/[+−-]?\d[\d']*(?:\.\d+)? %|\d[\d']*\.\d{2,}/g)].map((m) => plain(m[0]))))];
      expect(figures.length, JSON.stringify(asked)).toBeGreaterThan(0);
      expect(figures.filter((f) => !said.has(f)), JSON.stringify(asked)).toEqual([]);
      cleanup();
    }
  });

  it('without the right to master data is locked', async () => {
    between = (action) => (action === 'list_items' ? ({ status: 403, body: { ok: false, error: 'permission_denied' } } as unknown as RestResponse) : undefined);
    open(bau());
    expect(await screen.findByText('Kein Zugriff')).toBeInTheDocument();
  });
});

describe('the states', () => {
  it('a new book says one thing and leads to the item', async () => {
    book = priceBook({ empty: true });
    open();
    expect(await screen.findByRole('link', { name: 'Artikel erfassen' })).toHaveAttribute('href', '/items/new');
    expect(screen.queryByRole('group', { name: 'Frage' })).toBeNull();
  });

  it('a refusal of the engine in words, and the sentence stays to change it', async () => {
    open({ ...bau(), unit: 'Karton' });
    expect(await screen.findByText(/In dieser Einheit wird der Artikel nicht verkauft/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Was zahlen andere?' })).toBeNull();
    await userEvent.click(screen.getByRole('combobox', { name: 'Einheit' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Palette' }));
    await price('je Palette');
  });

  it('the word that is not possible is the one with the frame', async () => {
    open({ ...bau(), unit: 'Karton' });
    await screen.findByText(/In dieser Einheit wird der Artikel nicht verkauft/);
    expect(screen.getByRole('combobox', { name: 'Einheit' }).closest('.is-open')).not.toBeNull();
    expect(screen.getByRole('button', { name: /^Kunde:/ })).not.toHaveClass('is-open');
  });

  it('an item that is gone', async () => {
    open({ item: 'item_999' });
    expect(await screen.findByText(/Dieser Artikel steht nicht zur Wahl/)).toBeInTheDocument();
  });

  it('nobody with a price of their own', async () => {
    open({ item: book.items.switch });
    await price('CHF 11.80');
    expect(box('Was zahlen andere?')).toHaveTextContent('Niemand zahlt hier einen anderen Preis');
    expect(box('Wann ändert sich das?')).toHaveTextContent('Keine Änderung in Sicht');
  });

  it('a customer without a price of their own, on an item nobody has one for, still reads what everybody pays', async () => {
    open({ item: book.items.drum, contact: book.customers.lang });
    await price("CHF 1'234.50");
    expect(lines('Was zahlen andere?')).toEqual(["Alle1'234.50"]);
  });

  it('an item without a unit has no word for one, with units off there is no choice', async () => {
    open({ item: book.items.cutting });
    await price('CHF 120.00');
    expect(screen.queryByRole('combobox', { name: 'Einheit' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Frage' })).toHaveTextContent(/zahlen für\s*Zuschnitt/);
    cleanup();
    book = priceBook({ units: false });
    open(bau());
    await price('CHF 1.48je m');
    expect(screen.queryByRole('combobox', { name: 'Einheit' })).toBeNull();
  });

  it('a price that ended stands with its day', async () => {
    open({ item: book.items.box, contact: book.customers.bau });
    await price('CHF 4.20');
    expect(box('Reihenfolge der Preisfindung')).toHaveTextContent('Preis Handwerk3.90bis 30.11.2026');
  });

  it('a set shows the sum of its parts and its discount', async () => {
    book.run('settings_set', { key: 'items.price.kit_mode', value: 'sum_discounted' });
    book.run('update_item', { itemId: book.items.set, patch: { kitDiscountBp: 1000 } });
    const answer = engine({ itemId: book.items.set, quantityMilli: 1000 });
    open({ item: book.items.set });
    await price(`CHF ${((answer.priceMinor as number) / 100).toFixed(2)}`);
    const stairs = box('Reihenfolge der Preisfindung');
    expect(stairs).toHaveTextContent('Summe der Teile');
    expect(stairs).toHaveTextContent('Rabatt des Sets');
  });

  it('a price that waits for a second person stands with its day, and no change is denied beside it', async () => {
    book.run('settings_set', { key: 'items.price.approval', value: 'by_other' });
    book.run('price_lists_set_price', { priceListId: book.lists.bau, itemId: book.items.wide, priceMinor: 220, validFrom: '2027-02-01' });
    open({ item: book.items.wide, contact: book.customers.bau });
    await price('CHF 2.40');
    const stairs = box('Reihenfolge der Preisfindung');
    expect(stairs).toHaveTextContent('Preis Muster Bau AG2.20wartet auf Freigabe, ab 01.02.2027');
    expect(stairs).not.toHaveTextContent('der genaueste gilt');
    expect(lines('Wann ändert sich das?')).toEqual(['ab 01.02.2027Preis Muster Bau AG, wartet auf Freigabe2.20']);
    expect(within(box('Wann ändert sich das?')).queryByRole('button', { name: /01.02.2027/ })).toBeNull();
  });

  it('says why a price counts as the company has set it: the most exact, or the lowest of the groups', async () => {
    book.run('price_lists_set_price', { priceListId: book.lists.handwerk, itemId: book.items.wide, priceMinor: 215, validFrom: '2026-01-05' });
    const how = () => within(box('Reihenfolge der Preisfindung')).getAllByRole('list')[0]!;
    book.run('settings_set', { key: 'items.price.segment_order', value: 'lowest_price' });
    open({ item: book.items.wide, contact: book.customers.technik });
    await price('CHF 2.15');
    expect(how()).toHaveTextContent('Grundpreistiefster Gruppenpreis gilt');
    cleanup();
    // The percent of the group decides here: the item's price under it is not the most exact one.
    book.run('settings_set', { key: 'items.price.segment_order', value: 'contact_order' });
    open({ item: book.items.wide, contact: book.customers.technik });
    await price('CHF 2.21');
    expect(how()).not.toHaveTextContent('gilt');
    cleanup();
    open(bau());
    await price('CHF 37.00');
    expect(how()).toHaveTextContent('der genaueste gilt');
  });
});
