/**
 * The item page on the REAL engine (root `dist/`, built first): every read and write below goes through `handleRest`, the arrangement
 * through the real `prefs_set`. No answer here is written by hand. The book is `app/test-support/itemBook.mjs`, invented.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { itemBook } from '../../../../test-support/itemBook.mjs';
import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { CapabilitiesProvider } from '../../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { announceChange } from '../../../lib/live-settings';
import { PrefsProvider } from '../../../lib/prefs';
import { StockFacts, type FactsProps } from './boxes';
import { ItemsSurface } from '../index';
import { tellListed, type Item } from '../model';
import { CHANGES_OF } from './changes/ItemChanges';
import { FIELD, type FieldRoom } from './itemFields';
import type { Read } from './useRead';
import { ItemRoom } from './parts/ItemRoom';
import { useItemFacts } from './useItemFacts';
import { useItemRecord } from './useItemRecord';

type Row = Record<string, unknown>;
type Book = ReturnType<typeof itemBook>;

let book: Book;
let calls: { action: string; input: Row; body: Row }[];
/** What stands between the page and the engine: a lost right, a slow answer. */
let between: ((action: string, input: Row) => RestResponse | Promise<RestResponse | void> | undefined) | null;

/** An answer that is given but takes its time to come. */
let late: ((action: string) => Promise<void> | undefined) | null;

// The first book loads the whole engine (seconds, on a busy machine many); every one after it takes a few hundredths.
beforeAll(() => void itemBook(), 90_000);
beforeEach(() => {
  book = itemBook();
  calls = [];
  between = null;
  late = null;
});
afterEach(cleanup);

const transport: Transport = async (action, input) => {
  const first = between?.(action, input as Row);
  if (first !== undefined && !(first instanceof Promise)) return first;
  const instead = await first;
  if (instead !== undefined) return instead;
  const res = book.rest(action, input as Row) as unknown as RestResponse;
  calls.push({ action, input: input as Row, body: res.body as unknown as Row });
  await late?.(action);
  return res;
};

/** The engine without the right to master data. */
const readOnly: NonNullable<typeof between> = (action, input) => {
  if (action !== 'whoami') return undefined;
  const res = book.rest(action, input);
  return { ...res, body: { ...res.body, capabilities: (res.body as { capabilities: string[] }).capabilities.filter((c) => c !== 'manage_master_data') } } as unknown as RestResponse;
};

let go: (to: string) => void;
function Where() {
  const at = useLocation();
  go = useNavigate();
  return <output data-testid="where">{at.pathname + at.search}</output>;
}

function open(path: string) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <ItemsSurfaceAt />
                <Where />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
/** The record and its facts without the page around them, on the same engine. */
const hook = <T,>(id: string, use: () => T) =>
  renderHook(use, {
    wrapper: ({ children }) => (
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider>
              <ItemRoom id={id}>{children}</ItemRoom>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    ),
  });
const plainRead = <T,>(read: Read<T>) => (read.at === 'ok' && read.stale === null ? { at: 'ok' as const, value: read.value } : read);
const useStored = (id: string) => {
  const record = useItemRecord(book.workspaceId, id, null);
  return { ...record, put: (patch: Parameters<typeof record.store>[0]) => record.store(patch, record.look()) };
};
const useFigures = (id: string) => {
  const record = useStored(id);
  const { figures } = useItemFacts(book.workspaceId, record.item, record.components, true);
  return { record, facts: { priceUnit: figures.priceUnit.at === 'ok' ? figures.priceUnit.value : undefined, unitPrice: plainRead(figures.unitPrice), unitCost: ((r) => (r.at === 'ok' ? { at: 'ok' as const, value: r.value?.minor ?? null } : r))(plainRead(figures.cost)), again: figures.again } };
};
function ItemsSurfaceAt() {
  return (
    <Routes>
      <Route path="/items/*" element={<ItemsSurface />} />
      <Route path="/sales-orders" element={<p>Verkauf</p>} />
      <Route path="/purchasing" element={<p>Bestellungen</p>} />
    </Routes>
  );
}

const cable = () => `/items/${book.items.cable}`;
const stored = (id: string): Row => (book.run('get_item', { itemId: id }) as { item: Row }).item;
const arrangement = (): Row => ((book.run('prefs_list') as { prefs: { key: string; value: Row }[] }).prefs.find((p) => p.key === 'items.page_arrangement')?.value ?? {}) as Row;
/** These fields on the first page, beside the ones it starts with. */
const pinned = (...ids: string[]) => book.run('prefs_set', { key: 'items.page_arrangement', value: { start: { b: [], f: ['sales.list_price', ...ids] } } });
const box = (name: string) => screen.getByRole('group', { name });
const writes = (action: string) => calls.filter((c) => c.action === action);

describe('the first page', () => {
  it('says what the engine holds: the card and every box', async () => {
    open(cable());
    expect(await screen.findByRole('heading', { level: 1, name: /Kabel 3 × 1.5/ })).toBeInTheDocument();
    for (const words of ['Artikelnummer: K-3150', 'Kategorie: Kabel und Leitungen', 'Haupteinheit: Meter', 'Listenpreis: CHF 1.50 je m', 'MWST-Code Verkauf: 8.1 %']) expect(screen.getByRole('button', { name: words })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Hauptlieferant: Muster Kabel AG' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Stammplatz: Gestell A, Fach 3' })).toBeInTheDocument();
    expect(screen.getByText("1 Bund = 25 m; 1 Palette = 1'000 m")).toBeInTheDocument();

    await waitFor(() => expect(box('Lager')).toHaveTextContent('115 m'));
    const buy = await within(box('Einkauf')).findByRole('table');
    expect(within(buy).getAllByRole('row').map((r) => r.textContent)).toEqual(['LieferantCHF je mStand', 'Muster Kabel AG0.84Hauptlieferant', 'Beispiel Draht GmbH0.76gültig', 'Kabelwerk Demo AG0.91Preis abgelaufen']);
    const sell = await within(box('Preise')).findByRole('table');
    expect(within(sell).getByRole('row', { name: /Muster Bau AG/ })).toHaveTextContent('1.4845.9 %');
    await waitFor(() => expect(box('Verkauf')).toHaveTextContent('CHF 660.00'));
    await waitFor(() => expect(box('Kosten')).toHaveTextContent('CHF 92.00'));
    // What has no read yet is left out, never drawn.
    expect(screen.queryByRole('group', { name: 'Planung' })).toBeNull();
    expect(screen.queryByText(/Reserviert|Gesperrt|Frei$/)).toBeNull();
  });

  it('names a place outside every warehouse the same way in the small and in the large box', async () => {
    const yard = (book.run('stock_location_upsert', { name: 'Testhof' }) as { location: { id: string } }).location.id;
    book.run('stock_move', { itemId: book.items.cable, reason: 'receipt', locationId: yard, qty: 12, unitCostMinor: 80, movedAt: '2026-12-01' });
    for (const level of [1, 2]) {
      const page = render(
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider>
            <StockFacts {...({ workspaceId: book.workspaceId, item: stored(book.items.cable) } as unknown as FactsProps)} level={level} />
          </I18nProvider>
        </TillClientProvider>,
      );
      await waitFor(() => expect(page.container).toHaveTextContent(level === 1 ? 'Testhof 12 · Winterthur 83 · Chur 32' : 'Testhof12 m'));
      page.unmount();
    }
  });

  it('says what each supplier price is for, once one of them is per carton', async () => {
    book.run('settings_set', { key: 'purchasing.purchase_units', value: true });
    book.run('supplier_price_upsert', { supplierContactId: book.suppliers[1], itemId: book.items.cable, priceRappen: 7900, currency: 'CHF', validFrom: '2026-02-02', purchaseUnit: 'Rolle', purchaseFactor: 100 });
    open(cable());
    const buy = await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table');
    expect(within(buy).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Lieferant', 'Preis', 'Stand']);
    expect(within(buy).getByRole('row', { name: /Beispiel Draht GmbH/ })).toHaveTextContent('CHF 79.00 / Rolle (100)');
    expect(within(buy).getByRole('row', { name: /Muster Kabel AG/ })).toHaveTextContent('CHF 0.84 je m');
  });

  it('has one heading for the page, on every tab', async () => {
    open(`${cable()}?tab=preise`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Kabel 3 × 1.5' })).toBeInTheDocument();
    for (const tab of ['Artikel', 'Lager', 'Stammdaten']) {
      await userEvent.click(screen.getByRole('tab', { name: tab }));
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    }
  });
});

