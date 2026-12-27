/** Critic r1 on the lists of offers and documents on the shared table: real engine, real components. Invented data only. */
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { Documents } from '../Documents/Documents';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import { MainAct } from '../Documents/page/PageHead';
import SalesOrders from '../SalesOrders';
import { Quotes } from './Quotes';

const line = (unitPriceMinor: number) => ({ description: 'Konzept', quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' });
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

let address = '';
function Where() {
  const l = useLocation();
  address = `${l.pathname}${l.search}`;
  return null;
}

function show(b: EngineBook, page: 'offers' | 'documents' | 'orders', { at = '/', prefs = {} }: { at?: string; prefs?: Record<string, string> } = {}) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  return render(
    <TillClientProvider client={new TillClient(b.transport)}>
      <I18nProvider>
        <MemoryRouter initialEntries={[at]}>
          <WorkspaceProvider initialId={b.workspaceId}>
            <PrefsProvider store={store}>
              <CapabilitiesProvider>
                <Where />
                {page === 'offers' ? <Quotes /> : page === 'documents' ? <Documents /> : <SalesOrders />}
              </CapabilitiesProvider>
            </PrefsProvider>
          </WorkspaceProvider>
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
}

function offer(b: EngineBook, price: number, ...then: string[]): Row {
  const quoteId = (b.must('quotes_create', { contactId: b.contactId, validUntil: '2099-12-31', lines: [line(price)] }).document as Row).id as string;
  for (const verb of then) b.must(verb, { quoteId });
  return b.must('quotes_get', { quoteId }).document as Row;
}
/** Time passes: the offer was good until a day that is over. The nightly sweep has not run. */
const runOut = (b: EngineBook, o: Row) => b.store.db.prepare('UPDATE document SET valid_until = ? WHERE id = ?').run('2026-01-31', o.id);

const rowOf = async (text: string) => (await screen.findByText(text)).closest('tr') as HTMLElement;
const numbers = () => [...document.querySelectorAll('tr.data-table-row [data-col="number"]')].map((c) => c.textContent);
const cell = (row: HTMLElement, col: string) => (row.querySelector(`[data-col="${col}"]`)?.textContent ?? '').replace(/\s+/g, ' ').trim();

beforeEach(() => {
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('found in round 1, repaired', () => {
  it('M1: an offer whose day is over says the same in Belege as in Offerten', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send');
    runOut(b, o);
    show(b, 'offers');
    expect(cell(await rowOf(o.number as string), 'status')).toBe('Abgelaufen');
    cleanup();
    show(b, 'documents');
    expect(cell(await rowOf(o.number as string), 'status')).toBe('Abgelaufen');
  }, 20000);

  it('M3: with the filters in the heads switched off, offers can still be narrowed to a state', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send', 'quotes_accept');
    show(b, 'offers', { prefs: { 'tables.header_filter': 'off' } });
    await rowOf(o.number as string);
    await userEvent.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toContain('Angenommen');
  }, 20000);

  it('M3: with the filters in the heads switched off, documents can still be narrowed to a kind', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send');
    show(b, 'documents', { prefs: { 'tables.header_filter': 'off' } });
    await rowOf(o.number as string);
    expect(screen.queryByRole('button', { name: 'Filter hinzufügen' })).not.toBeNull();
  }, 20000);

  it('L1: a link that names a kind shows that kind, whatever the head of the column remembers', async () => {
    const b = engineBook();
    offer(b, 100000, 'quotes_send');
    b.draft([line(5000)]);
    localStorage.setItem('till.head.documents', JSON.stringify({ filters: { type: 'Offerte' }, sort: null }));
    show(b, 'documents', { at: '/documents?type=invoice' });
    await waitFor(() => expect(b.asked.some((a) => a.verb === 'list_documents' && a.input.type === 'invoice')).toBe(true));
    await wait(600);
    expect(numbers()).toHaveLength(1);
  }, 20000);

  it('L2: the funnel of the number calls a draft what its row calls it', async () => {
    const b = engineBook();
    offer(b, 100000);
    show(b, 'offers');
    expect(cell(await rowOf('(Entwurf)'), 'number')).toBe('(Entwurf)');
    await userEvent.click(screen.getByRole('button', { name: /Filter.*Nummer|Nummer.*[Ff]ilter/ }));
    await wait(100);
    expect(screen.queryByText('Leer')).toBeNull();
  }, 20000);

  it('L3: three quick taps are one press, where the phone calls each a first one', () => {
    const go = vi.fn();
    render(<MainAct label="Ausstellen" posts why={null} busy={false} onPress={go} />);
    for (const at of [70_000, 70_260, 70_520]) finger(at);
    expect(go).toHaveBeenCalledTimes(1);
  });
});

function finger(at: number) {
  const button = screen.getByRole('button');
  const down = createEvent.pointerDown(button);
  for (const [k, v] of Object.entries({ pointerType: 'touch', timeStamp: at, clientX: 40, clientY: 20 })) Object.defineProperty(down, k, { value: v });
  fireEvent(button, down);
  fireEvent.click(button, { detail: 1 });
}

/** A layout for jsdom: rows are 38 px high as a table and 62 px on two lines, a spacer as high as it says; the screen is 768 px. */
describe('a long list that gets wider', () => {
  let width = 700;
  let watchers: (() => void)[] = [];
  let scrolled = 0;
  beforeEach(() => {
    width = 700;
    scrolled = 0;
    watchers = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        fire: () => void;
        constructor(f: () => void) {
          this.fire = f;
        }
        observe() {
          watchers.push(this.fire);
        }
        disconnect() {
          watchers = watchers.filter((w) => w !== this.fire);
        }
      },
    );
    const high = (el: Element): number => {
      if (el.matches('tr.data-table-row')) return el.closest('.narrow-list--lines') === null ? 38 : 62;
      if (el.matches('tr')) return parseFloat((el.querySelector('td') as HTMLElement | null)?.style.height || (el as HTMLElement).style.height || '0');
      if (el.matches('tbody')) return [...el.children].reduce((sum, tr) => sum + high(tr), 0);
      return 0;
    };
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const height = high(this);
      const top = this.matches('tbody') ? -scrolled : 0;
      return { width: this.matches('.narrow-list') ? width : 0, height, top, bottom: top + height, left: 0, right: 0, x: 0, y: top } as DOMRect;
    });
  });

  const body = () => document.querySelector('tbody') as HTMLElement;

  it('on a phone no head stands, so each amount says its currency', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send');
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: /max-width: 719px/.test(query), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    width = 358;
    for (const page of ['offers', 'documents'] as const) {
      show(b, page);
      const row = await rowOf(o.number as string);
      await waitFor(() => expect(cell(row, 'total')).toMatch(/CHF 1'000\.00$/));
      cleanup();
    }
    vi.unstubAllGlobals();
  }, 20000);

  it('M2: from two lines to the table: the list is as high as its rows, so no empty screen comes on the next scroll', async () => {
    const b = engineBook();
    for (let i = 0; i < 320; i += 1) offer(b, 100000 + i);
    show(b, 'offers');
    await waitFor(() => expect(document.querySelector('.narrow-list--lines tr.data-table-row')).not.toBeNull(), { timeout: 5000 });
    scrolled = 9000;
    act(() => void document.dispatchEvent(new Event('scroll')));
    expect(body().getBoundingClientRect().height).toBeCloseTo(320 * 62, -1);
    expect(document.querySelectorAll('tr.data-table-row').length).toBeLessThan(200);
    width = 1100;
    act(() => [...watchers].forEach((w) => w()));
    expect(document.querySelector('.narrow-list--lines')).toBeNull();
    await wait(300);
    expect(body().getBoundingClientRect().height).toBeCloseTo(320 * 38, -1);
  }, 60000);
});

