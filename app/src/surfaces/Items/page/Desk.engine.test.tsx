/**
 * What the item page says after a write, on the REAL engine (root `dist/`, built first): undone, left, refused, lost, on another
 * tab, on another item. The first ten are the proofs of critic 8 (23.12.2026) against the page before its desk
 * (`lib/desk.ts`); the rest are the cases of `docs/planning/lane-rulings/item-page-tabs/p3-desk-design.md`. The book is
 * `app/test-support/itemBook.mjs`, invented.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { StrictMode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { itemBook } from '../../../../test-support/itemBook.mjs';
import { WorkspaceProvider } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { bookToday } from '../../../lib/bookDay';
import { CapabilitiesProvider } from '../../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { deskOf } from '../../../lib/desk';
import { PrefsProvider } from '../../../lib/prefs';
import { ItemsSurface } from '../index';

type Row = Record<string, unknown>;
type Book = ReturnType<typeof itemBook>;

let book: Book;
let calls: { action: string; input: Row; body: Row }[];
/** What stands between the page and the engine: a lost right, a slow answer. */
let between: ((action: string, input: Row) => RestResponse | Promise<RestResponse | void> | undefined) | null;

// The first book loads the whole engine (seconds, on a busy machine many); every one after it takes a few hundredths.
beforeAll(() => void itemBook(), 90_000);
beforeEach(() => {
  book = itemBook();
  book.run('inventory_reason_create', { code: 'ZD', name: 'Zähldifferenz', category: 'count_variance', defaultForStocktake: true });
  calls = [];
  between = null;
});
afterEach(cleanup);

const transport: Transport = async (action, input) => {
  const first = between?.(action, input as Row);
  if (first !== undefined && !(first instanceof Promise)) return first;
  const late = await first;
  if (late !== undefined) return late;
  const res = book.rest(action, input as Row) as unknown as RestResponse;
  calls.push({ action, input: input as Row, body: res.body as unknown as Row });
  return res;
};

let go: (to: string) => void;
function Where() {
  const at = useLocation();
  go = useNavigate();
  return <output data-testid="where">{at.pathname + at.search}</output>;
}

let client: TillClient;
/** The desk of the cable, as the page sees it. */
const deskNow = () => deskOf(client, { book: book.workspaceId, kind: 'item', id: book.items.cable });
function open(path: string, strict = false) {
  client = new TillClient(transport);
  const page = (
    <TillClientProvider client={client}>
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
    </TillClientProvider>
  );
  return render(strict ? <StrictMode>{page}</StrictMode> : page);
}
function ItemsSurfaceAt() {
  return (
    <Routes>
      <Route path="/items/*" element={<ItemsSurface />} />
      <Route path="/sales-orders" element={<p>Verkauf</p>} />
    </Routes>
  );
}