describe('what the judge of 23.12.2026 sent back', () => {
  it('asks a new item for its kind alone, and says «mit Lager» only once the kind is there', async () => {
    open('/items/new');
    expect(await screen.findByRole('button', { name: 'Ware oder Dienstleistung' })).toBeInTheDocument();
    expect(screen.queryByText('ohne Lager')).toBeNull();
    expect(screen.getByText('Die Übersicht füllt sich mit dem ersten Beleg')).toBeInTheDocument();
  });

  it('keeps the worked-out margin off the master data and on «Preise»', async () => {
    const page = open(`${cable()}?tab=stammdaten`);
    await screen.findByText('Einkauf und Kosten');
    expect(screen.queryByText('Marge')).toBeNull();
    page.unmount();
    const prices = open(`${cable()}?tab=preise`);
    expect(await screen.findByRole('columnheader', { name: /^Marge/ })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /^Zuschlag/ })).toBeNull();
    prices.unmount();
    book.run('prefs_set', { key: 'items.margin_view', value: 'both' });
    open(`${cable()}?tab=preise`);
    expect(await screen.findByRole('columnheader', { name: /^Zuschlag/ })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /^Marge/ })).toBeInTheDocument();
  });

  it('an item sold in EUR has its cost in CHF and no margin of one against the other', async () => {
    const { item } = book.run('create_item', { name: 'Kabel für die EU', sku: 'K-EU', defaultUnitPriceMinor: 20000, currency: 'EUR', costPriceMinor: 9600, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'not_stocked' }) as { item: { id: string } };
    const francs = (book.run('price_lists_upsert', { name: 'Inland', segment: 'inland' }) as { priceList: { id: string } }).priceList.id;
    const page = open(`/items/${item.id}`);
    const costs = await screen.findByRole('group', { name: 'Kosten' });
    await waitFor(() => expect(costs.textContent).toMatch(/CHF\s?96\.00/));
    const prices = await screen.findByRole('table', { name: 'Preise von heute' });
    expect(within(prices).getByRole('columnheader', { name: 'Marge' })).toBeInTheDocument();
    expect(prices.textContent).not.toContain('%');
    expect(document.body.textContent).not.toMatch(/EUR\s?96\.00/);
    page.unmount();
    // A list in the company's currency is on the same side as the cost.
    book.run('price_lists_set_price', { priceListId: francs, itemId: item.id, priceMinor: 19200, currency: 'CHF', validFrom: '2026-01-05' });
    const again = open(`/items/${item.id}`);
    const row = await screen.findByRole('row', { name: /inland/i });
    expect(row.textContent).toContain('50.0 %');
    again.unmount();
    open(`/items/${item.id}?tab=stammdaten`);
    expect(await screen.findByRole('button', { name: /^Einstandspreis: CHF\s?96\.00/ })).toBeInTheDocument();
  });

  it.each([
    ['a company in EUR', { status: 200, body: { ok: true, profile: { baseCurrency: 'EUR' } } }, /EUR\s?96\.00/, '52.0 %'],
    ['a company whose currency could not be read', { status: 503, body: { ok: false, error: 'store_busy', retryable: true } }, /Einstandspreis\s?96\.00/, null],
  ])('%s: the cost is never said in francs', async (_, profile, cost, margin) => {
    const { item } = book.run('create_item', { name: 'Kabel für die EU', sku: 'K-EU', defaultUnitPriceMinor: 20000, currency: 'EUR', costPriceMinor: 9600, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'not_stocked' }) as { item: { id: string } };
    between = (action) => (action === 'get_company_profile' ? (profile as unknown as RestResponse) : undefined);
    const page = open(`/items/${item.id}`);
    const costs = await screen.findByRole('group', { name: 'Kosten' });
    await waitFor(() => expect(costs.textContent).toMatch(cost));
    const prices = await screen.findByRole('table', { name: 'Preise von heute' });
    if (margin === null) expect(prices.textContent).not.toContain('%');
    else await waitFor(() => expect(prices.textContent).toContain(margin));
    expect(document.body.textContent).not.toMatch(/CHF\s?96\.00/);
    page.unmount();
  });

  it('a new item says no currency while the company has none on record here, and the engine gives it the right one', async () => {
    between = (action) => (action === 'get_company_profile' ? ({ status: 500, body: { ok: false, error: 'internal', retryable: true } } as unknown as RestResponse) : undefined);
    open('/items/new');
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await waitFor(() => expect(name).toHaveFocus());
    await userEvent.keyboard('Kabel neu{Enter}');
    await waitFor(() => expect(calls.some((c) => c.action === 'create_item')).toBe(true));
    const made = calls.find((c) => c.action === 'create_item')!;
    expect(made.input).not.toHaveProperty('currency');
    expect((made.body as { item: Row }).item.currency).toBe('CHF');
  });

  it('more credited than sold: the margin stands in money, not as unknown', async () => {
    const { item } = book.run('create_item', { name: 'Kabel', sku: 'K-GUT', defaultUnitPriceMinor: 10000, costPriceMinor: 4000, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'not_stocked' }) as { item: { id: string } };
    const { document: sold } = book.run('create_document', { type: 'invoice', contactId: book.customers[0], issueDate: '2026-12-10', dueDate: '2026-12-31', lines: [{ itemId: item.id, description: 'Kabel', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] }) as { document: { id: string } };
    book.run('issue_invoice', { invoiceId: sold.id });
    const credit = book.run('create_credit_note', { fromInvoiceId: sold.id, mode: 'partial', amountMinor: 10000 }) as { document?: { id: string }; creditNote?: { id: string } };
    book.run('issue_credit_note', { creditNoteId: (credit.document ?? credit.creditNote)!.id });
    const page = open(`/items/${item.id}`);
    const sales = await screen.findByRole('table', { name: 'Verkauf im Zeitraum' });
    await waitFor(() => expect(sales.textContent).toMatch(/Marge\s*CHF\s?[-−]40\.00/));
    expect(sales.textContent).not.toContain('unbekannt');
    page.unmount();
  });

  // «Verkauf» needs no such wait: the engine works out its margin and answers it only to who may see costs (`costsVisible`).
  it.each(['artikel', 'preise', 'kosten', 'stammdaten'])('while the rights are not known, «%s» shows no cost and no margin', async (tab) => {
    const { item } = book.run('create_item', { name: 'Kabel verdeckt', sku: 'K-V', defaultUnitPriceMinor: 20000, costPriceMinor: 9600, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'not_stocked' }) as { item: { id: string } };
    const { document: sold } = book.run('create_document', { type: 'invoice', contactId: book.customers[0], issueDate: '2026-12-10', dueDate: '2026-12-31', lines: [{ itemId: item.id, description: 'Kabel', quantityMilli: 1000, unitPriceMinor: 20000, taxCode: 'UST81' }] }) as { document: { id: string } };
    book.run('issue_invoice', { invoiceId: sold.id });
    let tell = () => undefined as void;
    const rights = new Promise<void>((done) => (tell = done));
    between = (action) => (action === 'whoami' ? rights : undefined);
    const page = open(`/items/${item.id}?tab=${tab}`);
    await screen.findByRole('tab', { name: 'Kosten' }).catch(() => screen.findByRole('link', { name: 'Kosten' }));
    const seen = () => `${document.body.textContent} ${[...document.querySelectorAll('input')].map((i) => i.value).join(' ')} ${[...document.querySelectorAll('[aria-label],[title]')].map((e) => `${e.getAttribute('aria-label')} ${e.getAttribute('title')}`).join(' ')}`;
    await act(async () => void (await new Promise((done) => setTimeout(done, 400))));
    expect(seen()).not.toMatch(/96\.00|104\.00|52\.0/);
    // They are there once the engine has said so: the look above saw a page, not a wait.
    await act(async () => tell());
    await waitFor(() => expect(seen()).toMatch(/96\.00|52\.0/));
    page.unmount();
  });

  it('a line without a cost: a share where there is one, else unknown, never what is left of the others', async () => {
    const { item } = book.run('create_item', { name: 'Kabel', sku: 'K-TEIL', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'not_stocked' }) as { item: { id: string } };
    const sell = (unitPriceMinor: number) => {
      const { document: sold } = book.run('create_document', { type: 'invoice', contactId: book.customers[0], issueDate: '2026-12-10', dueDate: '2026-12-31', lines: [{ itemId: item.id, description: 'Kabel', quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' }] }) as { document: { id: string } };
      book.run('issue_invoice', { invoiceId: sold.id });
      return sold.id;
    };
    const sales = async (words: RegExp) => {
      const page = open(`/items/${item.id}`);
      const table = await screen.findByRole('table', { name: 'Verkauf im Zeitraum' });
      await waitFor(() => expect(table.textContent).toMatch(words));
      page.unmount();
    };
    sell(50000);
    book.run('update_item', { itemId: item.id, patch: { costPriceMinor: 4000 } });
    const second = sell(10000);
    await sales(/Marge\s*60\.0 %/);
    const credit = book.run('create_credit_note', { fromInvoiceId: second, mode: 'partial', amountMinor: 10000 }) as { document?: { id: string }; creditNote?: { id: string } };
    book.run('issue_credit_note', { creditNoteId: (credit.document ?? credit.creditNote)!.id });
    await sales(/CHF\s?500\.00.*Marge\s*unbekannt/);
  });

  it('says the places once, names a customer group as one, and marks a price that ran out', async () => {
    open(cable());
    expect(await screen.findByText('Segment handwerk')).toBeInTheDocument();
    expect(await screen.findByText('Preis abgelaufen')).toHaveClass('ibx-warn');
    await screen.findByRole('columnheader', { name: 'Ort' });
    expect(screen.queryByText(/Chur 32 ·/)).toBeNull();
  });
});

describe('a value that is not known', () => {
  it('is never shown as empty: nothing while it is read, and said when the read failed', async () => {
    let answer = () => undefined as void;
    const wait = new Promise<void>((go) => (answer = go));
    between = (action) => {
      if (action === 'item_resolve') return wait;
      if (action === 'item_site_list') return { status: 500, body: { ok: false, error: 'internal', retryable: true } } as unknown as RestResponse;
      return undefined;
    };
    open(cable());
    const cell = async (label: string) => (await screen.findByText(label, { selector: '.wsp-field__label' })).closest('.wsp-field') as HTMLElement;
    await waitFor(async () => expect(await cell('Stammplatz')).toHaveTextContent('nicht geladen'));
    expect((await cell('Hauptlieferant')).textContent).not.toContain('–');
    answer();
    expect(await screen.findByRole('button', { name: 'Hauptlieferant: Muster Kabel AG' })).toBeInTheDocument();
  });
});

describe('a value is changed in place', () => {
  it('stores one field, shows it, and takes it back with one click', async () => {
    const user = userEvent.setup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: /^Listenpreis: / }));
    const field = screen.getByRole('textbox', { name: 'Listenpreis' });
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, '1.65{Enter}');
    expect(await screen.findByRole('button', { name: 'Listenpreis: CHF 1.65 je m' })).toBeInTheDocument();
    await waitFor(() => expect(stored(book.items.cable).defaultUnitPriceMinor).toBe(165));
    expect(writes('update_item').at(-1)!.input.patch).toEqual({ defaultUnitPriceMinor: 165 });
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(stored(book.items.cable).defaultUnitPriceMinor).toBe(150));
    expect(screen.getByRole('button', { name: 'Listenpreis: CHF 1.50 je m' })).toBeInTheDocument();
  });

  it('stores nothing for Escape, for an unchanged value and for a value that is none', async () => {
    const user = userEvent.setup();
    open(cable());
    const start = async () => {
      await user.click(await screen.findByRole('button', { name: /^Listenpreis: / }));
      return screen.getByRole('textbox', { name: 'Listenpreis' });
    };
    await user.type(await start(), '9{Escape}');
    await start();
    await user.keyboard('{Enter}');
    const field = await start();
    await user.clear(field);
    await user.type(field, 'viel{Enter}');
    expect(field).toHaveAccessibleDescription(/gültigen Preis/);
    await user.tab();
    expect(await screen.findByRole('button', { name: 'Listenpreis: CHF 1.50 je m' })).toBeInTheDocument();
    expect(screen.getByText(/gültigen Preis/)).toBeInTheDocument();
    expect(writes('update_item')).toHaveLength(0);
  });

  it('puts back what the engine refuses, with its reason beside the field and what was typed in it', async () => {
    const user = userEvent.setup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: 'Artikelnummer: K-3150' }));
    await user.clear(screen.getByRole('textbox', { name: 'Artikelnummer' }));
    await user.keyboard('K-3250{Enter}');
    const field = await screen.findByRole('textbox', { name: 'Artikelnummer' });
    expect(field).toHaveValue('K-3250');
    expect(field).toHaveAccessibleDescription('Diese Artikelnummer ist bereits vergeben.');
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: 'Artikelnummer: K-3150' })).toBeInTheDocument();
    expect(stored(book.items.cable).sku).toBe('K-3150');
  });

  it('opens a choice at once and stores the pick', async () => {
    const user = userEvent.setup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: /^Kategorie: / }));
    await user.click(await screen.findByRole('option', { name: 'Installationsmaterial' }));
    expect(await screen.findByRole('button', { name: 'Kategorie: Installationsmaterial' })).toBeInTheDocument();
    await waitFor(() => expect(writes('update_item')).toHaveLength(1));
    expect((book.run('item_categories_list') as { categories: { id: string; name: string }[] }).categories.find((c) => c.id === stored(book.items.cable).categoryId)?.name).toBe('Installationsmaterial');
  });

  it('keeps the stock of an item that becomes a service from being lost: the engine refuses, the page says why', async () => {
    const user = userEvent.setup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: 'Ware oder Dienstleistung: Ware' }));
    await user.click(await screen.findByRole('option', { name: 'Dienstleistung' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(stored(book.items.cable)).toMatchObject({ kind: 'product', stockType: 'stocked' });
    expect(screen.getByRole('button', { name: 'Ware oder Dienstleistung: Ware' })).toBeInTheDocument();
  });
});