describe('held', () => {
  it('offers: the engine order, the count, the search over number and name, the opener by Enter, the superseded one on demand', async () => {
    const b = engineBook();
    const first = offer(b, 100000, 'quotes_send');
    const second = offer(b, 900, 'quotes_send', 'quotes_accept');
    show(b, 'offers');
    await rowOf(first.number as string);
    expect(numbers()).toEqual([second.number, first.number]);
    expect(screen.getByRole('row', { name: `Offerte ${second.number as string} öffnen` })).toHaveAttribute('tabindex', '0');
    const search = screen.getByRole('searchbox');
    await userEvent.type(search, (first.number as string).slice(-4));
    await waitFor(() => expect(numbers()).toEqual([first.number]));
    await userEvent.clear(search);
    await userEvent.type(search, 'muster');
    await waitFor(() => expect(numbers()).toHaveLength(2));
    screen.getByRole('row', { name: `Offerte ${second.number as string} öffnen` }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(address).toContain(second.id as string));
    cleanup();
    b.must('quotes_revise', { quoteId: first.id });
    show(b, 'offers');
    await rowOf(second.number as string);
    expect(numbers()).not.toContain(first.number);
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Filter' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ersetzte anzeigen' }));
    await waitFor(() => expect(numbers().some((n) => n === first.number)).toBe(true));
  }, 30000);

  it('documents: a foreign one keeps its own currency, a net one says so, its link leads to it, two currencies stand in the rows and not in the head', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send');
    b.draft([line(5000)], { currency: 'EUR' });
    show(b, 'documents');
    const row = await rowOf(o.number as string);
    expect(cell(row, 'total')).toBe("netto CHF 1'000.00");
    expect(cell(await rowOf('(Entwurf)'), 'total')).toMatch(/EUR 50\.00$/);
    expect(screen.getByRole('columnheader', { name: /^Total inkl\. MWST/ }).textContent).not.toMatch(/CHF|EUR/);
    expect(within(row).getByRole('link')).toHaveAttribute('href', `/documents/${o.id as string}`);
  }, 20000);

  it('an order of a link: closed by hand only `open` leaves the address, whatever else stands in it', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send', 'quotes_accept');
    const order = b.must('sales_order_from_quote', { quoteId: o.id }).salesOrder as Row;
    show(b, 'orders', { at: `/sales-orders?x=1&open=${order.id as string}` });
    await userEvent.click(await screen.findByRole('button', { name: `Auftrag ${order.number as string} öffnen: Zuklappen` }, { timeout: 4000 }));
    await waitFor(() => expect(address).toBe('/sales-orders?x=1'));
    await wait(300);
    expect(document.querySelector('.so .data-table-row[data-open]')).toBeNull();
  }, 20000);

  it('an order of a link takes no focus from someone who types', async () => {
    const b = engineBook();
    const o = offer(b, 100000, 'quotes_send', 'quotes_accept');
    const order = b.must('sales_order_from_quote', { quoteId: o.id }).salesOrder as Row;
    b.then('sales_order_list', 'hold');
    show(b, 'orders', { at: `/sales-orders?open=${order.id as string}` });
    const search = await screen.findByRole('searchbox');
    act(() => search.focus());
    await waitFor(() => expect(b.held()).toBeGreaterThan(0));
    await act(async () => b.release());
    await waitFor(() => expect(document.querySelector('.so .data-table-row[data-open]')).not.toBeNull(), { timeout: 4000 });
    await wait(200);
    expect(document.activeElement).toBe(search);
  }, 20000);
});