const cable = () => `/items/${book.items.cable}`;
const stored = (id: string): Row => (book.run('get_item', { itemId: id }) as { item: Row }).item;
const later = (days: number): string => new Date(Date.parse(`${bookToday()}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const box = (name: string) => screen.getByRole('group', { name });
const writes = (action: string) => calls.filter((c) => c.action === action);

const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const hold = (verb: string) => {
  let release: (a?: RestResponse) => void = () => undefined;
  const w = new Promise<RestResponse | void>((r) => (release = r));
  between = (action) => (action === verb ? w : undefined);
  return { release: (a?: RestResponse) => act(async () => release(a)) };
};
const main = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: /^Beispiel Draht GmbH:/ }));
  await user.click(screen.getByRole('button', { name: 'Zum Hauptlieferanten machen' }));
};
/** What the line at the foot says. */
const line = () => document.querySelector('.ip-done')?.textContent ?? '';
const buyBox = async () => (await within(await screen.findByRole('group', { name: 'Einkauf' })).findByRole('table')).textContent ?? '';
/** «Korrigieren» on the shelf A, up to the click that books it. */
const setTo = async (user: ReturnType<typeof userEvent.setup>, to: string) => {
  const row = await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ });
  if (row.getAttribute('aria-expanded') !== 'true') await user.click(row);
  await user.click(await screen.findByRole('button', { name: 'Korrigieren' }));
  const f = await screen.findByRole('textbox', { name: /^Neuer Bestand/ });
  await user.clear(f);
  await user.type(f, to);
  const book = screen.getByRole('button', { name: 'Bestand setzen' });
  await waitFor(() => expect(book).toBeEnabled());
  await user.click(book);
};
const correct = async (user: ReturnType<typeof userEvent.setup>, to: string) => {
  await setTo(user, to);
  await screen.findByRole('button', { name: 'Rückgängig' });
};
const onHand = () => ((book.run('item_stock', { itemId: book.items.cable, on: bookToday() }) as { figures: { key: string; qty: number }[] }).figures.find((f) => f.key === 'on_hand')!.qty);

describe('undo pressed on another page of the item', () => {
  it('A: a correction taken back on the first page: the box says the stock that holds', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await correct(user, '80');
    expect(onHand()).toBe(112);
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await waitFor(() => expect(box('Lager')).toHaveTextContent('112 m'));
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writes('inventory_adjust_reverse')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull());
    await wait(500);
    expect(onHand()).toBe(115);
    expect(box('Lager')).toHaveTextContent('115 m');
  });
  it('B: a main supplier taken back on the first page: the box names the one who holds', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await screen.findByRole('button', { name: 'Rückgängig' });
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await waitFor(async () => expect(await buyBox()).toMatch(/Beispiel Draht GmbH[^H]*Hauptlieferant/));
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writes('supplier_price_rank_set')).toHaveLength(2));
    await wait(500);
    expect((book.run('item_resolve', { itemId: book.items.cable }) as { preferredSupplierId: { value: string } }).preferredSupplierId.value).toBe(book.suppliers[0]);
    expect(await buyBox()).toMatch(/Muster Kabel AG[^H]*Hauptlieferant/);
  });
  it('C: a correction taken back after a look at another tab: «Lager» shows what holds', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await correct(user, '80');
    await user.click(screen.getByRole('tab', { name: 'Einkauf' }));
    await screen.findByRole('table', { name: 'Lieferanten' });
    await user.click(screen.getByRole('tab', { name: 'Lager' }));
    const line = async () => (await screen.findAllByText('Am Lager'))[0]!.closest('[data-door]')?.textContent ?? '';
    await waitFor(async () => expect(await line()).toContain('112 m'));
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writes('inventory_adjust_reverse')).toHaveLength(1));
    await wait(500);
    expect(onHand()).toBe(115);
    expect(await line()).toContain('115 m');
  });
  it('C2 control: undone on the same tab without leaving', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await correct(user, '80');
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await wait(500);
    expect((await screen.findAllByText('Am Lager'))[0]!.closest('[data-door]')?.textContent).toContain('115 m');
  });
});

describe('«Preise» and «Kosten» follow what was stored elsewhere on the item', () => {
  it('a correction taken back on «Kosten»: the stock and its value are those that hold', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await correct(user, '80');
    await user.click(screen.getByRole('tab', { name: 'Kosten' }));
    const value = () => document.querySelector('.ipage-tab dl > div:last-child dd')?.textContent ?? '';
    await waitFor(() => expect(value()).toContain('CHF'));
    const before = value();
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(value()).not.toBe(before));
  });
  it('the price typed on the item stands in the box and on «Preise»', async () => {
    const user = userEvent.setup();
    open(cable());
    await within(await screen.findByRole('group', { name: 'Preise' })).findByRole('table');
    const own = (stored(book.items.cable) as { defaultUnitPriceMinor: number }).defaultUnitPriceMinor;
    await act(async () => go(`${cable()}?tab=preise`));
    await user.click(await screen.findByRole('button', { name: /^Listenpreis: / }));
    const field = screen.getByRole('textbox', { name: 'Listenpreis' });
    await user.clear(field);
    await user.type(field, `${(own + 100) / 100}{Enter}`);
    const price = ((own + 100) / 100).toFixed(2);
    await waitFor(() => expect(screen.getByRole('row', { name: /^Alle/ })).toHaveTextContent(price));
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await waitFor(() => expect(box('Preise')).toHaveTextContent(((own + 100) / 100).toFixed(2)));
  });
});

describe('back on the same item while its write still runs', () => {
  const leaveAndBack = async () => {
    await act(async () => go(`/items/${book.items.box}?tab=einkauf`));
    await screen.findByRole('heading', { level: 1, name: /Abzweigdose/ });
    await wait(100);
    await act(async () => go(`${cable()}?tab=einkauf`));
    await screen.findByRole('table', { name: 'Lieferanten' });
  };
  it('D1: it is done, and the page shows it', async () => {
    const user = userEvent.setup();
    const held = hold('supplier_price_rank_set');
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await leaveAndBack();
    await held.release();
    await waitFor(() => expect(writes('supplier_price_rank_set')).toHaveLength(1));
    await wait(700);
    expect((book.run('item_resolve', { itemId: book.items.cable }) as { preferredSupplierId: { value: string } }).preferredSupplierId.value).toBe(book.suppliers[1]);
    expect(screen.getByRole('table', { name: 'Lieferanten' }).textContent).toMatch(/Beispiel Draht GmbH Hauptlieferant/);
  });
  it('D2: it is refused, and the refusal is said', async () => {
    const user = userEvent.setup();
    const held = hold('supplier_price_rank_set');
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await leaveAndBack();
    await held.release({ status: 422, body: { ok: false, error: 'period_locked' } } as unknown as RestResponse);
    await wait(700);
    expect(screen.queryByText(/Zum Hauptlieferanten machen: ./)).not.toBeNull();
  });
});

describe('back on the same item while a correction still runs', () => {
  it('D4: «Lager» shows the stock that holds', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
    await user.click(await screen.findByRole('button', { name: 'Korrigieren' }));
    const f = await screen.findByRole('textbox', { name: /^Neuer Bestand/ });
    await user.clear(f);
    await user.type(f, '80');
    const book_ = screen.getByRole('button', { name: 'Bestand setzen' });
    await waitFor(() => expect(book_).toBeEnabled());
    const held = hold('inventory_adjust');
    await user.click(book_);
    await wait(200);
    await act(async () => go('/sales-orders'));
    await act(async () => go(`${cable()}?tab=lager`));
    const line = async () => (await screen.findAllByText('Am Lager'))[0]!.closest('[data-door]')?.textContent ?? '';
    expect(await line()).toContain('115 m');
    await held.release();
    await waitFor(() => expect(writes('inventory_adjust')).toHaveLength(1));
    await wait(700);
    expect(onHand()).toBe(112);
    expect(await line()).toContain('112 m');
  });
});

describe('a count left while it is written', () => {
  it('E: the person is told that it was not booked', async () => {
    const user = userEvent.setup();
    const held = hold('inventory_stocktake_create');
    open(`${cable()}?tab=lager`);
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
    await user.click(await screen.findByRole('button', { name: 'Zählen' }));
    const f = await screen.findByRole('textbox', { name: /^Gezählt/ });
    await user.clear(f);
    await user.type(f, '80');
    await user.click(screen.getAllByRole('button', { name: 'Zählen' }).at(-1)!);
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await held.release();
    await waitFor(() => expect(writes('inventory_stocktake_cancel')).toHaveLength(1));
    await wait(300);
    expect(onHand()).toBe(115);
    expect(document.querySelector('.ip-done')?.textContent ?? '').toMatch(/Zählen|Zählung/);
  });
});

describe('box against tab', () => {
  it('F: goods booked for a later day are not «Am Lager» today', async () => {
    const loc = (book.run('location_list') as { locations: { id: string; code: string }[] }).locations.find((l) => l.code === 'A3')!.id;
    book.run('stock_move', { itemId: book.items.cable, reason: 'receipt', locationId: loc, qty: 50, unitCostMinor: 80, movedAt: later(30) });
    open(cable());
    await waitFor(() => expect(box('Lager')).toHaveTextContent(/\d m/));
    const inBox = box('Lager').textContent;
    cleanup();
    open(`${cable()}?tab=lager`);
    const inTab = (await screen.findAllByText('Am Lager'))[0]!.closest('[data-door]')?.textContent;
    expect({ inBox, inTab }).toEqual({ inBox: expect.stringContaining('115 m'), inTab: expect.stringContaining('115 m') });
  });
  it('a place outside every warehouse goes by its own name in the box, as on the tab', async () => {
    // Only an older book has one, so the answer is turned here: the bin of Chur belongs to no warehouse.
    const chur = (book.run('warehouse_list') as { warehouses: { id: string; name: string }[] }).warehouses.find((x) => x.name === 'Chur')!.id;
    between = (action, input) => {
      if (action !== 'item_stock') return undefined;
      const res = book.rest(action, input);
      return { ...res, body: JSON.parse(JSON.stringify(res.body).replaceAll(`"warehouseId":"${chur}"`, '"warehouseId":null').replaceAll('Gestell B, Fach 1', 'Aussenplatz')) } as RestResponse;
    };
    open(cable());
    await waitFor(() => expect(box('Lager')).toHaveTextContent(/Aussenplatz/));
    expect(box('Lager')).not.toHaveTextContent('Ohne Lager');
    cleanup();
    open(`${cable()}?tab=lager`);
    expect((await screen.findAllByText('Aussenplatz')).length).toBeGreaterThan(0);
  });
});

const REFUSED = { status: 422, body: { ok: false, error: 'period_locked' } } as unknown as RestResponse;
const DENIED = { status: 403, body: { ok: false, error: 'permission_denied' } } as unknown as RestResponse;
const LOST = { status: 0, body: { ok: false, error: 'transport_error' } } as unknown as RestResponse;
/** The engine does it, the answer never comes back. */
const swallow = (...verbs: string[]) => {
  between = (action, input) => {
    if (!verbs.includes(action)) return undefined;
    calls.push({ action, input, body: book.rest(action, input).body as unknown as Row });
    return LOST;
  };
};
const stockLine = async () => (await screen.findAllByText('Am Lager'))[0]!.closest('[data-door]')?.textContent ?? '';
const away = async () => {
  await act(async () => go(`/items/${book.items.box}`));
  await screen.findByRole('heading', { level: 1, name: /Abzweigdose/ });
};
const home = async (tab = '') => {
  await act(async () => go(`${cable()}${tab}`));
  await screen.findByRole('heading', { level: 1, name: /Kabel/ });
};
const menu = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
  await user.click(await screen.findByRole('menuitem', { name }));
};
describe('every end is read again, everywhere on the page', () => {
  it('what a booking changed elsewhere on the item stands in its head and its boxes afterwards', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    const held = hold('inventory_adjust');
    await setTo(user, '80');
    book.run('update_item', { itemId: book.items.cable, patch: { name: 'Kabel 3 × 1.5 grau' } });
    await held.release();
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: /grau/ })).toBeInTheDocument());
  });
  it('two corrections in one opened row both stand there with their reason', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await correct(user, '80');
    await waitFor(() => expect(screen.getAllByText(/Zähldifferenz/, { selector: 'td, td *' }).length).toBeGreaterThan(0));
    await setTo(user, '78');
    await waitFor(() => expect(writes('inventory_adjust')).toHaveLength(2));
    await waitFor(() => expect([...document.querySelectorAll('table tr')].filter((r) => r.querySelector('table') === null && /Zähldifferenz/.test(r.textContent ?? ''))).toHaveLength(2));
  });
  it('a list whose second read fails keeps its rows and says so', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    const list = () => screen.getByRole('table', { name: /^Bewegungen/ });
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
    await waitFor(() => expect(within(list()).getAllByRole('row').length).toBeGreaterThan(1));
    between = (action, input) => (action === 'inventory_movement_list' && input.fromDate === undefined ? LOST : undefined);
    await correct(user, '80');
    expect(within(list()).getAllByRole('row').length).toBeGreaterThan(1);
    between = null;
    await user.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(within(list()).getByText(/Zähldifferenz/)).toBeInTheDocument());
  });
  it('a right withdrawn meanwhile takes the purchase prices off the screen', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=einkauf`);
    await screen.findByRole('table', { name: 'Lieferanten' });
    between = (action) => (action === 'supplier_price_list' ? DENIED : undefined);
    await main(user);
    await waitFor(() => expect(screen.queryByRole('table', { name: 'Lieferanten' })).toBeNull());
    expect(document.body.textContent).not.toContain('0.84');
  });
  it('what cannot be read again stays, and the page says so', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=einkauf`);
    await screen.findByRole('table', { name: 'Lieferanten' });
    between = (action) => (action === 'supplier_price_list' && writes('supplier_price_rank_set').length > 0 ? LOST : undefined);
    await main(user);
    expect(await screen.findByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Lieferanten' })).toBeInTheDocument();
    between = null;
    await user.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(screen.getByRole('table', { name: 'Lieferanten' }).textContent).toMatch(/Beispiel Draht GmbH Hauptlieferant/));
  });
  it('an older answer that comes after a newer one is dropped', async () => {
    const user = userEvent.setup();
    let old: (() => void) | null = null;
    open(`${cable()}?tab=lager`);
    await screen.findAllByText('Am Lager');
    const before = book.rest('item_stock', { workspaceId: book.workspaceId, itemId: book.items.cable, on: bookToday() }) as unknown as RestResponse;
    await correct(user, '80');
    // The read of the next version hangs with the old figure; the one after it answers first.
    let n = 0;
    between = (action) => (action === 'item_stock' && writes('lot_set_status').length === 0 && (n += 1) === 1 ? new Promise((r) => (old = () => r(before))) : undefined);
    const undo = user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(old).not.toBeNull());
    await act(async () => go(`${cable()}?tab=stammdaten`));
    await act(async () => go(`${cable()}?tab=lager`));
    await undo;
    await waitFor(async () => expect(await stockLine()).toContain('115 m'));
    book.run('stock_move', { itemId: book.items.cable, reason: 'receipt', locationId: (book.run('location_list') as { locations: { id: string; code: string }[] }).locations.find((l) => l.code === 'B1')!.id, qty: 1, unitCostMinor: 80, movedAt: bookToday() });
    await correct(user, '82');
    await waitFor(async () => expect(await stockLine()).toContain('115 m'));
    await act(async () => old!());
    await wait(50);
    expect(await stockLine()).toContain('115 m');
  });
});

describe('an end nobody waited for is said, at its own item', () => {
  it('a refusal is not said on the next item, and stands there after the way back', async () => {
    const user = userEvent.setup();
    const held = hold('supplier_price_rank_set');
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await away();
    await held.release(REFUSED);
    await wait(100);
    expect(line()).toBe('');
    await home('?tab=einkauf');
    await waitFor(() => expect(line()).toMatch(/^Beispiel Draht GmbH, Zum Hauptlieferanten machen: ./));
  });
  it('left while the page reads its figures again, the refusal is still said', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await screen.findAllByText('Am Lager');
    let read: () => void = () => undefined;
    let refused = false;
    between = (action) => {
      if (action === 'inventory_adjust') {
        refused = true;
        return REFUSED;
      }
      return action === 'item_stock' && refused ? new Promise<void>((r) => (read = r)) : undefined;
    };
    await setTo(user, '80');
    await waitFor(() => expect(refused).toBe(true));
    await wait(50);
    await user.click(screen.getByRole('button', { name: 'Lassen' }).closest('.lager-acts')!.querySelector<HTMLElement>('[aria-expanded="true"]')!).catch(() => undefined);
    await user.click(screen.getByRole('tab', { name: 'Stammdaten' }));
    await act(async () => read());
    await waitFor(() => expect(line()).toMatch(/^Gestell A, Fach 3, Korrigieren: ./));
  });
  it('left before the act has looked at the shelf, it still books once and says so', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await screen.findAllByText('Am Lager');
    const held = hold('item_stock');
    await setTo(user, '80');
    await user.click(screen.getByRole('tab', { name: 'Stammdaten' }));
    await held.release();
    await waitFor(() => expect(line()).toContain('Gestell A, Fach 3 korrigiert'));
    expect(writes('inventory_adjust')).toHaveLength(1);
    expect(onHand()).toBe(112);
  });
  it('two items write at the same time: each stands once', async () => {
    const user = userEvent.setup();
    for (const n of [0, 1]) book.run('supplier_price_upsert', { supplierContactId: book.suppliers[n], itemId: book.items.box, priceRappen: 190 + n, currency: 'CHF', validFrom: '2026-01-05' });
    book.run('supplier_price_rank_set', { itemId: book.items.box, supplierContactIds: book.suppliers.slice(0, 2) });
    const held = hold('inventory_adjust');
    open(`${cable()}?tab=lager`);
    await setTo(user, '80');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Korrigieren' })).toBeDisabled());
    await act(async () => go(`/items/${book.items.box}?tab=einkauf`));
    await screen.findByRole('heading', { level: 1, name: /Abzweigdose/ });
    await main(user);
    await waitFor(() => expect(line()).toContain('Beispiel Draht GmbH'));
    await held.release();
    await waitFor(() => expect(onHand()).toBe(112));
    expect(line()).not.toContain('korrigiert');
    expect((book.run('item_resolve', { itemId: book.items.box }) as { preferredSupplierId: { value: string } }).preferredSupplierId.value).toBe(book.suppliers[1]);
    await home('?tab=lager');
    await waitFor(() => expect(line()).toContain('Gestell A, Fach 3 korrigiert'));
    expect(writes('inventory_adjust')).toHaveLength(1);
  });
  it('closing the line gives the focus to the card of the open tab', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=einkauf`);
    await main(user);
    await user.click(await screen.findByRole('button', { name: /^Schliessen/ }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Lieferanten' })).toHaveFocus());
  });
  it('hours later the line has no way back: it would write an old state over newer ones', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await correct(user, '80');
    await act(async () => go('/sales-orders'));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 9000 });
    try {
      await act(async () => go(`${cable()}?tab=lager`));
      await waitFor(() => expect(line()).toContain('korrigiert'));
      expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an answer that was lost', () => {
  it('goods that were moved after all are said, nothing new is booked, and the next click books', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
    await user.click(screen.getByRole('button', { name: 'Umlagern' }));
    const qty = screen.getByRole('textbox', { name: /^Menge/ });
    await user.clear(qty);
    await user.type(qty, '4');
    swallow('inventory_transfer');
    const lost = between!;
    between = (action, input) => (action === 'inventory_movement_list' && writes('inventory_transfer').length > 0 ? LOST : lost(action, input));
    await user.click(screen.getAllByRole('button', { name: 'Umlagern' }).at(-1)!);
    await screen.findByText(/^Keine Antwort\. Ob es gebucht ist/);
    await user.click(screen.getByRole('button', { name: 'Lassen' }));
    between = null;
    const sent = () => new Set(writes('inventory_transfer').map((c) => c.input.idempotencyKey)).size;
    expect(sent()).toBe(1);
    await setTo(user, '70');
    await waitFor(() => expect(line()).toMatch(/^4 m umgelagert nach/));
    expect(writes('inventory_adjust')).toHaveLength(0);
    expect(sent()).toBe(1);
    // The form stands, with the figures of now: 79 lie there, and the same click books it.
    expect(screen.getByRole('textbox', { name: /^Neuer Bestand/ })).toHaveValue('70');
    await user.click(screen.getByRole('button', { name: 'Bestand setzen' }));
    await waitFor(() => expect(writes('inventory_adjust')).toHaveLength(1));
    expect(writes('inventory_adjust')[0]!.input.qtyDelta).toBe(-9);
    expect(onHand()).toBe(106);
  });
});