describe('a main unit that something counts in', () => {
  it('stays, and the page says why beside it', async () => {
    const user = userEvent.setup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: /^Haupteinheit: / }));
    await user.click(await screen.findByRole('option', { name: 'Stück' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Die Haupteinheit lässt sich nicht ändern');
    expect(screen.getByRole('button', { name: 'Haupteinheit: Meter' })).toBeInTheDocument();
    expect(stored(book.items.cable).unit).toBe('m');
  });
});

describe('a main unit nothing counts in', () => {
  it('changes, and one step back returns it', async () => {
    const user = userEvent.setup();
    const was = stored(book.items.draft).unit;
    open(`/items/${book.items.draft}`);
    await user.click(await screen.findByRole('button', { name: /^Haupteinheit/ }));
    await user.click(await screen.findByRole('option', { name: 'Stück' }));
    await waitFor(() => expect(stored(book.items.draft).unit).not.toBe(was));
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(stored(book.items.draft).unit).toBe(was));
  });
});

describe('the caret', () => {
  it('stays in the next field when it was opened before the last one gave the caret back', async () => {
    open(cable());
    fireEvent.click(await screen.findByRole('button', { name: /^Listenpreis: / }));
    const price = screen.getByRole('textbox', { name: 'Listenpreis' });
    fireEvent.change(price, { target: { value: '1.60' } });
    // Both in one frame: Enter in the price, then the name opened.
    fireEvent.keyDown(price, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: /^Name: / }));
    await act(() => new Promise<void>((go) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => go()))));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
    await waitFor(() => expect(stored(book.items.cable).defaultUnitPriceMinor).toBe(160));
  });
});

describe('the arrangement is kept by the engine', () => {
  it('stores a pinned field, a hidden card and a tab, and a new page starts with them', async () => {
    const user = userEvent.setup();
    const { unmount } = open(`${cable()}?tab=stammdaten`);
    const row = (await screen.findByRole('button', { name: /^Interne Notiz: / })).closest('.ipage-sheet__row') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'Auf die erste Seite' }));
    await waitFor(() => expect(JSON.stringify(arrangement())).toContain('base.note'));

    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await user.click(await screen.findByRole('button', { name: 'Grösse und Platz: Verkauf' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Ausblenden' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Verkauf' })).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Register ordnen' }));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'Kosten' }));
    await waitFor(() => expect(JSON.stringify(arrangement())).toContain('kosten'));
    await waitFor(() => expect(writes('prefs_set').every((c) => c.body.ok === true)).toBe(true));

    // Another browser of the same person: nothing of the first is left, only what the engine kept.
    unmount();
    open(cable());
    expect(await screen.findByRole('button', { name: /^Interne Notiz: / })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Verkauf' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Kosten' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Verkauf' })).toBeInTheDocument();
  });

  it('takes back a value and the arrangement with the same key, the last one first', async () => {
    const user = userEvent.setup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: 'Grösse und Platz: Kosten' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Ausblenden' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Kosten' })).toBeNull());
    const category = stored(book.items.cable).categoryId;
    await user.click(screen.getByRole('button', { name: /^Kategorie: / }));
    await user.click(await screen.findByRole('option', { name: 'Installationsmaterial' }));
    await waitFor(() => expect(stored(book.items.cable).categoryId).not.toBe(category));
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(stored(book.items.cable).categoryId).toBe(category));
    expect(screen.queryByRole('group', { name: 'Kosten' })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(await screen.findByRole('group', { name: 'Kosten' })).toBeInTheDocument();
    await waitFor(() => expect(JSON.stringify(arrangement())).not.toContain('"off"'));
  });
});