describe('a write beside the forms', () => {
  it('archived while another item is open: the item says so after the way back, and is not offered as a neighbour before', async () => {
    const user = userEvent.setup();
    const held = hold('archive_item');
    open(cable());
    await menu(user, 'Archivieren');
    await away();
    await held.release();
    await waitFor(() => expect(stored(book.items.cable).archived).toBe(true));
    await user.type(screen.getByRole('combobox', { name: 'Artikel suchen' }), 'K-31');
    expect(screen.queryByRole('option', { name: /K-3150/ })).toBeNull();
    await home();
    await user.click(await screen.findByRole('button', { name: /^Weitere Aktionen/ }));
    expect(await screen.findByRole('menuitem', { name: 'Wiederherstellen' })).toBeInTheDocument();
  });
  it('a refused archive and a refused field are said at their own item, not at the next one', async () => {
    const user = userEvent.setup();
    const number = async () => {
      await user.click(await screen.findByRole('button', { name: 'Artikelnummer: K-3150' }));
      await user.clear(screen.getByRole('textbox', { name: 'Artikelnummer' }));
      await user.type(screen.getByRole('textbox', { name: 'Artikelnummer' }), 'K-9{Enter}');
    };
    for (const [verb, start, words] of [
      ['archive_item', () => menu(user, 'Archivieren'), /^Archivieren: ./],
      ['update_item', number, /^Artikelnummer: ./],
    ] as const) {
      const held = hold(verb);
      open(cable());
      await start();
      await away();
      await held.release(REFUSED);
      await wait(100);
      expect(line()).toBe('');
      await home();
      await waitFor(() => expect(line()).toMatch(words));
      expect(stored(book.items.cable)).toMatchObject({ archived: false, sku: 'K-3150' });
      cleanup();
    }
  });
  it('deleted while another item is open: the page stays, and nothing offers the deleted one any more', async () => {
    const user = userEvent.setup();
    const held = hold('delete_item');
    open(`/items/${book.items.draft}`);
    await menu(user, 'Löschen');
    await user.click(await screen.findByRole('button', { name: 'Endgültig löschen' }));
    await away();
    await held.release();
    await waitFor(() => expect(writes('delete_item')).toHaveLength(1));
    await wait(100);
    expect(screen.getByTestId('where')).toHaveTextContent(`/items/${book.items.box}`);
    await user.type(screen.getByRole('combobox', { name: 'Artikel suchen' }), 'Kabelkanal');
    expect(screen.queryByRole('option', { name: /Kabelkanal/ })).toBeNull();
  });
  it('a refused margin scheme keeps its reason while other figures are read again', async () => {
    const user = userEvent.setup();
    book.run('settings_set', { key: 'purchasing.margin_scheme', value: true });
    open(`${cable()}?tab=einkauf`);
    const block = await screen.findByTestId('item-margin-scheme');
    between = (action) => (action === 'item_set_margin_scheme' ? REFUSED : undefined);
    await user.click(within(block).getByRole('button'));
    expect(await within(screen.getByTestId('item-margin-scheme')).findByRole('alert')).toBeInTheDocument();
    await main(user);
    await waitFor(() => expect(line()).toContain('Hauptlieferant'));
    expect(within(screen.getByTestId('item-margin-scheme')).getByRole('alert')).toBeInTheDocument();
  });
  it('a refused margin scheme whose tab is gone is said on the line', async () => {
    const user = userEvent.setup();
    book.run('settings_set', { key: 'purchasing.margin_scheme', value: true });
    open(`${cable()}?tab=einkauf`);
    const held = hold('item_set_margin_scheme');
    await user.click(within(await screen.findByTestId('item-margin-scheme')).getByRole('button'));
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await held.release(REFUSED);
    await waitFor(() => expect(line()).toMatch(/^Margenbesteuerung: ./));
  });
});

describe('a count', () => {
  it('opened and left again says nothing and cancels nothing, also when React draws everything twice', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`, true);
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
    await user.click(await screen.findByRole('button', { name: 'Zählen' }));
    await screen.findByRole('textbox', { name: /^Gezählt/ });
    await wait(50);
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await wait(50);
    expect(line()).toBe('');
    expect(writes('inventory_stocktake_cancel')).toHaveLength(0);
  });
});

/** Draws as the browser does, not all at once: an end is said only after its figures are on the screen. */
const asDrawn = async (run: () => Promise<void>) => {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await run();
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = true;
  }
};
const UNTRUE = 'Es wurde nichts geändert';
const READ_AGAIN = /Keine Antwort\. Die Seite ist neu gelesen und zeigt, was gilt\./;
const move4 = async (user: ReturnType<typeof userEvent.setup>) => {
  const row = await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ });
  if (row.getAttribute('aria-expanded') !== 'true') await user.click(row);
  if (screen.queryByRole('textbox', { name: /^Menge/ }) === null) await user.click(screen.getByRole('button', { name: 'Umlagern' }));
  const qty = screen.getByRole('textbox', { name: /^Menge/ });
  await user.clear(qty);
  await user.type(qty, '4');
  await user.click(screen.getAllByRole('button', { name: 'Umlagern' }).at(-1)!);
};
/** What changed elsewhere raises the version too. Not waited for inside `act`: it draws only at its end. */
const readAgain = async () => {
  act(() => void deskNow().raise());
  await wait(200);
};
const keys = (verb: string) => new Set(writes(verb).map((c) => c.input.idempotencyKey)).size;
const sku = async (user: ReturnType<typeof userEvent.setup>, to: string) => {
  await user.click(await screen.findByRole('button', { name: /^Artikelnummer: / }));
  await user.clear(screen.getByRole('textbox', { name: 'Artikelnummer' }));
  await user.type(screen.getByRole('textbox', { name: 'Artikelnummer' }), `${to}{Enter}`);
};

describe('a write beside the desk whose answer is lost although it was done', () => {
  it('archive: said as open, read again', async () => {
    const user = userEvent.setup();
    open(cable());
    swallow('archive_item');
    await menu(user, 'Archivieren');
    await waitFor(() => expect(line()).toMatch(READ_AGAIN));
    expect(stored(book.items.cable).archived).toBe(true);
    await user.click(screen.getByRole('button', { name: /^Weitere Aktionen/ }));
    expect(await screen.findByRole('menuitem', { name: 'Wiederherstellen' })).toBeInTheDocument();
  });
  it('delete: the page no longer shows the item', async () => {
    const user = userEvent.setup();
    open(`/items/${book.items.draft}`);
    swallow('delete_item');
    await menu(user, 'Löschen');
    await user.click(await screen.findByRole('button', { name: 'Endgültig löschen' }));
    await waitFor(() => expect(line()).toMatch(/^Löschen: Keine Antwort/));
    await waitFor(() => expect(screen.queryByRole('heading', { level: 1, name: /Kabelkanal/ })).toBeNull());
    expect(document.body.textContent).not.toContain(UNTRUE);
  });
  it('delete: its parent no longer lists it', async () => {
    const user = userEvent.setup();
    const { item } = book.run('create_item', { name: 'Abzweigdose 80 mm, grau', sku: 'D-0099', defaultUnitPriceMinor: 420, variantOfId: book.items.box }) as { item: { id: string } };
    open(`/items/${item.id}`);
    await screen.findByRole('heading', { level: 1, name: /grau/ });
    swallow('delete_item');
    await menu(user, 'Löschen');
    await user.click(await screen.findByRole('button', { name: 'Endgültig löschen' }));
    await waitFor(() => expect(screen.queryByRole('heading', { level: 1, name: /grau/ })).toBeNull());
    act(() => go(`/items/${book.items.box}?tab=stammdaten`));
    const variants = await screen.findByRole('table', { name: 'Varianten' });
    expect(within(variants).getByRole('link', { name: /weiss/ })).toBeInTheDocument();
    expect(within(variants).queryByRole('link', { name: /grau/ })).toBeNull();
  });
  it('a refused delete reads the page again too', async () => {
    const user = userEvent.setup();
    open(`/items/${book.items.draft}`);
    await screen.findByRole('heading', { level: 1, name: /Kabelkanal/ });
    between = (action) => (action === 'delete_item' ? REFUSED : undefined);
    await menu(user, 'Löschen');
    const before = writes('get_item').length;
    await user.click(await screen.findByRole('button', { name: 'Endgültig löschen' }));
    await waitFor(() => expect(line()).toMatch(/^Löschen: ./));
    await waitFor(() => expect(writes('get_item').length).toBeGreaterThan(before));
  });
  it('a field: what is stored stands, and the reason does not call it unchanged', async () => {
    const user = userEvent.setup();
    open(cable());
    swallow('update_item');
    await sku(user, 'K-9');
    await screen.findByText(READ_AGAIN);
    expect(stored(book.items.cable).sku).toBe('K-9');
    expect(document.body.textContent).not.toContain(UNTRUE);
  });
  it('the margin scheme and a warehouse row', async () => {
    const user = userEvent.setup();
    book.run('settings_set', { key: 'purchasing.margin_scheme', value: true });
    open(`${cable()}?tab=einkauf`);
    swallow('item_set_margin_scheme', 'item_site_set');
    await user.click(within(await screen.findByTestId('item-margin-scheme')).getByRole('button'));
    await within(screen.getByTestId('item-margin-scheme')).findByText(READ_AGAIN);
    expect(within(screen.getByTestId('item-margin-scheme')).getByRole('button', { pressed: true })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Lager' }));
    const sites = await screen.findByTestId('item-sites');
    await user.click(within(sites).getAllByRole('combobox')[1]!);
    await user.click((await screen.findAllByRole('option')).at(-1)!);
    await within(screen.getByTestId('item-sites')).findByText(READ_AGAIN);
    expect(document.body.textContent).not.toContain(UNTRUE);
  });
  it('the connection gone, the switch stays with its reason, and is current again once the page is', async () => {
    const user = userEvent.setup();
    book.run('settings_set', { key: 'purchasing.margin_scheme', value: true });
    open(`${cable()}?tab=einkauf`);
    const block = await screen.findByTestId('item-margin-scheme');
    let down = false;
    between = (action) => ((down ||= action === 'item_set_margin_scheme') ? LOST : undefined);
    await user.click(within(block).getByRole('button'));
    await within(screen.getByTestId('item-margin-scheme')).findByText(/Ob es gespeichert ist, ist offen/);
    between = null;
    book.run('item_set_margin_scheme', { itemId: book.items.cable, marginScheme: true });
    await user.click(screen.getAllByRole('button', { name: 'Erneut versuchen' })[0]!);
    await waitFor(() => expect(within(screen.getByTestId('item-margin-scheme')).getByRole('button', { pressed: true })).toBeInTheDocument());
  });
});

describe('a new item whose answer is lost', () => {
  const OPEN = 'Keine Antwort. Ob es gespeichert ist, ist offen.';
  const named = (name: string) => (book.run('list_items', { includeArchived: true }) as { items: Row[] }).items.filter((i) => String(i.name).startsWith(name));
  const type = async (user: ReturnType<typeof userEvent.setup>, field: string, text: string) => {
    if (screen.queryByRole('textbox', { name: field }) === null) await user.click(screen.getByRole('button', { name: new RegExp(`^${field}`) }));
    const box_ = screen.getByRole('textbox', { name: field });
    await user.clear(box_);
    await user.type(box_, `${text}{Enter}`);
  };
  const start = async () => {
    const user = userEvent.setup();
    open('/items/new');
    await waitFor(async () => expect(await screen.findByRole('textbox', { name: 'Name' })).toHaveFocus());
    return user;
  };
  const made = () => waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/items\/(?!new)/));

  it('it was made: said as open, and another name on the next try makes no second one', async () => {
    const user = await start();
    swallow('create_item');
    await type(user, 'Name', 'Klemme A');
    await screen.findByText(OPEN);
    between = null;
    await type(user, 'Name', 'Klemme B');
    await made();
    await waitFor(() => expect(named('Klemme').map((i) => i.name)).toEqual(['Klemme B']));
    expect(keys('create_item')).toBe(1);
  });
  it('it was made: what the engine refuses of the rest is said at the item', async () => {
    const user = await start();
    swallow('create_item');
    await type(user, 'Name', 'Klemme A');
    await screen.findByText(OPEN);
    between = (action) => (action === 'update_item' ? REFUSED : undefined);
    await type(user, 'Name', 'Klemme B');
    await made();
    await waitFor(() => expect(line()).toMatch(/^Klemme A: /));
    expect(named('Klemme').map((i) => i.name)).toEqual(['Klemme A']);
    expect(screen.getByRole('heading', { level: 1, name: /Klemme A/ })).toBeInTheDocument();
  });
  it('it never arrived: made now, once', async () => {
    const user = await start();
    between = (action) => (action === 'create_item' ? LOST : undefined);
    await type(user, 'Name', 'Klemme A');
    await screen.findByText(OPEN);
    between = null;
    await type(user, 'Name', 'Klemme B');
    await made();
    await waitFor(() => expect(named('Klemme').map((i) => i.name)).toEqual(['Klemme B']));
  });
  it('it never arrived and is refused now: what stands on the page is made at once', async () => {
    const user = await start();
    let asked = 0;
    between = (action) => (action === 'create_item' ? ((asked += 1), LOST) : undefined);
    await type(user, 'Artikelnummer', 'K-3250');
    await type(user, 'Name', 'Klemme A');
    await screen.findByText(OPEN);
    // Leaving the name tries once more; that one is over before the engine is back.
    await type(user, 'Artikelnummer', 'K-9');
    await waitFor(() => expect(asked).toBe(4));
    await wait(100);
    between = null;
    await type(user, 'Name', 'Klemme B');
    await made();
    expect(named('Klemme')).toMatchObject([{ name: 'Klemme B', sku: 'K-9' }]);
    expect(writes('update_item')).toHaveLength(0);
  });
  it('a field filled and emptied again is not stored a second time', async () => {
    const user = await start();
    await type(user, 'Artikelnummer', 'K-9');
    await user.click(screen.getByRole('button', { name: /^Artikelnummer/ }));
    await user.clear(screen.getByRole('textbox', { name: 'Artikelnummer' }));
    await user.keyboard('{Enter}');
    await type(user, 'Name', 'Klemme A');
    await made();
    await wait(100);
    expect(named('Klemme')).toHaveLength(1);
    expect(writes('update_item')).toHaveLength(0);
  });
  it('what waits while it is tried goes one after the other: one item, whatever comes first', async () => {
    const user = await start();
    const held = hold('create_item');
    await type(user, 'Name', 'Klemme A');
    await type(user, 'Artikelnummer', 'K-9');
    await type(user, 'Name', 'Klemme B');
    await type(user, 'Name', 'Klemme C');
    between = null;
    await held.release(REFUSED);
    await made();
    await waitFor(() => expect(named('Klemme')).toMatchObject([{ name: 'Klemme C', sku: 'K-9' }]));
    expect(named('Klemme')).toHaveLength(1);
  });
  it('a try that breaks off is said as open, and the next one goes', async () => {
    const user = await start();
    between = (action) => {
      if (action === 'create_item') throw new Error('broken');
      return undefined;
    };
    await type(user, 'Name', 'Klemme A');
    await screen.findByText(OPEN);
    between = null;
    await type(user, 'Name', 'Klemme B');
    await made();
    await waitFor(() => expect(named('Klemme').map((i) => i.name)).toEqual(['Klemme B']));
  });
  it('a refused one leaves nothing behind: the next try is made as it stands', async () => {
    const user = await start();
    await type(user, 'Artikelnummer', 'K-3250');
    await type(user, 'Name', 'Klemme A');
    await waitFor(() => expect(writes('create_item')).toHaveLength(1));
    await type(user, 'Artikelnummer', 'K-9');
    const before = writes('create_item').length;
    await type(user, 'Name', 'Klemme B');
    await made();
    expect(writes('create_item')).toHaveLength(before + 1);
    expect(writes('create_item').filter((c) => c.body.ok === true).map((c) => c.input.name)).toEqual(['Klemme B']);
    expect(named('Klemme')).toMatchObject([{ name: 'Klemme B', sku: 'K-9' }]);
  });
  it('what is typed while it is being made is stored over the desk of the new item', async () => {
    const user = await start();
    const held = hold('create_item');
    await type(user, 'Name', 'Klemme A');
    await type(user, 'Artikelnummer', 'K-9');
    let go_: () => void = () => undefined;
    const slow = new Promise<void>((r) => (go_ = r));
    const made_ = between!;
    between = (action, input) => (action === 'update_item' ? slow : made_(action, input));
    await held.release();
    await made();
    await waitFor(() => expect(writes('get_item').length).toBeGreaterThan(0));
    await wait(100);
    const before = writes('get_item').length;
    await act(async () => go_());
    await waitFor(() => expect(named('Klemme')).toMatchObject([{ sku: 'K-9' }]));
    await waitFor(() => expect(writes('get_item').length).toBeGreaterThan(before));
  });
});

describe('the act whose own figures take its form away', () => {
  it('a main supplier whose answers are lost is said on the line', () =>
    asDrawn(async () => {
      const user = userEvent.setup();
      open(`${cable()}?tab=einkauf`);
      await screen.findByRole('table', { name: 'Lieferanten' });
      swallow('supplier_price_rank_set');
      await main(user);
      await waitFor(() => expect(line()).toMatch(/^Beispiel Draht GmbH, Zum Hauptlieferanten machen: Keine Antwort/), { timeout: 4000 });
    }));
  it('everything moved off a shelf, the answer lost and the ledger not read, is said on the line', () =>
    asDrawn(async () => {
      const user = userEvent.setup();
      open(`${cable()}?tab=lager`);
      await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
      await user.click(screen.getByRole('button', { name: 'Umlagern' }));
      swallow('inventory_transfer');
      const lost = between!;
      let asked = 0;
      between = (a, i) => (a === 'inventory_movement_list' && writes('inventory_transfer').length > 0 && (asked += 1) === 1 ? LOST : lost(a, i));
      await user.click(screen.getAllByRole('button', { name: 'Umlagern' }).at(-1)!);
      await waitFor(() => expect(line()).toMatch(/^Gestell A, Fach 3, Umlagern: Keine Antwort/), { timeout: 4000 });
    }));
});

describe('the way back whose answer is lost', () => {
  it.each([
    ['a correction', 'inventory_adjust_reverse', (user: ReturnType<typeof userEvent.setup>) => correct(user, '80'), 0],
    ['a move', 'inventory_transfer', move4, 1],
  ] as const)('of %s: booked once, never called «nicht rückgängig», also pressed again', async (_, verb, start, first) => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await start(user);
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }).then(async (b) => (await waitFor(() => expect(b).toBeEnabled()), swallow(verb), b)));
    await waitFor(() => expect(line()).toMatch(/^Rückgängig machen: .*Keine Antwort/));
    between = null;
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(line()).toBe(''));
    expect(keys(verb)).toBe(1 + first);
    expect(onHand()).toBe(115);
    expect(await stockLine()).toContain('115 m');
    const shelf = (book.run('item_stock', { itemId: book.items.cable, on: bookToday() }) as { figures: { key: string; parts: Row[] }[] }).figures.find((f) => f.key === 'on_hand')!.parts.find((p) => /Gestell A/.test(String(p.name)))!;
    expect(shelf.onHand).toBe(83);
  });
  it('of a main supplier: decided once, the same act each time it is asked', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=einkauf`);
    await screen.findByRole('table', { name: 'Lieferanten' });
    await main(user);
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    await waitFor(() => expect(undo).toBeEnabled());
    const before = writes('supplier_price_rank_set').length;
    swallow('supplier_price_rank_set');
    await user.click(undo);
    await waitFor(() => expect(line()).toMatch(/^Rückgängig machen/));
    between = null;
    await user.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(line()).toBe(''));
    const backs = writes('supplier_price_rank_set').slice(before);
    expect(backs.length).toBeGreaterThan(1);
    expect(new Set(backs.map((c) => JSON.stringify([c.input.supplierContactIds, c.input.idempotencyKey]))).size).toBe(1);
    expect(ranking()).toEqual([book.suppliers[0], book.suppliers[1]]);
  });
  it('of a field: refused, it is said', async () => {
    const user = userEvent.setup();
    open(cable());
    await sku(user, 'K-9');
    await waitFor(() => expect(stored(book.items.cable).sku).toBe('K-9'));
    between = (action) => (action === 'update_item' ? REFUSED : undefined);
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(line()).toMatch(/Artikelnummer.*Rückgängig: ./));
    expect(stored(book.items.cable).sku).toBe('K-9');
  });
});