describe('a new item', () => {
  it('is stored once as a draft with its name, and what was typed before goes with it', async () => {
    const user = userEvent.setup();
    open('/items/new');
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await waitFor(() => expect(name).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Listenpreis' }));
    await user.keyboard('4.20{Enter}');
    expect(writes('create_item')).toHaveLength(0);
    // The next field is opened while the engine still answers: nothing of it is lost, and there is one item.
    let answer = () => undefined as void;
    const wait = new Promise<void>((go) => (answer = go));
    between = (action) => (action === 'create_item' ? wait : undefined);
    await user.click(screen.getByRole('button', { name: 'Name' }));
    await user.keyboard('Kabelbinder 200 mm{Enter}');
    await user.click(screen.getByRole('button', { name: 'Artikelnummer' }));
    await user.keyboard('B-200{Enter}');
    answer();
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/items\/(?!new)/));
    const id = screen.getByTestId('where').textContent!.slice('/items/'.length);
    await waitFor(() => expect(stored(id)).toMatchObject({ name: 'Kabelbinder 200 mm', sku: 'B-200', status: 'draft', defaultUnitPriceMinor: 420 }));
    expect(writes('create_item')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Artikelnummer: B-200' })).toBeInTheDocument();
  });

  it('US-D00.71: shows the number the engine will give it, sends none, and a required number then keeps nothing a draft', async () => {
    const user = userEvent.setup();
    book.run('settings_set', { key: 'items.number.auto', value: 'on' });
    book.run('settings_set', { key: 'items.number.ranges', value: 'service=D-####@42,*=####@900' });
    book.run('forms_set', { entityKind: 'item', layout: { required: ['sku'], prefill: { status: 'active' } }, idempotencyKey: 'n1' });
    open('/items/new');
    await screen.findByRole('textbox', { name: 'Name' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Artikelnummer' })).toHaveTextContent('0900'));
    await user.click(screen.getByRole('button', { name: 'Ware oder Dienstleistung' }));
    await user.click(await screen.findByRole('option', { name: 'Dienstleistung' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Artikelnummer' })).toHaveTextContent('D-0042'));
    expect(screen.getByRole('button', { name: 'Artikelnummer' })).toHaveAccessibleDescription('Leer gelassen erhält der Artikel D-0042.');
    await user.click(screen.getByRole('button', { name: 'Name' }));
    await user.keyboard('Beratung vor Ort{Enter}');
    await waitFor(() => expect(writes('create_item')).toHaveLength(1));
    expect(writes('create_item')[0]!.input).not.toHaveProperty('sku');
    expect((writes('create_item')[0]!.body as { item: Row }).item).toMatchObject({ sku: 'D-0042', status: 'active' });
    expect(await screen.findByRole('button', { name: 'Artikelnummer: D-0042' })).toBeInTheDocument();
  });

  it('as a variant takes the values of its parent', async () => {
    const user = userEvent.setup();
    open(`/items/new?variantOf=${book.items.box}`);
    await screen.findByRole('textbox', { name: 'Name' });
    expect(screen.getByRole('button', { name: 'Listenpreis: CHF 4.20 je Stück' })).toBeInTheDocument();
    await user.keyboard('Abzweigdose 80 mm, grau{Enter}');
    await waitFor(() => expect(writes('create_item')).toHaveLength(1));
    expect((writes('create_item')[0]!.body as { item: Row }).item).toMatchObject({ variantOfId: book.items.box, defaultUnitPriceMinor: 420, unit: 'piece', status: 'draft' });
  });
});

describe.each(['workspace', 'classic'])('stored, loaded, opened: the page as «%s»', (layout) => {
  beforeEach(() => void book.run('prefs_set', { key: 'items.page_layout', value: layout }));
  const missing = 'Diesen Artikel gibt es nicht oder nicht mehr.';
  const watch = () => {
    const seen: string[] = [];
    const eye = new MutationObserver(() => seen.push(document.body.textContent ?? ''));
    eye.observe(document.body, { childList: true, subtree: true });
    return seen;
  };

  it('opens the item it just stored', async () => {
    const user = userEvent.setup();
    const seen = watch();
    open('/items/new');
    if (layout === 'classic') {
      await user.type(await screen.findByRole('textbox', { name: /^Bezeichnung/ }), 'Klemme 5-polig');
      await user.type(screen.getByRole('textbox', { name: /^Verkaufspreis/ }), '0.60');
      await user.click(screen.getByRole('button', { name: 'Speichern' }));
    } else await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Klemme 5-polig{Enter}');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/items\/(?!new)/));
    expect(await screen.findByRole('heading', { level: 1, name: /Klemme 5-polig/ })).toBeInTheDocument();
    expect(seen.some((text) => text.includes('nicht gefunden') || text.includes(missing))).toBe(false);
  });

  it('opens an item made elsewhere while the page stood open, and says so only when there is none', async () => {
    open(cable());
    await screen.findByRole('heading', { level: 1, name: /Kabel 3 × 1.5/ });
    const { item } = book.run('create_item', { name: 'Klemme 3-polig', defaultUnitPriceMinor: 50, idempotencyKey: 'k3' }) as { item: { id: string } };
    const seen = watch();
    act(() => go(`/items/${item.id}`));
    expect(await screen.findByRole('heading', { level: 1, name: /Klemme 3-polig/ })).toBeInTheDocument();
    expect(seen.some((text) => text.includes(missing))).toBe(false);
    act(() => go('/items/item_gibt_es_nicht'));
    expect(await screen.findByText(missing)).toBeInTheDocument();
  });
});

describe('acts, rights and the company', () => {
  it('archives and brings back with one click, and deletes only after asking', async () => {
    const user = userEvent.setup();
    open(`/items/${book.items.draft}`);
    const menu = async (name: string) => {
      await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
      await user.click(await screen.findByRole('menuitem', { name }));
    };
    await menu('Archivieren');
    await waitFor(() => expect(stored(book.items.draft).archived).toBe(true));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(stored(book.items.draft).archived).toBe(false));
    await menu('Löschen');
    await user.click(await screen.findByRole('button', { name: 'Endgültig löschen' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/items$/));
    expect((book.rest('get_item', { workspaceId: book.workspaceId, itemId: book.items.draft }).body as Row).ok).toBe(false);
  });

  it('shows no cost to a person without the right to them, not even for a moment', async () => {
    const seen: string[] = [];
    const asked: string[] = [];
    between = (action, input) => {
      asked.push(action);
      if (action !== 'whoami') return undefined;
      const res = book.rest(action, input);
      const can = (res.body as { capabilities: string[] }).capabilities.filter((c) => c !== 'read_books');
      return { ...res, body: { ...res.body, capabilities: can } } as unknown as RestResponse;
    };
    const watch = new MutationObserver(() => seen.push(document.body.textContent ?? ''));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    open(cable());
    expect((await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table')).textContent).toContain('Hauptlieferant');
    await waitFor(() => expect(box('Verkauf')).toHaveTextContent('CHF 660.00'));
    watch.disconnect();
    expect(screen.queryByRole('group', { name: 'Kosten' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Kosten' })).toBeNull();
    // Not hidden after the fact: a purchase price is never asked for.
    expect(asked).not.toContain('supplier_price_list');
    expect(seen.some((text) => /0\.84|0\.80|46\.7|92\.00|Marge/.test(text))).toBe(false);
  });

  it('is only text without the right to master data', async () => {
    between = readOnly;
    open(cable());
    expect(await screen.findByText('K-3150', { selector: '.ip__text' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Artikelnummer/ })).toBeNull());
    // The lock says why, on hover and focus.
    expect(screen.getByRole('img', { name: 'Du kannst diesen Artikel lesen, aber nicht ändern' })).toHaveAttribute('tabindex', '0');
  });

  it('follows the company: its start for the page, until the person chooses', async () => {
    book.run('settings_set', { key: 'items.page_layout_default', value: 'classic' });
    const { unmount } = open(cable());
    expect(await screen.findByRole('navigation', { name: 'Artikel-Navigation' })).toBeInTheDocument();
    unmount();
    book.run('prefs_set', { key: 'items.page_layout', value: 'workspace' });
    open(cable());
    expect(await screen.findByRole('tab', { name: 'Stammdaten' })).toBeInTheDocument();
  });

  it('keeps the list of the item search open when a long text scrolls inside its field', async () => {
    open(cable());
    const field = await screen.findByRole('combobox', { name: 'Artikel suchen' });
    await userEvent.type(field, 'Kabel');
    expect(await screen.findAllByRole('option')).not.toHaveLength(0);
    // A browser fires this on the field itself once the text is wider than it.
    fireEvent.scroll(field);
    expect(screen.getAllByRole('option')).not.toHaveLength(0);
  });

  it('steps through the list the person came from, in the order it had', async () => {
    const user = userEvent.setup();
    const { cable, ...others } = book.items;
    const [first, last] = Object.values(others) as [string, string];
    tellListed(book.workspaceId, [first, cable, last]);
    open(`/items/${cable}`);
    await user.click(await screen.findByRole('button', { name: 'Nächster Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/items/${last}`));
    await user.click(await screen.findByRole('button', { name: 'Vorheriger Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/items/${cable}`));
    await user.click(await screen.findByRole('button', { name: 'Vorheriger Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/items/${first}`));
    tellListed(book.workspaceId, []);
  });

  it('or through all items, when the person set it so (`items.page_walk`)', async () => {
    const user = userEvent.setup();
    const { cable, ...others } = book.items;
    const [first, last] = Object.values(others) as [string, string];
    book.run('prefs_set', { key: 'items.page_walk', value: 'all' });
    tellListed(book.workspaceId, [last, cable, first]);
    open(`/items/${cable}`);
    await user.click(await screen.findByRole('button', { name: 'Nächster Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).not.toHaveTextContent(book.items.cable));
    expect(screen.getByTestId('where')).not.toHaveTextContent(`/items/${first}`);
    tellListed(book.workspaceId, []);
  });

  it('steps to the next item on the same tab, and finds one by its number', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    await user.click(await screen.findByRole('button', { name: 'Nächster Artikel' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/\?tab=preise$/));
    expect(screen.getByTestId('where')).not.toHaveTextContent(book.items.cable);
    await user.type(screen.getByRole('combobox', { name: 'Artikel suchen' }), 'K-31{Enter}');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`${cable()}?tab=preise`));
  });
});

describe('what only some items or some companies have', () => {
  const sheet = async (id: string) => {
    open(`/items/${id}?tab=stammdaten`);
    await screen.findByRole('heading', { level: 2, name: 'Einordnung' });
  };

  it('lists the variants of an item with a way to each, and the parent on a variant', async () => {
    const { item } = book.run('create_item', { name: 'Abzweigdose 80 mm, grau', sku: 'D-0099', defaultUnitPriceMinor: 420, variantOfId: book.items.box, idempotencyKey: 'v1' }) as { item: { id: string } };
    await sheet(book.items.box);
    const table = screen.getByRole('table', { name: 'Varianten' });
    expect(within(table).getByRole('row', { name: /D-0099/ })).toHaveTextContent('CHF 4.20');
    expect(within(table).getByRole('link', { name: 'Abzweigdose 80 mm, grau' })).toHaveAttribute('href', `/items/${item.id}?tab=stammdaten`);
    cleanup();
    await sheet(item.id);
    expect(within(screen.getByRole('table', { name: 'Varianten' })).getByRole('link', { name: 'Abzweigdose 80 mm' })).toBeInTheDocument();
  });

  it('leads an item as a set, and shows what a set holds', async () => {
    const user = userEvent.setup();
    open(`/items/${book.items.service}`);
    await screen.findByRole('group', { name: 'Preise' });
    await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Als Set führen' }));
    expect(await screen.findByTestId('item-set')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('tab=stammdaten');
    cleanup();
    book.run('item_components_set', { itemId: book.items.service, components: [{ itemId: book.items.box, quantityMilli: 2000 }] });
    await sheet(book.items.service);
    expect(within(await screen.findByTestId('item-set')).getByText('Abzweigdose 80 mm')).toBeInTheDocument();
  });

  it('shows the company\'s own fields', async () => {
    book.run('define_field', { entityKind: 'item', key: 'farbe', labelI18n: { 'de-CH': 'Farbe', en: 'Colour' }, type: 'text', idempotencyKey: 'f1' });
    book.run('set_field_value', { entityKind: 'item', entityId: book.items.cable, fieldKey: 'farbe', value: 'grau', idempotencyKey: 'f2' });
    await sheet(book.items.cable);
    expect((await screen.findByText('Farbe')).closest('.ipage-sheet__row')).toHaveTextContent('Farbegrau');
  });

  it('offers the margin scheme where the company uses it', async () => {
    book.run('settings_set', { key: 'purchasing.margin_scheme', value: true });
    open(`${cable()}?tab=einkauf`);
    expect(await screen.findByTestId('item-margin-scheme')).toBeInTheDocument();
  });

  it('keeps a group the company hid off every part of the page, and one the person hid as well', async () => {
    book.run('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'h1' });
    book.run('prefs_set', { key: 'forms.hidden_groups', value: { item: ['purchase'] } });
    open(cable());
    await screen.findByRole('group', { name: 'Preise' });
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Einkauf' })).toBeNull());
    for (const name of ['Lager', 'Planung', 'Kosten']) expect(screen.queryByRole('tab', { name })).toBeNull();
    for (const name of ['Lager', 'Einkauf', 'Kosten']) expect(screen.queryByRole('group', { name })).toBeNull();
    expect(screen.queryByText('Stammplatz')).toBeNull();
    expect(screen.queryByText('Hauptlieferant')).toBeNull();
  });

  it('keeps a draft from becoming active, and an active item from losing, what the company requires', async () => {
    const user = userEvent.setup();
    book.run('forms_set', { entityKind: 'item', layout: { required: ['sku'] }, idempotencyKey: 'r1' });
    open(`/items/${book.items.draft}`);
    await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Aktivieren' }));
    expect(await screen.findByText(/Artikelnummer/, { selector: '.ip-done *' })).toBeInTheDocument();
    expect(stored(book.items.draft).status).toBe('draft');
    cleanup();
    open(cable());
    await user.click(await screen.findByRole('button', { name: 'Artikelnummer: K-3150' }));
    await user.clear(screen.getByRole('textbox', { name: 'Artikelnummer' }));
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(stored(book.items.cable).sku).toBe('K-3150');
  });

  it('shows who changed one field on the field itself, in the money of that day, and puts a value back', async () => {
    const user = userEvent.setup();
    const change = (patch: Row) => book.run('update_item', { itemId: book.items.cable, patch });
    change({ defaultUnitPriceMinor: 160 });
    change({ currency: 'EUR' });
    change({ defaultUnitPriceMinor: 170, note: 'Rolle zu 100 m' });
    open(`${cable()}?tab=stammdaten`);
    const row = (await screen.findByText('Listenpreis', { selector: '.ipage-sheet__label' })).parentElement!;
    await user.click(within(row).getByRole('button', { name: 'Änderungen' }));
    const panel = await screen.findByRole('complementary', { name: 'Änderungen' });
    // The first price stood in francs, the last one in euros; the currency's own change is not listed here.
    await waitFor(() => expect(panel).toHaveTextContent(/EUR 1\.60 → EUR 1\.70/));
    expect(panel).toHaveTextContent(/CHF 1\.50 → CHF 1\.60/);
    // Its name stands in the panel's head, not on every line.
    expect(panel).not.toHaveTextContent(/Listenpreis: \S+ 1\.\d0 →/);
    expect(panel).not.toHaveTextContent('Währung');
    // The field it is about is marked beside it.
    expect(document.querySelector('.ipage-sheet__row.is-open')).toHaveTextContent('Listenpreis');
    expect(panel).not.toHaveTextContent('Rolle zu 100 m');
    await user.click(within(panel).getAllByRole('button', { name: 'Zurücksetzen' })[0]!);
    await waitFor(() => expect(stored(book.items.cable).defaultUnitPriceMinor).toBe(160));
    await waitFor(() => expect(within(row).getByRole('button', { name: /^Listenpreis: EUR 1\.60/ })).toBeInTheDocument());
    // The whole item from the menu, in the place of the field's.
    await user.click(screen.getByRole('button', { name: /^Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Änderungen' }));
    await waitFor(() => expect(screen.getByRole('complementary', { name: 'Änderungen' })).toHaveTextContent(/Listenpreis: EUR 1\.70 → EUR 1\.60/));
    expect(screen.getByRole('complementary', { name: 'Änderungen' })).toHaveTextContent('Rolle zu 100 m');
    expect(screen.getAllByRole('complementary', { name: 'Änderungen' })).toHaveLength(1);
  });

  it('names the currency of the book, not of the page, when the item changed elsewhere meanwhile', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=stammdaten`);
    const row = (await screen.findByText('Listenpreis', { selector: '.ipage-sheet__label' })).parentElement!;
    // Another window, or an agent, while this page stands open.
    book.run('update_item', { itemId: book.items.cable, patch: { currency: 'EUR', defaultUnitPriceMinor: 160 } });
    await user.click(within(row).getByRole('button', { name: 'Änderungen' }));
    const panel = await screen.findByRole('complementary', { name: 'Änderungen' });
    await waitFor(() => expect(panel).toHaveTextContent(/CHF 1\.50 → EUR 1\.60/));
    // And once more while the list stands open: the question names what the yes would leave.
    book.run('update_item', { itemId: book.items.cable, patch: { currency: 'USD' } });
    await user.click(within(panel).getByRole('button', { name: 'Zurücksetzen' }));
    expect(await screen.findByText(/Listenpreis von USD\s1\.60 trotzdem auf USD\s1\.50/)).toBeInTheDocument();
    expect(stored(book.items.cable).defaultUnitPriceMinor).toBe(160);
  });

  it('keeps a cost in the currency of the company, whatever the item is sold in, and compares no francs with euros', async () => {
    const user = userEvent.setup();
    const label = (text: string) => screen.findByText(text, { selector: '.ipage-sheet__label' }).then((x) => x.parentElement!);
    pinned('own.margin');
    const first = open(cable());
    const margin = await screen.findByRole('button', { name: /^Marge: / });
    await waitFor(() => expect(margin).toHaveTextContent('46.7 %'));
    first.unmount();
    book.run('update_item', { itemId: book.items.cable, patch: { currency: 'EUR', costPriceMinor: 90 } });
    const second = open(cable());
    await waitFor(() => expect(within(box('Preise')).getByText('Alle')).toBeInTheDocument());
    // The other prices are in francs, as the cost is.
    expect(within(box('Preise')).getByText('Alle').closest('tr')!.textContent).toBe('Alle1.50–');
    expect(screen.getByRole('region', { name: 'Kabel 3 × 1.5' })).toHaveTextContent('Marge');
    expect(screen.getByRole('region', { name: 'Kabel 3 × 1.5' }).textContent).not.toContain('%');
    second.unmount();
    open(`${cable()}?tab=stammdaten`);
    const row = await label('Einstandspreis');
    expect(row).toHaveTextContent(/CHF\s0\.90/);
    await user.click(within(row).getByRole('button', { name: 'Änderungen' }));
    await waitFor(() => expect(screen.getByRole('complementary', { name: 'Änderungen' })).toHaveTextContent(/CHF\s0\.80 → CHF\s0\.90/));
  });

  describe('list price and margin say what the box «Preise» says', () => {
    const make = (more: Row) => (book.run('create_item', { name: 'Kabel Probe', defaultUnitPriceMinor: 150, costPriceMinor: 80, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'stocked', ...more }) as { item: { id: string } }).item.id;
    const field = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}: `) });
    const all = () => within(box('Preise')).getByText('Alle').closest('tr')!.textContent;
    it.each<[string, () => string, string, string]>([
      ['a price per Bund of 25 m', () => {
        const id = make({ defaultUnitPriceMinor: 3750 });
        book.run('item_unit_set', { itemId: id, unit: 'Bund', num: 25, den: 1 });
        book.run('update_item', { itemId: id, patch: { unitPrice: 'Bund' } });
        return id;
      }, 'CHF 37.50 je Bund', '1.5046.7 %'],
      ['the same while the company keeps one unit', () => {
        const id = make({ defaultUnitPriceMinor: 160 });
        book.run('item_unit_set', { itemId: id, unit: 'Bund', num: 25, den: 1 });
        book.run('update_item', { itemId: id, patch: { unitPrice: 'Bund' } });
        book.run('settings_set', { key: 'items.units', value: 'off' });
        return id;
      }, 'CHF 1.60 je m', '1.6050.0 %'],
      ['goods that cost more than what is typed', () => {
        const id = make({});
        book.run('stock_move', { itemId: id, reason: 'receipt', locationId: (book.run('location_list', {}) as { locations: { id: string }[] }).locations[0]!.id, qty: 10, unitCostMinor: 120, movedAt: '2026-12-01' });
        return id;
      }, 'CHF 1.50 je m', '1.5020.0 %'],
      ['a set priced as the sum of its parts', () => {
        const part = make({ name: 'Teil', defaultUnitPriceMinor: 1000, stockType: 'not_stocked' });
        const id = make({ defaultUnitPriceMinor: 9900, costPriceMinor: 700, stockType: 'not_stocked' });
        book.run('item_components_set', { itemId: id, components: [{ itemId: part, quantityMilli: 2000 }] });
        book.run('settings_set', { key: 'items.price.kit_mode', value: 'sum' });
        return id;
      }, 'CHF 99.00 je m', '20.0065.0 %'],
    ])('%s', async (_, build, price, row) => {
      const id = build();
      pinned('own.margin');
      open(`/items/${id}`);
      await waitFor(async () => expect((await field('Listenpreis')).textContent!.replaceAll('\u00a0', ' ')).toContain(price));
      await waitFor(() => expect(all()!.replaceAll('\u00a0', ' ')).toBe(`Alle${row}`));
      expect((await field('Marge')).textContent!.replaceAll('\u00a0', ' ')).toContain(row.slice(row.indexOf('.') + 3));
    });

    it('a new price: the margin follows it, and the old one never stands beside it', async () => {
      const user = userEvent.setup();
      const id = make({ stockType: 'not_stocked' });
      pinned('own.margin');
      open(`/items/${id}`);
      await waitFor(async () => expect(await field('Marge')).toHaveTextContent('46.7 %'));
      let go = () => undefined as void;
      between = (action) => (action === 'update_item' ? new Promise<void>((done) => (go = done)) : undefined);
      await user.click(await field('Listenpreis'));
      const input = await screen.findByRole('textbox', { name: 'Listenpreis' });
      await user.clear(input);
      await user.type(input, '1.60{Enter}');
      await waitFor(async () => expect(await field('Listenpreis')).toHaveTextContent('1.60'));
      expect(screen.queryByText(/46\.7 %/)).toBeNull();
      // Stored, and the engine has not said the new price yet: still nothing.
      const store = go;
      between = (action) => (action === 'price_sheet' ? new Promise<void>((done) => (go = done)) : undefined);
      store();
      await waitFor(() => expect(go).not.toBe(store));
      expect(screen.queryByText(/46\.7 %/)).toBeNull();
      go();
      await waitFor(async () => expect(await field('Marge')).toHaveTextContent('50.0 %'));
      expect(all()).toContain('1.60');
    });

    const perBund = () => {
      const id = make({ defaultUnitPriceMinor: 3750 });
      book.run('item_unit_set', { itemId: id, unit: 'Bund', num: 25, den: 1 });
      book.run('update_item', { itemId: id, patch: { unitPrice: 'Bund', creditPriceMinor: 3000, priceGroup: 'A' } });
      return id;
    };
    const plain = (el: Element | null) => (el?.textContent ?? '').replaceAll('\u00a0', ' ');
    const goodsIn = (id: string, unitCostMinor: number, movedAt: string) => book.run('stock_move', { itemId: id, reason: 'receipt', locationId: (book.run('location_list', {}) as { locations: { id: string }[] }).locations[0]!.id, qty: 10, unitCostMinor, movedAt });

    it('a new variant says the unit its price will be for, and that is what is stored', async () => {
      const user = userEvent.setup();
      open(`/items/new?variantOf=${perBund()}`);
      await screen.findByRole('textbox', { name: 'Name' });
      await waitFor(async () => expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je m'));
      await user.keyboard('Kabel Probe, blau{Enter}');
      await waitFor(() => expect(writes('create_item')).toHaveLength(1));
      expect((writes('create_item')[0]!.body as { item: Row }).item).not.toHaveProperty('unitPrice');
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle37.50'));
      expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je m');
    });

    it('a new variant shows of its parent only what it will hold', async () => {
      const parent = perBund();
      book.run('update_item', { itemId: parent, patch: { description: 'Halogenfrei', expenseAccountId: null } });
      const made = (book.run('create_item', { name: 'Probe', variantOfId: parent, defaultUnitPriceMinor: 3750, currency: 'CHF' }) as { item: Row }).item;
      const { result } = hook('new', () => useItemRecord(book.workspaceId, 'new', parent));
      await waitFor(() => expect(result.current.at).toBe('ready'));
      const own = new Set(['id', 'name', 'sku', 'status', 'createdAt', 'note', 'saleBlockReason']);
      const shown = Object.entries(result.current.item!).filter(([k, v]) => !own.has(k) && v !== undefined);
      expect(shown.length).toBeGreaterThan(10);
      expect(Object.fromEntries(shown)).toMatchObject({ costPriceMinor: 80, defaultUnitPriceMinor: 3750 });
      for (const [k, v] of shown) expect([k, made[k] ?? null]).toEqual([k, v ?? null]);
    });

    it('a setting changed elsewhere while the page is open: price, unit and margin follow it, both ways', async () => {
      pinned('own.margin');
      open(`/items/${perBund()}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      const turn = (key: string, value: unknown) => {
        book.run('settings_set', { key, value });
        act(() => announceChange({ kind: 'settings', workspaceId: book.workspaceId, origin: 'elsewhere' }));
      };
      turn('items.units', 'off');
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle37.5097.9 %'));
      await waitFor(async () => expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je m'));
      expect(await field('Marge')).toHaveTextContent('97.9 %');
      turn('items.units', 'on');
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      await waitFor(async () => expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je Bund'));
      expect(await field('Marge')).toHaveTextContent('46.7 %');
    });

    it('the way a set is priced, changed elsewhere, is followed as well', async () => {
      const part = make({ name: 'Teil', defaultUnitPriceMinor: 1000, stockType: 'not_stocked' });
      const id = make({ defaultUnitPriceMinor: 9900, costPriceMinor: 700, stockType: 'not_stocked' });
      book.run('item_components_set', { itemId: id, components: [{ itemId: part, quantityMilli: 2000 }] });
      pinned('own.margin');
      open(`/items/${id}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle99.0092.9 %'));
      book.run('settings_set', { key: 'items.price.kit_mode', value: 'sum' });
      act(() => announceChange({ kind: 'settings', workspaceId: book.workspaceId, origin: 'elsewhere' }));
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle20.0065.0 %'));
      expect(await field('Marge')).toHaveTextContent('65.0 %');
    });

    it('the item and any setting changed elsewhere: record, price and cost move together', async () => {
      const id = make({ stockType: 'not_stocked' });
      pinned('own.margin');
      open(`/items/${id}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      book.run('update_item', { itemId: id, patch: { defaultUnitPriceMinor: 160, costPriceMinor: 100 } });
      act(() => announceChange({ kind: 'settings', workspaceId: book.workspaceId, origin: 'elsewhere' }));
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.6037.5 %'));
      expect(await field('Listenpreis')).toHaveTextContent('1.60');
      expect(await field('Marge')).toHaveTextContent('37.5 %');
    });

    it('another item, changed elsewhere since the page was opened: its record is read with its price and cost', async () => {
      const first = make({ stockType: 'not_stocked' });
      const id = make({ name: 'Kabel Zwei', stockType: 'not_stocked' });
      pinned('own.margin');
      open(`/items/${first}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      book.run('update_item', { itemId: id, patch: { defaultUnitPriceMinor: 160, costPriceMinor: 100 } });
      act(() => go(`/items/${id}`));
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.6037.5 %'));
      expect(await field('Listenpreis')).toHaveTextContent('1.60');
      expect(await field('Marge')).toHaveTextContent('37.5 %');
    });

    it('its parts stored: no sum of the old ones stands until the engine has said the new one', async () => {
      const user = userEvent.setup();
      const part = make({ name: 'Teil', defaultUnitPriceMinor: 1000, stockType: 'not_stocked' });
      const id = make({ defaultUnitPriceMinor: 9900, costPriceMinor: 700, stockType: 'not_stocked' });
      book.run('item_components_set', { itemId: id, components: [{ itemId: part, quantityMilli: 2000 }] });
      book.run('settings_set', { key: 'items.price.kit_mode', value: 'sum' });
      pinned('own.margin');
      open(`/items/${id}?tab=stammdaten`);
      const many = await screen.findByRole('textbox', { name: 'Menge von Teil' });
      await waitFor(() => expect(writes('price_sheet').length).toBeGreaterThan(0));
      let go = () => undefined as void;
      between = (action) => (action === 'get_item' ? new Promise<void>((done) => (go = done)) : undefined);
      await user.clear(many);
      await user.type(many, '3');
      await user.click(within(screen.getByTestId('item-set')).getByRole('button', { name: /speichern/i }));
      await waitFor(() => expect(writes('item_components_set')).toHaveLength(1));
      await user.click(screen.getByRole('tab', { name: 'Artikel' }));
      expect(screen.queryByText(/20\.00|65\.0/)).toBeNull();
      between = null;
      go();
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle30.0076.7 %'));
      expect(await field('Marge')).toHaveTextContent('76.7 %');
    });

    it('a price stored while the record is read again wins over that answer', async () => {
      const id = make({ stockType: 'not_stocked' });
      const { result } = hook(id, () => useFigures(id));
      const price = () => [result.current.record.item?.defaultUnitPriceMinor, result.current.facts.unitPrice];
      await waitFor(() => expect(price()).toEqual([150, { at: 'ok', value: { minor: 150, currency: 'CHF' } }]));
      // The answer to the list is on its way when the price is stored: it is older.
      let go = () => undefined as void;
      late = (action) => (action === 'list_items' ? new Promise<void>((done) => (go = done)) : undefined);
      const lists = writes('list_items').length;
      act(() => result.current.record.reload());
      await waitFor(() => expect(writes('list_items').length).toBeGreaterThan(lists));
      late = null;
      await act(async () => void (await result.current.record.put({ defaultUnitPriceMinor: 550 })));
      await act(async () => go());
      await waitFor(() => expect(price()).toEqual([550, { at: 'ok', value: { minor: 550, currency: 'CHF' } }]));
    });

    it('a price unit taken away elsewhere is gone with the next answer', async () => {
      const id = perBund();
      const { result } = hook(id, () => useFigures(id));
      await waitFor(() => expect(result.current.facts.priceUnit).toBe('Bund'));
      book.run('update_item', { itemId: id, patch: { unitPrice: null } });
      await act(async () => void (await result.current.record.put({ name: 'Kabel anders' })));
      await waitFor(() => expect(result.current.facts.priceUnit).toBe('m'));
      await waitFor(() => expect(result.current.facts.unitPrice).toEqual({ at: 'ok', value: { minor: 3750, currency: 'CHF' } }));
    });

    const LOST_READ = { status: 503, body: { ok: false, error: 'store_busy', retryable: true } } as RestResponse;
    const elsewhere = (key: string, value: unknown) => {
      book.run('settings_set', { key, value });
      act(() => announceChange({ kind: 'settings', workspaceId: book.workspaceId, origin: 'elsewhere' }));
    };
    const asksUnits = (action: string, input: Row) => action === 'settings_get' && input.key === 'items.units';

    it('units turned off, and that answer is lost: no unit and no figure stands, until it can be read', async () => {
      const user = userEvent.setup();
      pinned('own.margin');
      open(`/items/${perBund()}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      between = (action, input) => (asksUnits(action, input) ? LOST_READ : undefined);
      elsewhere('items.units', 'off');
      const head = screen.getByRole('region', { name: 'Kabel Probe' });
      await waitFor(() => expect(plain(head)).toMatch(/Listenpreisnicht geladen.*Margenicht geladen/));
      expect(plain(document.body)).not.toMatch(/37\.50|1\.50|46\.7|97\.9/);
      between = null;
      await user.click(within(within(box('Preise')).getByRole('alert')).getByRole('button', { name: 'Erneut versuchen' }));
      await waitFor(async () => expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je m'));
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle37.5097.9 %'));
    });

    it('units turned off elsewhere, not announced here yet: the next item opened has unit, price and margin of one moment', async () => {
      const next = perBund();
      pinned('own.margin');
      open(`/items/${perBund()}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      book.run('settings_set', { key: 'items.units', value: 'off' });
      act(() => go(`/items/${next}`));
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle37.5097.9 %'));
      expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je m');
      expect(await field('Marge')).toHaveTextContent('97.9 %');
    });

    it('the setting for units may not be read: said at «Listenpreis» and «Marge»', async () => {
      pinned('own.margin');
      between = (action, input) => (asksUnits(action, input) ? { status: 403, body: { ok: false, error: 'permission_denied' } } : undefined);
      open(`/items/${perBund()}`);
      const head = await screen.findByRole('region', { name: 'Kabel Probe' });
      await waitFor(() => expect(plain(head)).toMatch(/Listenpreisnicht geladen.*Margenicht geladen/));
    });

    it('units turned off, and that answer is slow: the old unit stands beside no new figure, nor the other way round', async () => {
      pinned('own.margin');
      open(`/items/${perBund()}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      const slow: (() => void)[] = [];
      between = (action, input) => (asksUnits(action, input) ? new Promise<void>((done) => slow.push(done)) : undefined);
      const asked = writes('price_sheet').length;
      elsewhere('items.units', 'off');
      await waitFor(() => expect(writes('price_sheet').length).toBeGreaterThan(asked));
      await waitFor(async () => expect(plain(await field('Listenpreis'))).not.toContain('Bund'));
      expect(plain(document.body)).not.toMatch(/46\.7|97\.9|37\.50 je m/);
      between = null;
      act(() => slow.forEach((done) => done()));
      await waitFor(async () => expect(plain(await field('Listenpreis'))).toContain('CHF 37.50 je m'));
      expect(await field('Marge')).toHaveTextContent('97.9 %');
    });

    it('asked again twice at once: price and cost wait, and end', async () => {
      const id = make({ stockType: 'not_stocked' });
      const { result } = hook(id, () => useFigures(id));
      await waitFor(() => expect(result.current.facts.unitPrice.at).toBe('ok'));
      act(() => {
        result.current.facts.again();
        result.current.facts.again();
      });
      expect([result.current.facts.unitPrice.at, result.current.facts.unitCost.at]).toEqual(['wait', 'wait']);
      await waitFor(() => expect([result.current.facts.unitPrice.at, result.current.facts.unitCost.at]).toEqual(['ok', 'ok']));
    });

    it('an item made while the list is on its way is not lost to that older answer', async () => {
      const { result } = hook('new', () => useStored('new'));
      await waitFor(() => expect(result.current.at).toBe('ready'));
      let go = () => undefined as void;
      late = (action) => (action === 'list_items' ? new Promise<void>((done) => (go = done)) : undefined);
      act(() => result.current.reload());
      await waitFor(() => expect(writes('list_items').length).toBeGreaterThan(1));
      late = null;
      let made: { made?: { id: string } } = {};
      await act(async () => void (made = (await result.current.put({ name: 'Neu' })) as typeof made));
      await act(async () => go());
      await waitFor(() => expect(writes('list_items').length).toBeGreaterThan(2));
      await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
      expect(result.current.book!.items.map((i) => i.id)).toContain(made.made!.id);
    });

    it('a refused price: the old one and its margin stand again', async () => {
      const user = userEvent.setup();
      pinned('own.margin');
      open(`/items/${make({ stockType: 'not_stocked' })}`);
      await waitFor(async () => expect(await field('Marge')).toHaveTextContent('46.7 %'));
      between = (action) => (action === 'update_item' ? { status: 409, body: { ok: false, error: 'price_approval_required' } } : undefined);
      await user.click(await field('Listenpreis'));
      await user.clear(await screen.findByRole('textbox', { name: 'Listenpreis' }));
      await user.keyboard('1.60{Enter}');
      await screen.findByRole('alert');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5046.7 %'));
      expect(await field('Marge')).toHaveTextContent('46.7 %');
      expect(await field('Listenpreis')).toHaveTextContent('1.50');
    });

    it.each<[string, Row, Row]>([
      ['the cost typed', { stockType: 'not_stocked' }, { costPriceMinor: 75 }],
      ['the currency', { stockType: 'not_stocked' }, { currency: 'EUR' }],
      ['the main unit', { stockType: 'not_stocked' }, { unit: 'kg' }],
      ['the stock type', {}, { stockType: 'not_stocked' }],
    ])('%s changed: price and cost are asked again', async (_, more, patch) => {
      const id = make(more);
      const { result } = hook(id, () => useFigures(id));
      const known = () => waitFor(() => expect([result.current.facts.unitPrice.at, result.current.facts.unitCost.at]).toEqual(['ok', 'ok']));
      await known();
      const before = writes('price_sheet').length;
      await act(async () => void (await result.current.record.put(patch)));
      await waitFor(() => expect(writes('price_sheet').length).toBeGreaterThan(before));
      await known();
      expect(result.current.facts.unitPrice).toEqual({ at: 'ok', value: { minor: 150, currency: patch.currency ?? 'CHF' } });
      expect(result.current.facts.unitCost).toEqual({ at: 'ok', value: patch.costPriceMinor ?? 80 });
    });

    describe('the item was changed elsewhere, then something is written here: record, price and cost tell of one moment', () => {
      const refusal = { status: 409, body: { ok: false, error: 'price_approval_required', message: 'refused' } } as unknown as RestResponse;
      const written: [string, boolean, (r: ReturnType<typeof useStored>) => Promise<unknown>][] = [
        ['a name, stored', false, (r) => r.put({ name: 'Kabel anders' })],
        ['a number, stored', false, (r) => r.put({ sku: 'K-977' })],
        ['a price, refused', true, (r) => r.put({ defaultUnitPriceMinor: 999 })],
        ['a name, refused', true, (r) => r.put({ name: 'Kabel anders' })],
        ['an act, refused', true, (r) => r.act('archive', r.item!.id)],
      ];
      it.each(written)('%s', async (_, refused, write) => {
        const id = make({ stockType: 'not_stocked' });
        const { result } = hook(id, () => useFigures(id));
        const told = () => [result.current.record.item?.defaultUnitPriceMinor, result.current.record.item?.costPriceMinor, result.current.facts.unitPrice, result.current.facts.unitCost];
        const both = (price: number, cost: number) => [price, cost, { at: 'ok', value: { minor: price, currency: 'CHF' } }, { at: 'ok', value: cost }];
        await waitFor(() => expect(told()).toEqual(both(150, 80)));
        book.run('update_item', { itemId: id, patch: { defaultUnitPriceMinor: 160, costPriceMinor: 100 } });
        if (refused) between = (action) => (action === 'update_item' || action === 'archive_item' ? refusal : undefined);
        await act(async () => void (await write(result.current.record)));
        await waitFor(() => expect(told()).toEqual(both(160, 100)));
      });

      it('a refusal, and the record cannot be read after it: price and cost say so until it can', async () => {
        const id = make({ stockType: 'not_stocked' });
        const { result } = hook(id, () => useFigures(id));
        const states = () => [result.current.facts.unitPrice.at, result.current.facts.unitCost.at];
        await waitFor(() => expect(states()).toEqual(['ok', 'ok']));
        book.run('update_item', { itemId: id, patch: { defaultUnitPriceMinor: 160 } });
        const away = { status: 0, body: { ok: false, error: 'network', retryable: true } } as unknown as RestResponse;
        between = (action) => (action === 'update_item' ? refusal : action === 'get_item' ? away : undefined);
        await act(async () => void (await result.current.record.put({ sku: 'K-977' })));
        await waitFor(() => expect(states()).toEqual(['error', 'error']));
        expect(result.current.record.item?.defaultUnitPriceMinor).toBe(150);
        between = null;
        act(() => result.current.facts.again());
        await waitFor(() => expect(states()).toEqual(['ok', 'ok']));
        expect([result.current.record.item?.defaultUnitPriceMinor, result.current.facts.unitPrice]).toEqual([160, { at: 'ok', value: { minor: 160, currency: 'CHF' } }]);
      });

      it('a refusal while the engine is away leaves the page standing, with what it knew', async () => {
        const id = make({ stockType: 'not_stocked' });
        const { result } = hook(id, () => useFigures(id));
        await waitFor(() => expect(result.current.facts.unitPrice.at).toBe('ok'));
        between = () => ({ status: 0, body: { ok: false, error: 'network', retryable: true } }) as unknown as RestResponse;
        await act(async () => void (await result.current.record.put({ name: 'Kabel anders' })));
        await waitFor(() => expect(result.current.record.stale).not.toBeNull());
        expect([result.current.record.at, result.current.record.item?.name]).toEqual(['ready', stored(id).name]);
      });
    });

    it('goods dated tomorrow say nothing about the cost of today', async () => {
      const id = make({});
      goodsIn(id, 60, '2026-12-01');
      goodsIn(id, 140, `${new Date().getFullYear() + 1}-12-31`);
      pinned('own.margin');
      open(`/items/${id}`);
      await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.5060.0 %'));
      expect(await field('Marge')).toHaveTextContent('60.0 %');
      // Both are asked for the day of the book.
      expect(writes('price_sheet')[0]!.input.columns).toEqual([{ at: writes('inventory_valuation_preview').find((c) => c.input.asOf !== undefined)!.input.asOf }]);
    });

    it('a price this person may not read is said at «Marge» as well', async () => {
      pinned('own.margin');
      between = (action) => (action === 'price_sheet' ? { status: 403, body: { ok: false, error: 'permission_denied' } } : undefined);
      open(`/items/${make({})}`);
      const head = await screen.findByRole('region', { name: 'Kabel Probe' });
      await waitFor(() => expect(head).toHaveTextContent('Margenicht geladen'));
    });

    it.each(['price_sheet', 'inventory_valuation_preview'])('%s that fails is said at «Marge», never as a dash', async (verb) => {
      pinned('own.margin');
      between = (action) => (action === verb ? { status: 503, body: { ok: false, error: 'store_busy', retryable: true } } : undefined);
      open(`/items/${make({})}`);
      const head = await screen.findByRole('region', { name: 'Kabel Probe' });
      await waitFor(() => expect(head).toHaveTextContent('Marge' + 'nicht geladen'));
      expect(within(box('Preise')).getByRole('alert')).toBeInTheDocument();
    });

    it.each(['no', 'wait'] as const)('without the right to costs (%s) nothing asks for them, and the price stands', async (right) => {
      const id = make({});
      goodsIn(id, 120, '2026-12-01');
      pinned('own.margin');
      between = (action, input) => {
        if (action !== 'whoami') return undefined;
        const res = book.rest(action, input);
        if (right === 'wait') return new Promise<void>(() => undefined);
        return { ...res, body: { ...res.body, capabilities: (res.body as { capabilities: string[] }).capabilities.filter((c) => c !== 'read_books') } } as unknown as RestResponse;
      };
      open(`/items/${id}`);
      await waitFor(() => expect(writes('price_sheet').length).toBeGreaterThan(0));
      if (right === 'no') await waitFor(() => expect(plain(box('Preise'))).toContain('Alle1.50'));
      else await waitFor(() => expect(screen.getByRole('region', { name: 'Kabel Probe' })).toHaveTextContent('1.50'));
      expect(writes('inventory_valuation_preview')).toHaveLength(0);
      expect(document.body.textContent).not.toMatch(/20\.0 %|46\.7 %|1\.20/);
    });

    it('a cost that could not be read is said, never taken from what is typed', async () => {
      const id = make({});
      pinned('own.margin');
      between = (action) => (action === 'inventory_valuation_preview' ? { status: 503, body: { ok: false, error: 'store_busy', retryable: true } } : undefined);
      open(`/items/${id}`);
      await waitFor(() => expect(all()).toContain('1.50'));
      expect(within(box('Preise')).getByRole('alert')).toBeInTheDocument();
      expect(screen.queryByText(/46\.7/)).toBeNull();
      between = null;
      fireEvent.click(within(box('Preise')).getByRole('button', { name: 'Erneut versuchen' }));
      await waitFor(() => expect(all()).toContain('46.7'));
    });
  });

  it('gives a changed reorder point its unit, the one it counted in then', async () => {
    const user = userEvent.setup();
    const { item } = book.run('create_item', { name: 'Rohr 20 mm', defaultUnitPriceMinor: 300, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'stocked', reorderPointQty: 40 }) as unknown as { item: Item };
    const change = (patch: Row) => book.run('update_item', { itemId: item.id, patch });
    change({ reorderPointQty: 1500 });
    change({ unit: 'kg' });
    open(`/items/${item.id}`);
    await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Änderungen' }));
    const panel = await screen.findByRole('complementary', { name: 'Änderungen' });
    await waitFor(() => expect(panel).toHaveTextContent(/Meldebestand: 40\sm → 1'500\sm/));
    // Put back, the number would count in kilograms: the question says so.
    await user.click(within(within(panel).getAllByText(/^Meldebestand/)[0]!.closest('li')!).getByRole('button', { name: 'Zurücksetzen' }));
    expect(await screen.findByText(/Seither anders: Haupteinheit\. Meldebestand von 1'500\skg trotzdem auf 40\skg/)).toBeInTheDocument();
  });

  it('shows archiving at the status, which shows it too', async () => {
    const user = userEvent.setup();
    book.run('update_item', { itemId: book.items.cable, patch: { note: 'Rolle zu 100 m' } });
    book.run('archive_item', { itemId: book.items.cable });
    open(`${cable()}?tab=stammdaten`);
    const row = (await screen.findByText('Status', { selector: '.ipage-sheet__label' })).parentElement!;
    expect(row).toHaveTextContent('archiviert');
    await user.click(within(row).getByRole('button', { name: 'Änderungen' }));
    const panel = await screen.findByRole('complementary', { name: 'Änderungen' });
    await waitFor(() => expect(panel).toHaveTextContent('Archiviert: Nein → Ja'));
    expect(panel).not.toHaveTextContent('Rolle zu 100 m');
  });

  it('asks at every clock for the field that the page writes there', () => {
    // What typing into the field would change is what its history is about.
    const words = (k: string) => k;
    const some = book.rest('get_item', { workspaceId: book.workspaceId, itemId: book.items.cable }) as unknown as { body: { item: Item } };
    const room = { t: words, item: some.body.item, items: [], accounts: [], categories: [], vatCodes: [], units: [], baseCurrency: 'CHF' } as unknown as FieldRoom;
    const written = (id: string): string[] => {
      const edit = FIELD.get(id)?.edit?.(room);
      if (edit === undefined || edit === null) return [];
      return ['1', 'x', 'yes'].flatMap((typed) => Object.keys((edit.read(typed) as { patch?: Row }).patch ?? {}));
    };
    const known = (book.rest('item_history', { workspaceId: book.workspaceId, itemId: book.items.cable, field: 'nichts' }) as unknown as { body: { allowed: string[] } }).body.allowed;
    let checked = 0;
    for (const [id, about] of Object.entries(CHANGES_OF)) {
      const fields = [about].flat();
      expect([id, fields.filter((f) => !known.includes(f))]).toEqual([id, []]);
      const keys = written(id);
      if (keys.length === 0) continue;
      checked += 1;
      expect([id, keys]).toEqual([id, expect.arrayContaining([fields[0]])]);
    }
    expect(checked).toBeGreaterThan(14);
  });

  it('shows the changes to who may only read, without a way to put one back, and none where the company hid them', async () => {
    const user = userEvent.setup();
    book.run('update_item', { itemId: book.items.cable, patch: { note: 'Rolle zu 100 m' } });
    between = readOnly;
    open(cable());
    await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    await user.click(screen.getByRole('menuitem', { name: 'Änderungen' }));
    const panel = await screen.findByRole('complementary', { name: 'Änderungen' });
    await waitFor(() => expect(panel).toHaveTextContent('Rolle zu 100 m'));
    expect(within(panel).queryByRole('button', { name: 'Zurücksetzen' })).toBeNull();
    cleanup();
    between = null;
    book.run('forms_set', { entityKind: 'item', layout: { hidden: ['history'] }, idempotencyKey: 'h2' });
    open(`${cable()}?tab=stammdaten`);
    await screen.findByText('Listenpreis', { selector: '.ipage-sheet__label' });
    expect(screen.queryByRole('button', { name: 'Änderungen' })).toBeNull();
    // Nor in the menu.
    await user.click(screen.getByRole('button', { name: /^Weitere Aktionen/ }));
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0);
    expect(screen.queryByRole('menuitem', { name: 'Änderungen' })).toBeNull();
  });
});

describe('«Einkauf» on the page', () => {
  it('an empty draft leads to «Einkauf», and there the form for its first supplier opens', async () => {
    const user = userEvent.setup();
    open(`/items/${book.items.draft}`);
    await user.click(await screen.findByRole('button', { name: 'Preis erfassen' }));
    expect(screen.getByTestId('where')).toHaveTextContent(`/items/${book.items.draft}?tab=einkauf`);
    await user.click(await screen.findByRole('button', { name: 'Preis erfassen' }));
    expect(await screen.findByRole('form', { name: 'Preis erfassen' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent(`/items/${book.items.draft}?tab=einkauf`);
  });

  it('a price recorded in the form is marked in the list and is what the engine holds', async () => {
    const user = userEvent.setup();
    open(`/items/${book.items.draft}?tab=einkauf`);
    await user.click(await screen.findByRole('button', { name: 'Preis erfassen' }));
    const form = await screen.findByRole('form', { name: 'Preis erfassen' });
    const who = within(form).getByRole('combobox', { name: 'Lieferant' });
    await waitFor(() => expect(who).toBeEnabled());
    await user.click(who);
    await user.click((await screen.findAllByRole('option'))[0]!);
    await user.type(within(form).getByLabelText(/^Preis/), '1.25');
    await user.click(within(form).getByRole('button', { name: 'Erfassen' }));
    await waitFor(() => expect(document.querySelector('.einkauf-fresh')).toHaveTextContent('1.25'));
    const { prices } = book.run('supplier_price_list', { itemId: book.items.draft }) as { prices: Row[] };
    expect(prices).toHaveLength(1);
    expect(prices[0]).toMatchObject({ priceRappen: 125, currency: 'CHF' });
  });

  it('shows no such door on an item that is not there yet', async () => {
    open('/items/new');
    await screen.findByText('Die Übersicht füllt sich mit dem ersten Beleg');
    expect(screen.queryByRole('button', { name: 'Preis erfassen' })).toBeNull();
  });

  it('asks whether an item is bought only while that decides: on one that is not, and on a new one', async () => {
    open(`${cable()}?tab=einkauf`);
    await screen.findByRole('table', { name: 'Lieferanten' });
    expect(screen.queryByText('Wird eingekauft')).toBeNull();
    cleanup();
    book.run('update_item', { itemId: book.items.draft, patch: { isPurchased: false } });
    open(`/items/${book.items.draft}?tab=einkauf`);
    expect((await screen.findAllByText('Wird eingekauft')).length).toBeGreaterThan(0);
  });
});

describe('what critic 5 found on the first page', () => {
  it('the box names the main supplier the engine names, also when their price has run out', async () => {
    const other = book.run('create_item', { sku: 'K-9', name: 'Kabel Probe', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'stocked' }) as { item: Row };
    const itemId = String(other.item.id);
    book.run('supplier_price_upsert', { supplierContactId: book.suppliers[0], itemId, priceRappen: 90, currency: 'CHF', validFrom: '2026-01-05', validTo: '2026-06-30' });
    book.run('supplier_price_upsert', { supplierContactId: book.suppliers[1], itemId, priceRappen: 70, currency: 'CHF', validFrom: '2026-01-05' });
    book.run('supplier_price_rank_set', { itemId, supplierContactIds: [book.suppliers[0], book.suppliers[1]] });
    open(`/items/${itemId}`);
    const table = await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table');
    expect(table.textContent).not.toMatch(/Beispiel Draht GmbH[^H]*Hauptlieferant/);
  });

  it('a price for a pack says the pack in the box', async () => {
    book.run('settings_set', { key: 'purchasing.purchase_units', value: true });
    const packed = book.run('create_item', { sku: 'K-10', name: 'Kabel Rolle', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'stocked' }) as { item: Row };
    book.run('supplier_price_upsert', { supplierContactId: book.suppliers[0], itemId: String(packed.item.id), priceRappen: 2100, currency: 'CHF', validFrom: '2026-01-05', purchaseUnit: 'Rolle', purchaseFactor: 25 });
    open(`/items/${String(packed.item.id)}`);
    const table = await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table');
    expect(table.textContent).toMatch(/21\.00.*Rolle/);
  });

  it.each(['manage_master_data', 'read_books'])('the empty page offers no «Preis erfassen» without %s', async (right) => {
    between = (action, input) => {
      if (action !== 'whoami') return undefined;
      const res = book.rest(action, input);
      return { ...res, body: { ...res.body, capabilities: (res.body as { capabilities: string[] }).capabilities.filter((c) => c !== right) } } as unknown as RestResponse;
    };
    open(`/items/${book.items.draft}`);
    await screen.findByText('Die Übersicht füllt sich mit dem ersten Beleg');
    // Until the rights are in, the Studio shows an act (`lib/CapabilitiesProvider.tsx`): then it goes, and stays away.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Preis erfassen' })).toBeNull());
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(screen.queryByRole('button', { name: 'Preis erfassen' })).toBeNull();
  });
});

describe('a write that ends while the person goes on', () => {
  async function writing(user: ReturnType<typeof userEvent.setup>) {
    let release: () => void = () => undefined;
    between = (action) => (action === 'supplier_price_rank_set' ? new Promise<void>((r) => (release = r)) : undefined);
    open(`${cable()}?tab=einkauf`);
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: 'Zum Hauptlieferanten machen' }));
    return () => release();
  }
  const where = () => screen.getByTestId('where').textContent;

  it('on another tab by then, the person stays there with what was typed', async () => {
    const user = userEvent.setup();
    const release = await writing(user);
    await user.click(screen.getByRole('tab', { name: 'Lager' }));
    const before = where();
    expect(before).toContain('tab=lager');
    await act(async () => release());
    await waitFor(() => expect(writes('supplier_price_rank_set')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(where()).toBe(before);
  });
  it('in another place of the app by then, its address stays', async () => {
    const user = userEvent.setup();
    const release = await writing(user);
    await act(async () => go('/sales-orders?open=so_1'));
    expect(where()).toBe('/sales-orders?open=so_1');
    await act(async () => release());
    await waitFor(() => expect(writes('supplier_price_rank_set')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(where()).toBe('/sales-orders?open=so_1');
  });
});

describe('a write that ends on another tab', () => {
  /** The verb waits; let go with an answer of its own, it never reaches the engine. */
  const hold = (verb: string) => {
    let release: (a?: RestResponse) => void = () => undefined;
    const wait = new Promise<RestResponse | void>((r) => (release = r));
    between = (action) => (action === verb ? wait : undefined);
    return { release: (a?: RestResponse) => act(async () => release(a)) };
  };
  const main = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
    await user.click(screen.getByRole('button', { name: 'Zum Hauptlieferanten machen' }));
  };
  it('a refusal is still said, by name', async () => {
    const user = userEvent.setup();
    const held = hold('supplier_price_rank_set');
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await user.click(screen.getByRole('tab', { name: 'Lager' }));
    await held.release({ status: 422, body: { ok: false, error: 'period_locked' } } as unknown as RestResponse);
    expect(await screen.findByText(/^Beispiel Draht GmbH, Zum Hauptlieferanten machen: ./)).toBeInTheDocument();
  });
  it('done, the first page shows the new main supplier in its box, and a tab opened too early reads itself again', async () => {
    const user = userEvent.setup();
    const held = hold('supplier_price_rank_set');
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    const table = async () => (await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table')).textContent ?? '';
    expect(await table()).not.toMatch(/Beispiel Draht GmbH[^H]*Hauptlieferant/);
    await held.release();
    await waitFor(async () => expect(await table()).toMatch(/Beispiel Draht GmbH[^H]*Hauptlieferant/));
  });
});

describe('two prices that both ask for a quantity', () => {
  it('the box names the nearer one, counted in the own unit: 30 m come before two rolls of 25', async () => {
    const itemId = (book.run('create_item', { sku: 'ZWEI-1', name: 'Zwei Preise', defaultUnitPriceMinor: 150, defaultTaxCode: 'UST81', kind: 'product', unit: 'm', stockType: 'stocked' }) as { item: { id: string } }).item.id;
    book.run('settings_set', { key: 'purchasing.purchase_units', value: true });
    book.run('settings_set', { key: 'purchasing.price_breaks', value: 'on' });
    const one = { supplierContactId: book.suppliers[0], itemId, currency: 'CHF', validFrom: '2026-01-05' };
    book.run('supplier_price_upsert', { ...one, priceRappen: 2000, minQty: 2, purchaseUnit: 'Rolle', purchaseFactor: 25 });
    book.run('supplier_price_upsert', { ...one, priceRappen: 90, minQty: 30 });
    open(`/items/${itemId}`);
    const table = await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table');
    expect(table.textContent).toMatch(/ab 30/);
    expect(table.textContent).not.toMatch(/ab 2 Rolle/);
  });
});

describe('ends switched off after they were used', () => {
  it('the box and the tab say the same about a price from a quantity on whose end has passed', async () => {
    const itemId = book.items.box;
    book.run('supplier_price_upsert', { supplierContactId: book.suppliers[0], itemId, priceRappen: 90, currency: 'CHF', validFrom: '2026-01-05', validTo: '2026-06-30', minQty: 5 });
    book.run('settings_set', { key: 'purchasing.price_valid_to', value: 'off' });
    open(`/items/${itemId}`);
    const inBox = (await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table')).textContent ?? '';
    cleanup();
    open(`/items/${itemId}?tab=einkauf`);
    const inTab = (await screen.findByRole('table', { name: 'Lieferanten' })).textContent ?? '';
    expect({ box: /abgelaufen/i.test(inBox), tab: /ab 5/.test(inTab) }).toEqual({ box: false, tab: true });
  });
});