describe('one question, one key', () => {
  it('a new correction left while an older move is settled first says that it was not booked', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    swallow('inventory_transfer');
    const lost = between!;
    between = (action, input) => (action === 'inventory_movement_list' && writes('inventory_transfer').length > 0 ? LOST : lost(action, input));
    await move4(user);
    await screen.findByText(/^Keine Antwort\. Ob es gebucht ist/);
    await user.click(screen.getByRole('button', { name: 'Lassen' }));
    const held = hold('inventory_movement_list');
    await setTo(user, '70');
    await user.click(screen.getByRole('tab', { name: 'Stammdaten' }));
    between = null;
    await held.release();
    await waitFor(() => expect(line()).toMatch(/^4 m umgelagert/));
    await user.click(screen.getByRole('button', { name: /^Schliessen/ }));
    await waitFor(() => expect(line()).toMatch(/^Gestell A, Fach 3, Korrigieren: nicht gebucht/));
    expect(writes('inventory_adjust')).toHaveLength(0);
  });
  it('the same move wanted a second time: the first is said, the form stays, the next click books the second', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    swallow('inventory_transfer');
    const lost = between!;
    let asked = 0;
    between = (action, input) => (action === 'inventory_movement_list' && writes('inventory_transfer').length > 0 && (asked += 1) === 1 ? LOST : lost(action, input));
    await move4(user);
    await screen.findByText(/^Keine Antwort/);
    await user.click(screen.getByRole('button', { name: 'Lassen' }));
    between = null;
    await move4(user);
    await waitFor(() => expect(line()).toMatch(/^4 m umgelagert/));
    expect(keys('inventory_transfer')).toBe(1);
    expect(screen.getByRole('textbox', { name: /^Menge/ })).toHaveValue('4');
    await user.click(screen.getAllByRole('button', { name: 'Umlagern' }).at(-1)!);
    await waitFor(() => expect(keys('inventory_transfer')).toBe(2));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /^Menge/ })).toBeNull());
  });
  it('one that never arrived is over once it is booked: the next one is a new act', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    between = (action) => (action === 'inventory_transfer' ? LOST : undefined);
    await move4(user);
    await screen.findByText('Keine Antwort. Es wurde nichts gebucht.');
    between = null;
    await user.click(screen.getAllByRole('button', { name: 'Umlagern' }).at(-1)!);
    await waitFor(() => expect(line()).toMatch(/^4 m umgelagert/));
    await setTo(user, '70');
    await waitFor(() => expect(writes('inventory_adjust')).toHaveLength(1));
    await waitFor(() => expect(line()).toMatch(/korrigiert/));
    expect(onHand()).toBe(106);
  });
  it('one that arrived late after «nichts gebucht» is found before another booking goes out', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    const late: Row[] = [];
    between = (action, input) => {
      if (action !== 'inventory_transfer') return undefined;
      late.push(input);
      return LOST;
    };
    await move4(user);
    await screen.findByText('Keine Antwort. Es wurde nichts gebucht.');
    await user.click(screen.getByRole('button', { name: 'Lassen' }));
    between = null;
    book.rest('inventory_transfer', late[0]!);
    await readAgain();
    await move4(user);
    await waitFor(() => expect(line()).toMatch(/^4 m umgelagert/));
    expect(new Set([...late, ...writes('inventory_transfer').map((c) => c.input)].map((x) => x.idempotencyKey)).size).toBe(1);
    expect(screen.getByRole('textbox', { name: /^Menge/ })).toHaveValue('4');
  });
});

describe('every part of the page hears of every end', () => {
  it('a planning field shows what a copy stored, and passing through it writes nothing', async () => {
    const user = userEvent.setup();
    const at = (name: string) => (book.run('warehouse_list') as { warehouses: { id: string; name: string }[] }).warehouses.find((x) => x.name === name)!.id;
    const [win, chur] = [at('Winterthur'), at('Chur')];
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: win, reorderPointQty: 40 });
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: 5 });
    const now = () => (book.run('item_site_list', { itemId: book.items.cable }) as { sites: Row[] }).sites.find((s) => s.warehouseId === chur)!.reorderPointQty;
    open(`${cable()}?tab=lager`);
    await user.click(within(await screen.findByTestId(`item-site-${chur}`)).getByRole('button', { name: /Planung/ }));
    const field = () => within(screen.getByRole('group', { name: 'Planung Chur' })).getByRole('spinbutton', { name: /^Meldebestand/ });
    expect(field()).toHaveValue(5);
    await user.click(within(screen.getByTestId(`item-site-${win}`)).getByRole('button', { name: /übertragen/ }));
    const copy = await screen.findByRole('button', { name: 'Übertragen' });
    await waitFor(() => expect(copy).toBeEnabled());
    await user.click(copy);
    await waitFor(() => expect(field()).toHaveValue(40));
    await user.click(field());
    await user.tab();
    await wait(100);
    expect(writes('item_site_set')).toHaveLength(0);
    expect(now()).toBe(40);
    await user.clear(field());
    await user.type(field(), '12');
    await user.tab();
    await waitFor(() => expect(now()).toBe(12));
    await waitFor(() => expect(field()).toHaveValue(12));
    // Changed elsewhere meanwhile, any write on the page brings it in.
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: 7 });
    await correct(user, '80');
    await waitFor(() => expect(field()).toHaveValue(7));
  });
  it('a warehouse row whose tab is gone says its refusal on the line, and the page reads again', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await user.click(within(await screen.findByTestId('item-sites')).getAllByRole('combobox')[1]!);
    const held = hold('item_site_set');
    await user.click((await screen.findAllByRole('option')).at(-1)!);
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    const before = writes('get_item').length;
    await held.release(REFUSED);
    await waitFor(() => expect(line()).toMatch(/: ./));
    expect(writes('get_item').length).toBeGreaterThan(before);
  });
  it('the parts of a set whose tab is gone say their refusal on the line', async () => {
    const user = userEvent.setup();
    book.run('item_components_set', { itemId: book.items.service, components: [{ itemId: book.items.box, quantityMilli: 1000 }] });
    open(`/items/${book.items.service}?tab=stammdaten`);
    const set = await screen.findByTestId('item-set');
    const qty = within(set).getAllByRole('textbox')[0]!;
    await user.clear(qty);
    await user.type(qty, '3');
    const held = hold('item_components_set');
    await user.click(within(set).getAllByRole('button').find((b) => b.className.includes('btn--secondary'))!);
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    await held.release(REFUSED);
    await waitFor(() => expect(line()).toMatch(/: ./));
  });
  it('a field, an archive and their way back: the boxes ask for their figures again', async () => {
    const user = userEvent.setup();
    open(cable());
    await screen.findByRole('group', { name: 'Einkauf' });
    await wait(200);
    const asked = () => writes('item_stock').length;
    for (const go_ of [() => sku(user, 'K-9'), () => menu(user, 'Archivieren')]) {
      let before = asked();
      await go_();
      await waitFor(() => expect(asked()).toBeGreaterThan(before));
      await wait(200);
      before = asked();
      await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
      await waitFor(() => expect(asked()).toBeGreaterThan(before));
      await wait(200);
    }
    expect(stored(book.items.cable)).toMatchObject({ sku: 'K-3150', archived: false });
  });
  it('an answer read while a field is being stored does not put the old value back', async () => {
    const user = userEvent.setup();
    open(cable());
    await screen.findByRole('button', { name: 'Artikelnummer: K-3150' });
    const held = hold('update_item');
    await sku(user, 'K-9');
    await screen.findByRole('button', { name: 'Artikelnummer: K-9' });
    await readAgain();
    expect(screen.getByRole('button', { name: 'Artikelnummer: K-9' })).toBeInTheDocument();
    await held.release();
    await waitFor(() => expect(stored(book.items.cable).sku).toBe('K-9'));
  });
  it('without the engine every part keeps what stood and says so', async () => {
    const user = userEvent.setup();
    for (const [tab, verb, there] of [
      ['', 'get_item', () => screen.getByRole('heading', { level: 1, name: /Kabel/ })],
      ['', 'supplier_price_list', () => screen.getByRole('group', { name: 'Einkauf' })],
      ['?tab=lager', 'item_stock', () => screen.getByRole('button', { name: /^Gestell A, Fach 3:/ })],
    ] as const) {
      open(`${cable()}${tab}`);
      await waitFor(there);
      await wait(200);
      expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
      between = (action) => (action === verb ? LOST : undefined);
      await readAgain();
      expect((await screen.findAllByRole('button', { name: 'Erneut versuchen' })).length).toBeGreaterThan(0);
      there();
      between = null;
      await user.click(screen.getAllByRole('button', { name: 'Erneut versuchen' })[0]!);
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull());
      cleanup();
    }
  });
  it('a second transfer stands with its place in the opened row, and why it moved is said to be missing when it was not read', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await move4(user);
    await waitFor(() => expect(line()).toMatch(/^4 m umgelagert/));
    const inner = () => [...document.querySelectorAll('table table')].at(-1)!.textContent!;
    await waitFor(() => expect(inner().match(/nach Chur · Gestell B, Fach 1/g)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /^Menge/ })).toBeNull());
    await move4(user);
    await waitFor(() => expect(inner().match(/nach Chur · Gestell B, Fach 1/g)).toHaveLength(2));
    between = (action, input) => (action === 'inventory_movement_list' && Array.isArray(input.movementType) ? LOST : undefined);
    await readAgain();
    expect(await screen.findByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
    expect(inner().match(/nach Chur · Gestell B, Fach 1/g)).toHaveLength(2);
  });
});

/** The order of the cable's suppliers in the book. */
function ranking(): string[] {
  const rows = (book.run('supplier_price_list', { itemId: book.items.cable }) as { prices: { supplierContactId: string; rank: number | null }[] }).prices;
  return [...new Map(rows.filter((r) => r.rank !== null).map((r) => [r.supplierContactId, r.rank!] as const))].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

describe('nobody overwrites what they did not see', () => {
  const wh = (name: string) => (book.run('warehouse_list') as { warehouses: { id: string; name: string }[] }).warehouses.find((x) => x.name === name)!.id;
  const site = (id: string): Row | undefined => (book.run('item_site_list', { itemId: book.items.cable }) as { sites: Row[] }).sites.find((s) => s.warehouseId === id);
  const plan = (name: string) => within(screen.getByRole('group', { name: `Planung ${name}` }));
  const planField = (name: string, field: RegExp) => plan(name).getByRole('spinbutton', { name: field });
  const openPlan = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(within(await screen.findByTestId(`item-site-${wh(name)}`)).getByRole('button', { name: /Planung/ }));
    return waitFor(() => planField(name, /^Meldebestand/));
  };
  const elsewhere = (patch: Row) => void book.run('update_item', { itemId: book.items.cable, patch });
  const price = () => stored(book.items.cable).defaultUnitPriceMinor;
  const openPrice = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: /^Listenpreis: / }));
    return screen.getByRole('textbox', { name: 'Listenpreis' });
  };
  const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent);

  it('a field only opened and left writes nothing, whatever stands there by then', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    expect(await openPrice(user)).toHaveValue('1.50');
    elsewhere({ defaultUnitPriceMinor: 180 });
    await readAgain();
    await user.tab();
    await wait(100);
    expect(price()).toBe(180);
    expect(writes('update_item')).toHaveLength(0);
    expect(screen.getByRole('button', { name: /^Listenpreis: .*1\.80/ })).toBeInTheDocument();
  });
  it('a price typed over one that changed meanwhile is refused with the one that stands; Enter again puts it there, leaving does not', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    const f = await openPrice(user);
    elsewhere({ defaultUnitPriceMinor: 180 });
    await user.clear(f);
    await user.type(f, '1.60{Enter}');
    await waitFor(() => expect(alerts().join()).toMatch(/Nicht gespeichert, jetzt gilt CHF\s1\.80\sje\sm\.\s+Ersetzen/));
    expect(price()).toBe(180);
    expect(screen.getByRole('textbox', { name: 'Listenpreis' })).toHaveValue('1.60');
    await user.tab();
    await wait(100);
    expect(price()).toBe(180);
    expect(screen.getByRole('textbox', { name: 'Listenpreis' })).toHaveValue('1.60');
    await user.click(screen.getByRole('textbox', { name: 'Listenpreis' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(price()).toBe(160));
    expect(alerts()).toEqual([]);
    // Left for another field while it was on its way: what was typed is back in its box, the caret stays where the person is.
    await user.click(screen.getByRole('button', { name: /^Listenpreis: / }));
    elsewhere({ defaultUnitPriceMinor: 185 });
    await user.clear(screen.getByRole('textbox', { name: 'Listenpreis' }));
    await user.type(screen.getByRole('textbox', { name: 'Listenpreis' }), '1.65');
    await user.tab();
    await screen.findByRole('button', { name: 'Ersetzen' });
    expect(screen.getByRole('textbox', { name: 'Listenpreis' })).toHaveValue('1.65');
    expect(screen.getByRole('textbox', { name: 'Listenpreis' })).not.toHaveFocus();
    await user.click(screen.getByRole('textbox', { name: 'Listenpreis' }));
    await user.keyboard('{Escape}');
    expect(alerts()).toEqual([]);
    expect(price()).toBe(185);
    // Without a key, too: the act stands in the words, for the keyboard one step on.
    for (const [amount, press] of [[170, () => user.click(screen.getByRole('button', { name: 'Ersetzen' }))], [175, async () => (await user.tab(), await user.keyboard('{Enter}'))]] as const) {
      await user.click(screen.getByRole('button', { name: /^Listenpreis: / }));
      elsewhere({ defaultUnitPriceMinor: 190 });
      await user.clear(screen.getByRole('textbox', { name: 'Listenpreis' }));
      await user.type(screen.getByRole('textbox', { name: 'Listenpreis' }), `${amount / 100}{Enter}`);
      await screen.findByRole('button', { name: 'Ersetzen' });
      expect(price()).toBe(190);
      await press();
      await waitFor(() => expect(price()).toBe(amount));
      await waitFor(() => expect(alerts()).toEqual([]));
    }
  });
  it('a price does not land in a currency that changed meanwhile', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    const f = await openPrice(user);
    elsewhere({ currency: 'EUR' });
    await user.clear(f);
    await user.type(f, '1.60{Enter}');
    await waitFor(() => expect(alerts().join()).toMatch(/jetzt gilt EUR.1\.50/));
    expect([price(), stored(book.items.cable).currency]).toEqual([150, 'EUR']);
  });
  it('two values typed one after the other: the later one holds, also when the first is lost on its way', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    let first = true;
    let drop: (r: RestResponse) => void = () => undefined;
    between = (action) => {
      if (action !== 'update_item' || !first) return undefined;
      first = false;
      return new Promise<RestResponse>((r) => (drop = r));
    };
    for (const to of ['1.60', '1.70']) {
      const f = await openPrice(user);
      await user.clear(f);
      await user.type(f, `${to}{Enter}`);
      await screen.findByRole('button', { name: new RegExp(`^Listenpreis: .*${to.replace('.', '\\.')}`) });
    }
    await act(async () => drop(LOST));
    await waitFor(() => expect(price()).toBe(170));
    await wait(100);
    expect(alerts()).toEqual([]);
    expect(screen.getByRole('button', { name: /^Listenpreis: .*1\.70/ })).toBeInTheDocument();
  });
  it('the first of two refused: the second rests on what stood before it, and is stored', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    let first = true;
    let refuse: (r: RestResponse) => void = () => undefined;
    between = (action) => {
      if (action !== 'update_item' || !first) return undefined;
      first = false;
      return new Promise<RestResponse>((r) => (refuse = r));
    };
    for (const to of ['1.60', '1.70']) {
      const f = await openPrice(user);
      await user.clear(f);
      await user.type(f, `${to}{Enter}`);
    }
    await act(async () => refuse(REFUSED));
    await waitFor(() => expect(price()).toBe(170));
  });
  it('Ctrl+Z takes back what this person stored, not what somebody else stored since', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    const f = await openPrice(user);
    await user.clear(f);
    await user.type(f, '1.60{Enter}');
    await waitFor(() => expect(price()).toBe(160));
    elsewhere({ defaultUnitPriceMinor: 180 });
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(line()).toMatch(/Listenpreis.*Rückgängig: .*inzwischen geändert/));
    expect(price()).toBe(180);
  });
  it('Ctrl+Z pressed while the value is still on its way takes it back once it is stored', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=preise`);
    const held = hold('update_item');
    const f = await openPrice(user);
    await user.clear(f);
    await user.type(f, '1.60{Enter}');
    await user.keyboard('{Control>}z{/Control}');
    await wait(50);
    between = null;
    await held.release();
    await waitFor(() => expect(writes('update_item')).toHaveLength(2));
    await waitFor(() => expect(price()).toBe(150));
  });
  it('the main supplier: taken back only while the order still stands', async () => {
    const user = userEvent.setup();
    book.run('supplier_price_upsert', { supplierContactId: book.suppliers[2], itemId: book.items.cable, priceRappen: 90, currency: 'CHF', validFrom: '2026-12-01' });
    open(`${cable()}?tab=einkauf`);
    await screen.findByRole('table', { name: 'Lieferanten' });
    await main(user);
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    await waitFor(() => expect(undo).toBeEnabled());
    book.run('supplier_price_rank_set', { itemId: book.items.cable, supplierContactIds: [book.suppliers[2], book.suppliers[1], book.suppliers[0]] });
    await user.click(undo);
    await waitFor(() => expect(line()).toMatch(/^Nicht rückgängig gemacht: Beispiel Draht GmbH.*inzwischen geändert/));
    expect(ranking()).toEqual([book.suppliers[2], book.suppliers[1], book.suppliers[0]]);
  });
  it('the main supplier: chosen while somebody else changes the order: it goes to the head of that one, and back to it', async () => {
    const user = userEvent.setup();
    const [first, second, third] = book.suppliers;
    open(`${cable()}?tab=einkauf`);
    await screen.findByRole('table', { name: 'Lieferanten' });
    let once = true;
    between = (action) => {
      if (action === 'supplier_price_rank_set' && once) {
        once = false;
        book.run('supplier_price_rank_set', { itemId: book.items.cable, supplierContactIds: [third, first, second] });
      }
      return undefined;
    };
    await main(user);
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    expect(ranking()).toEqual([second, third, first]);
    await waitFor(() => expect(undo).toBeEnabled());
    await user.click(undo);
    await waitFor(() => expect(ranking()).toEqual([third, first, second]));
  });
  it('a planning field typed twice while the first is on its way: the later one holds', async () => {
    const user = userEvent.setup();
    const chur = wh('Chur');
    open(`${cable()}?tab=lager`);
    await openPlan(user, 'Chur');
    const f = () => planField('Chur', /^Meldebestand/);
    let first = true;
    let drop: (r: RestResponse) => void = () => undefined;
    between = (action) => {
      if (action !== 'item_site_set' || !first) return undefined;
      first = false;
      return new Promise<RestResponse>((r) => (drop = r));
    };
    await user.type(f(), '10');
    await user.tab();
    expect(f()).toHaveValue(10);
    await user.clear(f());
    await user.type(f(), '12');
    await user.tab();
    await wait(50);
    expect(site(chur)?.reorderPointQty ?? null).toBeNull();
    await act(async () => drop(LOST));
    await waitFor(() => expect(site(chur)?.reorderPointQty).toBe(12));
    await wait(100);
    expect(f()).toHaveValue(12);
    expect(alerts()).toEqual([]);
  });
  it('a planning value that was not stored does not stand as if it were, and says why', async () => {
    const user = userEvent.setup();
    const chur = wh('Chur');
    open(`${cable()}?tab=lager`);
    await openPlan(user, 'Chur');
    const f = () => planField('Chur', /^Meldebestand/);
    between = (action) => (action === 'item_site_set' ? REFUSED : undefined);
    await user.type(f(), '10');
    await user.tab();
    await waitFor(() => expect(alerts().join()).toMatch(/«10» nicht gespeichert: ./));
    expect(f()).toHaveValue(null);
    expect(f()).toHaveAccessibleDescription(/«10» nicht gespeichert/);
    between = null;
    await user.type(f(), '11');
    await user.tab();
    await waitFor(() => expect(site(chur)?.reorderPointQty).toBe(11));
    await waitFor(() => expect(alerts()).toEqual([]));
  });
  it('a planning value changed elsewhere meanwhile is not overwritten', async () => {
    const user = userEvent.setup();
    const chur = wh('Chur');
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: 5 });
    open(`${cable()}?tab=lager`);
    const f = await openPlan(user, 'Chur');
    await waitFor(() => expect(f).toHaveValue(5));
    await user.clear(f);
    await user.type(f, '12');
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: 7 });
    await user.tab();
    await waitFor(() => expect(alerts().join()).toMatch(/Nicht gespeichert, jetzt gilt 7\./));
    expect(site(chur)!.reorderPointQty).toBe(7);
    expect(planField('Chur', /^Meldebestand/)).toHaveValue(12);
  });
  it('a copy lost and asked again after its source changed copies the new values, and its preview follows them', async () => {
    const user = userEvent.setup();
    const [win, chur] = [wh('Winterthur'), wh('Chur')];
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: win, reorderPointQty: 40 });
    open(`${cable()}?tab=lager`);
    await user.click(within(await screen.findByTestId(`item-site-${win}`)).getByRole('button', { name: /übertragen/ }));
    const copy = () => screen.getByRole('button', { name: 'Übertragen' });
    await waitFor(() => expect(copy()).toBeEnabled());
    between = (action, input) => {
      if (action !== 'item_copy_to_sites' || input.dryRun === true) return undefined;
      calls.push({ action, input, body: book.rest(action, input).body as unknown as Row });
      return LOST;
    };
    await user.click(copy());
    await screen.findByText(READ_AGAIN);
    between = null;
    await waitFor(() => expect(screen.getByTestId(`item-site-copy-outcome-${chur}`)).toHaveTextContent('Schon gleich'));
    const f = await openPlan(user, 'Winterthur');
    await user.clear(f);
    await user.type(f, '50');
    await user.tab();
    await waitFor(() => expect(screen.getByTestId(`item-site-copy-outcome-${chur}`)).toHaveTextContent('Wird überschrieben'));
    await waitFor(() => expect(copy()).toBeEnabled());
    await user.click(copy());
    await waitFor(() => expect(site(chur)!.reorderPointQty).toBe(50));
  });
  it('a planning value somebody else changed meanwhile stays in its box, Enter or «Ersetzen» puts it over theirs, leaving does not, Escape gives it up', async () => {
    const user = userEvent.setup();
    const chur = wh('Chur');
    const set = (n: number) => void book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: n });
    set(40);
    open(`${cable()}?tab=lager`);
    await openPlan(user, 'Chur');
    const f = () => planField('Chur', /^Meldebestand/);
    await waitFor(() => expect(f()).toHaveValue(40));
    await user.clear(f());
    await user.type(f(), '70');
    set(45);
    await user.tab();
    await waitFor(() => expect(f()).toHaveAccessibleDescription('Nicht gespeichert, jetzt gilt 45. Ersetzen'));
    expect(f()).toHaveValue(70);
    expect(site(chur)?.reorderPointQty).toBe(45);
    const sent = writes('item_site_set').length;
    await user.click(f());
    await user.tab();
    await wait(100);
    expect([site(chur)?.reorderPointQty, writes('item_site_set').length]).toEqual([45, sent]);
    // A third one meanwhile: the words name it before Enter can put anything over it.
    set(50);
    await user.click(f());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(f()).toHaveAccessibleDescription('Nicht gespeichert, jetzt gilt 50. Ersetzen'));
    expect(site(chur)?.reorderPointQty).toBe(50);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(site(chur)?.reorderPointQty).toBe(70));
    await waitFor(() => expect(alerts()).toEqual([]));
    set(80);
    await user.clear(f());
    await user.type(f(), '90{Enter}');
    await waitFor(() => expect(f()).toHaveAccessibleDescription(/jetzt gilt 80/));
    await user.tab();
    await user.click(screen.getByRole('button', { name: 'Ersetzen' }));
    await waitFor(() => expect(site(chur)?.reorderPointQty).toBe(90));
    await waitFor(() => expect(alerts()).toEqual([]));
    set(80);
    await user.clear(f());
    await user.type(f(), '91{Enter}');
    await waitFor(() => expect(f()).toHaveAccessibleDescription(/jetzt gilt 80/));
    await user.keyboard('{Escape}');
    expect(f()).toHaveValue(80);
    expect(alerts()).toEqual([]);
    await user.tab();
    await wait(100);
    expect(site(chur)?.reorderPointQty).toBe(80);
  });
  it('a copy is refused when its source changed after the preview', async () => {
    const user = userEvent.setup();
    const [win, chur] = [wh('Winterthur'), wh('Chur')];
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: win, reorderPointQty: 40 });
    open(`${cable()}?tab=lager`);
    await user.click(within(await screen.findByTestId(`item-site-${win}`)).getByRole('button', { name: /übertragen/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Übertragen' })).toBeEnabled());
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: win, reorderPointQty: 60 });
    await user.click(screen.getByRole('button', { name: 'Übertragen' }));
    await waitFor(() => expect(alerts().join()).toMatch(/inzwischen geändert/));
    expect(site(chur)?.reorderPointQty ?? null).toBeNull();
  });
  it('the parts of a set: what somebody else saved meanwhile is not replaced, and stands there then', async () => {
    const user = userEvent.setup();
    const set = (qty: number) => book.run('item_components_set', { itemId: book.items.service, components: [{ itemId: book.items.box, quantityMilli: qty * 1000 }] });
    set(1);
    open(`/items/${book.items.service}?tab=stammdaten`);
    const qty = await screen.findByRole('textbox', { name: /^Menge/ });
    await user.clear(qty);
    await user.type(qty, '5');
    set(3);
    await user.click(within(screen.getByTestId('item-set')).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(alerts().join()).toMatch(/Die Teile wurden inzwischen geändert/));
    expect(screen.getByRole('textbox', { name: /^Menge/ })).toHaveValue('3');
    expect((book.run('get_item', { itemId: book.items.service }) as { components: Row[] }).components[0]!.quantityMilli).toBe(3000);
  });
});

/** The proofs of critic 19 (24.12.2026). */
describe('what was read back, and which try may speak', () => {
  const wh = (name: string) => (book.run('warehouse_list') as { warehouses: { id: string; name: string }[] }).warehouses.find((x) => x.name === name)!.id;
  const elsewhere = (patch: Row) => void book.run('update_item', { itemId: book.items.cable, patch });
  const price = () => stored(book.items.cable).defaultUnitPriceMinor;
  const field = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${name}: `) }));
    return screen.getByRole('textbox', { name });
  };
  const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent);
  const BUSY: RestResponse = { status: 503, body: { ok: false, error: 'store_busy', retryable: true } } as unknown as RestResponse;

  it('a price stored here does not cover a later one for ever when another part of the page could not be read', async () => {
    const user = userEvent.setup();
    open(cable());
    const f = await field(user, 'Listenpreis');
    between = (action) => (action === 'item_sales_summary' ? LOST : undefined);
    await user.clear(f);
    await user.type(f, '1.60{Enter}');
    await waitFor(() => expect(price()).toBe(160));
    await wait(200);
    between = null;
    elsewhere({ defaultUnitPriceMinor: 199 });
    await act(async () => go('/sales-orders'));
    await act(async () => go(cable()));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Listenpreis: .*1\.99/ })).toBeInTheDocument());
    await waitFor(() => expect(box('Preise').textContent).not.toContain('Wird geladen'));
    expect(box('Preise').textContent).toContain('1.99');
  });
  it('nor does a planning value', async () => {
    const user = userEvent.setup();
    const chur = wh('Chur');
    const plan = async () => {
      await user.click(within(await screen.findByTestId(`item-site-${chur}`)).getByRole('button', { name: /Planung/ }));
      return within(screen.getByRole('group', { name: 'Planung Chur' })).getByRole('spinbutton', { name: /^Meldebestand/ });
    };
    open(`${cable()}?tab=lager`);
    const f = await plan();
    await user.clear(f);
    await user.type(f, '10');
    between = (action) => (action === 'item_resolve' ? LOST : undefined);
    await user.tab();
    await waitFor(() => expect(writes('item_site_set')).toHaveLength(1));
    await wait(200);
    between = null;
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: 70 });
    await act(async () => go('/sales-orders'));
    await act(async () => go(`${cable()}?tab=lager`));
    expect(await plan()).toHaveValue(70);
  });
  it('an older try refused late does not come back over a newer one that was stored', async () => {
    const user = userEvent.setup();
    open(cable());
    let n = 0;
    let free: () => void = () => undefined;
    between = (action) => (action === 'update_item' && (n += 1) === 1 ? new Promise((r) => (free = () => r(BUSY))) : undefined);
    const f = await field(user, 'Listenpreis');
    await user.clear(f);
    await user.type(f, '1.60{Enter}');
    const g = await field(user, 'Listenpreis');
    await user.clear(g);
    await user.type(g, '1.90{Enter}');
    await act(async () => free());
    await waitFor(() => expect(price()).toBe(190));
    await wait(200);
    expect(line()).toContain('Listenpreis');
    await user.tab();
    await wait(200);
    expect(price()).toBe(190);
    expect(screen.getByRole('button', { name: /^Listenpreis: .*1\.90/ })).toBeInTheDocument();
  });
  it('nor into the field while something else is being typed there', async () => {
    const user = userEvent.setup();
    open(cable());
    let free: () => void = () => undefined;
    between = (action) => (action === 'update_item' ? new Promise((r) => (free = () => r(BUSY))) : undefined);
    const f = await field(user, 'Artikelnummer');
    await user.clear(f);
    await user.type(f, 'AAA{Enter}');
    const g = await field(user, 'Artikelnummer');
    await user.clear(g);
    await user.type(g, 'CC');
    await act(async () => free());
    await wait(200);
    expect(screen.getByRole('textbox', { name: 'Artikelnummer' })).toHaveValue('CC');
    expect(line()).toContain('Artikelnummer');
  });
  it('what is typed on in the box of a refused value keeps its words, and leaving it still stores nothing', async () => {
    const user = userEvent.setup();
    open(cable());
    const f = await field(user, 'Artikelnummer');
    elsewhere({ sku: 'K-2' });
    await user.clear(f);
    await user.type(f, 'MINE{Enter}');
    await screen.findByRole('button', { name: 'Ersetzen' });
    const sent = writes('update_item').length;
    await user.type(screen.getByRole('textbox', { name: 'Artikelnummer' }), 'X');
    expect(alerts().join()).toContain('jetzt gilt K-2');
    await user.tab();
    await user.tab();
    await wait(200);
    expect([stored(book.items.cable).sku, writes('update_item').length]).toEqual(['K-2', sent]);
  });
  it('a long text that stands meanwhile is shown by its beginning before it can be replaced', async () => {
    const user = userEvent.setup();
    open(cable());
    const f = await field(user, 'Artikelnummer');
    elsewhere({ sku: `ANFANG-${'x'.repeat(50)}` });
    await user.clear(f);
    await user.type(f, 'MINE{Enter}');
    await screen.findByRole('button', { name: 'Ersetzen' });
    expect(alerts().join()).toMatch(/jetzt gilt ANFANG-x+…/);
  });
  it('a planning value read again meanwhile: «Ersetzen» puts it over the one the words name', async () => {
    const user = userEvent.setup();
    const chur = wh('Chur');
    const set = (n: number) => void book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: n });
    set(40);
    open(`${cable()}?tab=lager`);
    await user.click(within(await screen.findByTestId(`item-site-${chur}`)).getByRole('button', { name: /Planung/ }));
    const f = () => within(screen.getByRole('group', { name: 'Planung Chur' })).getByRole('spinbutton', { name: /^Meldebestand/ });
    await waitFor(() => expect(f()).toHaveValue(40));
    await user.clear(f());
    await user.type(f(), '70');
    set(45);
    await user.tab();
    await waitFor(() => expect(f()).toHaveAccessibleDescription(/jetzt gilt 45/));
    set(50);
    await readAgain();
    expect(f()).toHaveAccessibleDescription(/jetzt gilt 50/);
    await user.click(screen.getByRole('button', { name: 'Ersetzen' }));
    await wait(200);
    expect((book.run('item_site_list', { itemId: book.items.cable }) as { sites: Row[] }).sites.find((x) => x.warehouseId === chur)?.reorderPointQty).toBe(70);
  });
  /** The proofs of critic 21: the engine holds the new value, and only a read around it was lost or came late. */
  describe('a planning value that was stored goes on standing', () => {
    const start = async (user: ReturnType<typeof userEvent.setup>) => {
      const chur = wh('Chur');
      book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, reorderPointQty: 20 });
      open(`${cable()}?tab=lager`);
      await user.click(within(await screen.findByTestId(`item-site-${chur}`)).getByRole('button', { name: /Planung/ }));
      const f = (name: RegExp) => within(screen.getByRole('group', { name: 'Planung Chur' })).getByRole('spinbutton', { name });
      const type = async (name: RegExp, to: string) => {
        await user.clear(f(name));
        await user.type(f(name), to);
        await user.tab();
      };
      await waitFor(() => expect(f(/^Meldebestand/)).toHaveValue(20));
      const site = () => (book.run('item_site_list', { itemId: book.items.cable }) as { sites: Row[] }).sites.find((x) => x.warehouseId === chur)!;
      return { f, type, site };
    };
    it('when the names of the warehouses are lost after it, and the next one is stored', async () => {
      const user = userEvent.setup();
      const { f, type, site } = await start(user);
      between = (action) => (action === 'warehouse_list' ? LOST : undefined);
      await type(/^Meldebestand/, '35');
      await waitFor(() => expect(site().reorderPointQty).toBe(35));
      await wait(200);
      expect(f(/^Meldebestand/)).toHaveValue(35);
      await type(/^Meldebestand/, '40');
      await waitFor(() => expect(site().reorderPointQty).toBe(40));
      await wait(200);
      expect(f(/^Meldebestand/)).toHaveValue(40);
    });
    it('when its read comes late and the read of the next one is lost', async () => {
      const user = userEvent.setup();
      const { f, type, site } = await start(user);
      let gone = false;
      let lost = 0;
      const late: (() => void)[] = [];
      between = (action) => (action !== 'item_site_list' ? undefined : gone ? ((lost += 1), LOST) : new Promise<void>((r) => late.push(r)));
      await type(/^Meldebestand/, '35');
      await waitFor(() => expect(late.length).toBeGreaterThan(0));
      gone = true;
      await type(/^(Mindestbestand|Sicherheitsbestand)/, '7');
      await waitFor(() => expect(lost).toBeGreaterThan(0));
      await act(async () => late.forEach((free) => free()));
      await wait(200);
      expect(site().reorderPointQty).toBe(35);
      expect(f(/^Meldebestand/)).toHaveValue(35);
      expect(f(/^(Mindestbestand|Sicherheitsbestand)/)).toHaveValue(7);
    });
  });
  it('an item and its figures that never agree are said, and asking ends', async () => {
    let n = 0;
    between = (action, input) => {
      if (action !== 'get_item') return undefined;
      const res = book.rest(action, input) as unknown as RestResponse;
      const body = JSON.parse(JSON.stringify(res.body)) as { item: Row };
      body.item.defaultUnitPriceMinor = (n += 1) % 2 === 0 ? 150 : 151;
      return { ...res, body } as unknown as RestResponse;
    };
    open(cable());
    await waitFor(() => expect(within(box('Preise')).getAllByRole('button', { name: 'Erneut versuchen' }).length).toBeGreaterThan(0), { timeout: 4000 });
    const asked = n;
    await wait(500);
    expect(n).toBe(asked);
  });
});

/** The proofs of critic 19 (24.12.2026): a lot is blocked for the whole company, so nobody releases what they did not see. */
describe('a lot blocked or released', () => {
  const status = (lotId: string) => (book.run('lot_get', { lotId }) as { lot: { status: string } }).lot.status;
  const glue = () => {
    const id = (book.run('create_item', { name: 'Klebstoff', sku: 'KL-1', defaultUnitPriceMinor: 900, kind: 'product', unit: 'piece', stockType: 'stocked' }) as { item: { id: string } }).item.id;
    book.run('item_set_tracking_mode', { itemId: id, mode: 'lot' });
    const lotId = (book.run('lot_create', { itemId: id, number: 'L-1' }) as { lot: { id: string } }).lot.id;
    const locationId = (book.run('location_list') as { locations: { id: string; name: string }[] }).locations.find((l) => l.name === 'Gestell A, Fach 3')!.id;
    book.run('stock_move', { itemId: id, reason: 'receipt', locationId, qty: 10, unitCostMinor: 100, lotId, movedAt: '2026-02-01' });
    return { id, lotId };
  };
  const at = async (user: ReturnType<typeof userEvent.setup>, id: string, act_: string) => {
    open(`/items/${id}?tab=lager`);
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3 L-1:/ }));
    return screen.findByRole('button', { name: act_ });
  };
  const CHANGED = 'Jemand hat den Stand dieser Charge inzwischen geändert.';
  for (const [first, act_] of [['held', 'Freigeben'], ['open', 'Sperren']] as const)
    it(`${act_}: found expired by somebody else meanwhile, it stays expired`, async () => {
      const user = userEvent.setup();
      const { id, lotId } = glue();
      book.run('lot_set_status', { lotId, status: first });
      const b = await at(user, id, act_);
      book.run('lot_set_status', { lotId, status: 'expired' });
      await user.click(b);
      await waitFor(() => expect(document.body.textContent).toContain(CHANGED));
      expect(status(lotId)).toBe('expired');
      expect(writes('lot_set_status')).toHaveLength(0);
    });
  it('the way back runs only while the status is still the one it set', async () => {
    const user = userEvent.setup();
    const { id, lotId } = glue();
    await user.click(await at(user, id, 'Sperren'));
    const undo = await screen.findByRole('button', { name: 'Rückgängig' });
    book.run('lot_set_status', { lotId, status: 'expired' });
    await user.click(undo);
    await waitFor(() => expect(line()).toContain(CHANGED));
    expect(status(lotId)).toBe('expired');
  });
  it('the way back whose answer was lost is asked again and is done', async () => {
    const user = userEvent.setup();
    const { id, lotId } = glue();
    await user.click(await at(user, id, 'Sperren'));
    swallow('lot_set_status');
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(status(lotId)).toBe('open'));
    await wait(900);
    between = null;
    const again = screen.queryByRole('button', { name: 'Rückgängig' });
    if (again !== null) await user.click(again);
    await waitFor(() => expect(line()).toBe(''));
    expect(status(lotId)).toBe('open');
  });
  it('a double click blocks it once', async () => {
    const user = userEvent.setup();
    const { id, lotId } = glue();
    await user.dblClick(await at(user, id, 'Sperren'));
    await wait(400);
    expect(writes('lot_set_status').map((c) => c.input.status)).toEqual(['held']);
    expect(status(lotId)).toBe('held');
  });
  it('a lot that cannot be looked at is not changed', async () => {
    const user = userEvent.setup();
    const { id, lotId } = glue();
    const b = await at(user, id, 'Sperren');
    between = (action) => (action === 'lot_get' ? LOST : undefined);
    await user.click(b);
    await waitFor(() => expect(document.body.textContent).toContain('Der Stand liess sich nicht nochmals lesen.'));
    expect(status(lotId)).toBe('open');
  });
});

describe('a new item, and the person goes on', () => {
  const named = (name: string) => (book.run('list_items', { includeArchived: true }) as { items: Row[] }).items.filter((i) => i.name === name);
  const typeName = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await waitFor(async () => expect(await screen.findByRole('textbox', { name: 'Name' })).toHaveFocus());
    await user.type(screen.getByRole('textbox', { name: 'Name' }), `${name}{Enter}`);
  };
  it.each(['/items/cable', '/sales-orders'])('made after they opened %s: it does not pull them back', async (to) => {
    const user = userEvent.setup();
    const there = to === '/sales-orders' ? to : cable();
    open('/items/new');
    const held = hold('create_item');
    await typeName(user, 'Klemme A');
    await act(async () => go(there));
    await wait(100);
    await held.release();
    await waitFor(() => expect(named('Klemme A')).toHaveLength(1));
    await wait(200);
    expect(screen.getByTestId('where')).toHaveTextContent(there);
  });
  it('lost, left and typed again: the same name is the same item, another name another one', async () => {
    const user = userEvent.setup();
    open('/items/new');
    swallow('create_item');
    await typeName(user, 'Klemme A');
    await screen.findByText(/^Keine Antwort/);
    between = null;
    await act(async () => go(cable()));
    await screen.findByRole('heading', { level: 1, name: /Kabel/ });
    await act(async () => go('/items/new'));
    await typeName(user, 'Klemme A');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/items\/(?!new)/));
    expect(named('Klemme A')).toHaveLength(1);

    await act(async () => go('/items/new'));
    swallow('create_item');
    await typeName(user, 'Klemme C');
    await screen.findByText(/^Keine Antwort/);
    between = null;
    await act(async () => go(cable()));
    await screen.findByRole('heading', { level: 1, name: /Kabel/ });
    await act(async () => go('/items/new'));
    await typeName(user, 'Klemme D');
    await waitFor(() => expect(named('Klemme D')).toHaveLength(1));
    expect(named('Klemme C')).toHaveLength(1);
  });
});

describe('what cannot be read says so', () => {
  it('the reasons of a correction: nothing claims that a booking is open, and they can be asked again', async () => {
    const user = userEvent.setup();
    open(`${cable()}?tab=lager`);
    await user.click(await screen.findByRole('button', { name: /^Gestell A, Fach 3:/ }));
    between = (action) => (action === 'inventory_reason_list' ? LOST : undefined);
    await user.click(await screen.findByRole('button', { name: 'Korrigieren' }));
    const again = await screen.findByRole('button', { name: 'Erneut versuchen' });
    expect(document.body.textContent).not.toContain('Ob es gebucht ist');
    between = null;
    await user.click(again);
    await waitFor(() => expect(screen.getByRole('combobox', { name: /Grund/ })).toHaveTextContent('Zähldifferenz'));
    expect(screen.queryByRole('button', { name: 'Erneut versuchen' })).toBeNull();
  });
  it('the planning of a warehouse: its supplier does not look like none', async () => {
    const user = userEvent.setup();
    const chur = (book.run('warehouse_list') as { warehouses: { id: string; name: string }[] }).warehouses.find((x) => x.name === 'Chur')!.id;
    book.run('item_site_set', { itemId: book.items.cable, warehouseId: chur, preferredSupplierId: book.suppliers[1] });
    open(`${cable()}?tab=lager`);
    await screen.findByTestId(`item-site-${chur}`);
    await wait(100);
    between = (action) => (['list_contacts', 'item_resolve', 'location_list'].includes(action) ? LOST : undefined);
    await user.click(within(screen.getByTestId(`item-site-${chur}`)).getByRole('button', { name: /Planung/ }));
    const plan = within(await screen.findByRole('group', { name: 'Planung Chur' }));
    expect(await plan.findByRole('alert')).toBeInTheDocument();
    expect(plan.getByRole('combobox', { name: /Lieferant/ })).not.toHaveTextContent('Keine');
    between = null;
    await user.click(plan.getByRole('button', { name: 'Erneut versuchen' }));
    await waitFor(() => expect(plan.getByRole('combobox', { name: /Lieferant/ })).toHaveTextContent('Beispiel Draht GmbH'));
  });
  it('categories, accounts and codes, and what this person may see', async () => {
    between = (action) => (['item_categories_list', 'list_accounts', 'vat_codes', 'whoami'].includes(action) ? LOST : undefined);
    open(`${cable()}?tab=stammdaten`);
    await screen.findByRole('heading', { level: 1, name: /Kabel/ });
    const rows = () => [...document.querySelectorAll('.ipage-sheet__row')].map((r) => r.textContent ?? '');
    await waitFor(() => expect(rows().filter((x) => /^(Kategorie|Ertragskonto|MWST)/.test(x) && x.includes('nicht geladen')).length).toBeGreaterThan(1));
    expect(screen.getAllByRole('button', { name: 'Erneut versuchen' }).length).toBeGreaterThan(1);
  });
});

describe('while nobody has said whether this person may see costs, and when they may not', () => {
  /** What only a cost can be on this item: its typed cost, what its suppliers ask, and the margin from it. */
  const COSTS = /0\.80|0\.76|0\.84|46\.7|\bMarge\b.*%/;
  it.each(['wait', 'no'] as const)('%s: no tab shows one, and nobody asks for one', async (state) => {
    between = (action, input) => {
      if (action !== 'whoami') return undefined;
      if (state === 'wait') return new Promise(() => undefined);
      const res = book.rest(action, input) as unknown as RestResponse;
      const can = (res.body as unknown as { capabilities: string[] }).capabilities.filter((c) => c !== 'read_books');
      return { ...res, body: { ...res.body, capabilities: can } } as RestResponse;
    };
    for (const tab of ['artikel', 'lager', 'planung', 'einkauf', 'preise', 'verkauf', 'kosten', 'stammdaten']) {
      open(`${cable()}?tab=${tab}`);
      await screen.findByRole('heading', { level: 1, name: /Kabel/ });
      await wait(150);
      expect([tab, COSTS.exec(document.body.textContent ?? '')?.[0]]).toEqual([tab, undefined]);
      if (tab === 'kosten') expect(document.querySelector('.ipage-tab [class*=skeleton]'), 'no place held for a figure nobody may see').toBeNull();
      cleanup();
    }
    expect(calls.map((c) => c.action).filter((a) => /supplier_price|valuation|price_trend|item_cost/.test(a))).toEqual([]);
  });
});
