/**
 * The item list with tabs (the owner's pick of 23.12.2026, `docs/planning/design/item-list-tabs.md`).
 *
 * What is asserted: with 12 items and «Standard» alone there is no row of tabs and nothing lost; the search stands in the head and
 * says where it finds more; ticked rows bring their acts in the place of the head; a filter no head carries is a chip that goes;
 * the categories and the price lists open from the three dots, or the categories stand beside the list (`items.categories_place`); without the cost right
 * there is no margin, no filter by it and no count that tells of it; who may only read finds no act that is refused; no item at
 * all invites the first; on the phone a row is two lines. SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type Err } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { ItemsSurface } from './index';
import { more, searchBox, seededPrefs } from './testPrefs';

type Input = Record<string, unknown>;
const NAMES = ['Anfahrt', 'Bohrer 6 mm', 'Dose', 'Dübel 8 mm', 'Kabel 3 × 1.5', 'Kabel 5 × 1.5', 'Kleinmaterial', 'Lampe rund', 'Montage', 'Planung', 'Schalter weiss', 'Steckdose weiss'];
const ITEMS = NAMES.map((name, i) => ({ id: `i${i + 1}`, name, sku: `M-${100 + i}`, unit: 'piece', categoryId: name.startsWith('Kabel') ? 'c1' : null, defaultUnitPriceMinor: 1000 + i * 100, currency: 'CHF', defaultTaxCode: 'V81', archived: false }));
const view = (over: Input) => ({ viewId: 'v1', name: 'Gute Marge', shared: true, isDefault: false, tableId: 'items', columns: ['name', 'margin', 'price'], widths: {}, sort: [], filters: { margin: '>30' }, ...over });

function Where() {
  const at = useLocation();
  return <p data-testid="where">{at.pathname + at.search}</p>;
}

function show({ items = ITEMS as Input[], views = [] as Input[], manage = true, books = true, costsVisible = true, prefs = {} as Record<string, string | string[]>, at = '/items' } = {}) {
  const calls: { action: string; input: Input }[] = [];
  const client = new TillClient(async (action, input) => {
    const body = (input ?? {}) as Input;
    calls.push({ action, input: body });
    const ok = (more_: Input = {}) => ({ status: 200, body: { ok: true as const, ...more_ } });
    switch (action) {
      case 'list_items':
        return ok({ items: body.missing === 'tax_code' ? [] : items });
      case 'list_accounts':
        return ok({ accounts: listAccountsFixture.accounts });
      case 'vat_codes':
        return ok({ taxCodes: [{ code: 'V81', label: '8.1% Normalsatz', rateBp: 810 }] });
      case 'item_categories_list':
        return ok({ categories: [{ id: 'c1', name: 'Kabel und Leitungen', parentId: null, sort: 1 }] });
      case 'list_saved_views':
        return ok({ savedViews: views });
      case 'item_sales_summary':
        return ok({ costsVisible, items: [{ itemId: 'i1', quantityMilli: 2000, byCurrency: [{ currency: 'CHF', netMinor: 2000, marginBp: costsVisible ? 4000 : null }] }] });
      case 'stock_on_hand':
        return ok({ rows: items.map((item) => ({ itemId: item.id, onHand: 7 })) });
      case 'get_company_profile':
        return ok({ profile: { baseCurrency: 'CHF' } });
      default:
        return { status: 404, body: { ok: false, error: 'unknown_action' } as Err };
    }
  });
  const can = (cap: string) => (manage || !/^manage_/.test(cap)) && (books || cap !== 'read_books');
  const caps = { status: 'ready', whoami: { actor: 'user:test' }, can } as never;
  const out = render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesContext.Provider value={caps}>
            <MemoryRouter initialEntries={[at]}>
              <PrefsProvider store={seededPrefs(prefs)}>
                <Routes>
                  <Route path="/items/*" element={<ItemsSurface />} />
                </Routes>
                <Where />
              </PrefsProvider>
            </MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...out, calls };
}
const phone = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
const rows = () => [...document.querySelectorAll('tbody tr.data-table-row .item-name')].map((el) => el.textContent);
const heads = () => [...document.querySelectorAll<HTMLElement>('thead th[data-col-key]')].map((th) => th.dataset.colKey);
const words = (role: string) => screen.queryAllByRole(role).map((el) => el.textContent);

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('a small list with one view', () => {
  it('has no row of tabs, every item, and the views one click away at the title', async () => {
    const { container } = show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Kategorien' })).toBeNull();
    expect(document.querySelector('.surface-header-count')).toHaveTextContent('12');
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht: Standard' }));
    expect(screen.getByRole('menuitemradio', { name: 'Von TILL: Standard, 12' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menuitem', { name: 'Neue Ansicht' })).toBeInTheDocument();
  });

  it('no item at all invites the first one, without tabs or a zero that looks like a filter', async () => {
    const { container } = show({ items: [] });
    expect(await screen.findByText('Noch keine Artikel.')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('search, filters, ticks', () => {
  it('a search looks inside the view, and says how many there are beyond it', async () => {
    show({ views: [view({ name: 'Nur Kabel', shared: false, columns: ['name', 'category'], filters: { name: 'Kabel' } })] });
    await userEvent.click(await screen.findByRole('tab', { name: 'Nur Kabel' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    await userEvent.type(await searchBox(), 'weiss');
    expect(await screen.findByText('«weiss» ist nicht in dieser Ansicht.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '2 in allen Artikeln' }));
    await waitFor(() => expect(rows()).toEqual(['Schalter weiss', 'Steckdose weiss']));
    expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName('Standard');
  });

  it('a search with no hit anywhere offers no way that leads nowhere', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await userEvent.type(await searchBox(), 'zzz');
    await userEvent.click(await screen.findByRole('button', { name: 'Suche leeren' }));
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(screen.queryByText(/in allen Artikeln/)).toBeNull();
  });

  it('a filter behind the three dots is a chip over the list, and goes there', async () => {
    const { calls } = show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await more(/ohne MWST-Code/, 'menuitemcheckbox');
    await waitFor(() => expect(calls.some((c) => c.action === 'list_items' && c.input.missing === 'tax_code')).toBe(true));
    const set = screen.getByRole('group', { name: 'Filter der Liste' });
    expect(set).toHaveTextContent('ohne MWST-Code');
    expect(await screen.findByText('Kein Artikel passt zu diesem Filter.')).toBeInTheDocument();
    // The head says out of how many, though the engine answered the filter.
    expect(document.querySelector('.surface-header-count')).toHaveTextContent('0 von 12');
    await userEvent.click(within(set).getByRole('button'));
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(screen.queryByRole('group', { name: 'Filter der Liste' })).toBeNull();
  });

  it('while one category is chosen its column folds, and an open view is not changed by it', async () => {
    const { calls } = show({ views: [view({ name: 'Nur Kabel', shared: false, columns: ['name', 'category', 'price'], filters: {} })] });
    await userEvent.click(await screen.findByRole('tab', { name: 'Nur Kabel' }));
    await waitFor(() => expect(heads()).toEqual(['name', 'category', 'price']));
    await more('Kategorien');
    await userEvent.click(within(await screen.findByRole('complementary', { name: 'Kategorien' })).getByRole('button', { name: 'Kabel und Leitungen' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(heads()).toEqual(['name', 'price']);
    await userEvent.click(screen.getByRole('button', { name: 'Alle Artikel' }));
    expect(heads()).toEqual(['name', 'category', 'price']);
    expect(calls.filter((c) => /saved_view/.test(c.action) && c.action !== 'list_saved_views')).toEqual([]);
  });

  it('a category says itself on hover only where its name is cut', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await more('Kategorien');
    const entry = () => screen.getByRole('button', { name: 'Kabel und Leitungen' });
    await screen.findByRole('complementary', { name: 'Kategorien' });
    const bubble = () => entry().closest('.tooltip-wrap')?.querySelector('[role=tooltip]') as HTMLElement;
    await userEvent.hover(entry());
    expect(bubble()).toBeNull();
    const wide = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('items-cat__name') ? 200 : 0; });
    await userEvent.click(entry());
    await userEvent.hover(entry());
    expect(bubble()).toHaveClass('is-open');
    expect(bubble()).toHaveTextContent('Kabel und Leitungen');
    wide.mockRestore();
  });

  it('ticked rows bring their acts in the place of the head; closing gives the head back', async () => {
    const { container } = show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Dose wählen' }));
    const bar = screen.getByRole('toolbar', { name: 'Auswahl' });
    expect(bar).toHaveTextContent('1 ausgewählt');
    expect(within(bar).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toHaveLength(4);
    await userEvent.click(within(bar).getByRole('button', { name: 'Mehr zu den ausgewählten Artikeln' }));
    expect(words('menuitem')).toEqual(['Löschen']);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Neuer Artikel' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Artikel' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(within(bar).getAllByRole('button')[0] as HTMLElement);
    expect(screen.queryByRole('toolbar', { name: 'Auswahl' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Neuer Artikel' })).toBeInTheDocument();
  });
});

describe('what is not the list', () => {
  it('categories dock beside the list and stay while one clicks through them; closed, the chosen one is a chip (S8)', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await more('Kategorien');
    const panel = await screen.findByRole('complementary', { name: 'Kategorien' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(within(panel).getByRole('button', { name: 'Kabel und Leitungen' }));
    await waitFor(() => expect(rows()).toEqual(['Kabel 3 × 1.5', 'Kabel 5 × 1.5']));
    expect(within(panel).getByRole('button', { name: 'Kabel und Leitungen' })).toHaveAttribute('aria-current', 'true');
    // The panel says it already.
    expect(screen.queryByRole('group', { name: 'Filter der Liste' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Kategorien' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Filter der Liste' })).toHaveTextContent('Kabel und Leitungen');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mehr zu den Artikeln' })).toHaveFocus());
  });

  it('price lists have an address and a way back', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await more('Preislisten');
    expect(await screen.findByRole('heading', { level: 1, name: 'Preislisten' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/items?part=pricelists');
    await userEvent.click(screen.getByRole('link', { name: /Artikel/ }));
    await waitFor(() => expect(rows()).toHaveLength(12));
  });

  it('items.categories_place = side: they stand beside the list, and the three dots do not say them twice', async () => {
    show({ prefs: { 'items.categories_place': 'side' } });
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(screen.getByRole('navigation', { name: 'Kategorien' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu den Artikeln' }));
    expect(words('menuitem')).toEqual(['Preislisten', 'Importieren', 'Zeichen im Filter']);
  });

  it('the signs of a filter are said behind the three dots', async () => {
    show();
    await waitFor(() => expect(rows()).toHaveLength(12));
    await more('Zeichen im Filter');
    expect(await screen.findByRole('dialog', { name: 'Zeichen im Filter' })).toHaveTextContent('Zeichen');
  });
});

describe('rights', () => {
  const said = () => `${document.body.textContent} ${[...document.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label')).join(' ')}`;

  it('no cost right: no margin as a column, in the gear, behind «+» or as a count', async () => {
    show({ books: false, views: [view({})], prefs: { 'tables.view_names': 'side' } });
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(await screen.findByRole('tab', { name: 'Gute Marge, geteilt' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    expect(words('menuitem')).toEqual(expect.arrayContaining(['Umsatz netto']));
    expect(words('menuitem').join()).not.toMatch(/Marge|Einstand/);
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(said().replaceAll('Gute Marge', '')).not.toMatch(/Marge|Zuschlag|Einstand/);
  });

  it('with the cost right the same places name the margin', async () => {
    show({ prefs: { 'tables.view_names': 'side' }, views: [view({})] });
    await waitFor(() => expect(rows()).toHaveLength(12));
    await userEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    expect(words('menuitem')).toContain('Marge');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(said().replaceAll('Gute Marge', '')).toMatch(/Marge zeigen als/);
  });

  it('no cost right: a view that filters by the margin shows every item and no margin', async () => {
    show({ books: false, views: [view({})] });
    await userEvent.click(await screen.findByRole('tab', { name: 'Gute Marge, geteilt' }));
    await waitFor(() => expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName(/Gute Marge/));
    expect(rows()).toHaveLength(12);
    expect(said().replaceAll('Gute Marge', '')).not.toMatch(/Marge/);
  });

  it('the engine says no costs for this person: the margin column goes with the answer', async () => {
    show({ costsVisible: false, prefs: { 'items.list_columns': ['margin', 'price'] } });
    await waitFor(() => expect(rows()).toHaveLength(12));
    await waitFor(() => expect(screen.queryByRole('columnheader', { name: /Marge/ })).toBeNull());
  });

  it('read only: no ticks, no create, no import, no category to change; tabs of one’s own still', async () => {
    const { container } = show({ manage: false, views: [view({ name: 'Inventur Testau', filters: {}, columns: ['name', 'price'] })] });
    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Neuer Artikel' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu den Artikeln' }));
    expect(words('menuitem')).toEqual(['Kategorien', 'Preislisten', 'Zeichen im Filter']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Kategorien' }));
    const drawer = await screen.findByRole('complementary', { name: 'Kategorien' });
    expect(within(drawer).queryByRole('button', { name: 'Neue Kategorie' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /^Aktionen/ })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('tab', { name: /Inventur/ }));
    await userEvent.click(await screen.findByRole('tab', { name: /Inventur/, selected: true }));
    expect(words('menuitem')).toEqual(['Kopieren']);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the phone', () => {
  it('two lines a row; create and select stand behind the three dots', async () => {
    phone();
    const { container } = show({ prefs: { 'items.list_columns': ['sku', 'category', 'price', 'tax_code'] } });
    const list = await screen.findByRole('list', { name: /Artikel/ });
    const first = within(list).getAllByRole('listitem')[0] as HTMLElement;
    expect(first).toHaveTextContent('Anfahrt');
    expect(first).toHaveTextContent('10.00');
    expect(first).toHaveTextContent('MWST 8.1%');
    expect(await axe(container)).toHaveNoViolations();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await more('Auswählen');
    const bar = screen.getByRole('toolbar', { name: 'Auswahl' });
    expect(bar).toHaveTextContent('0 ausgewählt');
    expect(within(bar).getByRole('button', { name: 'Ändern' })).toBeDisabled();
    await userEvent.click(within(list).getByRole('checkbox', { name: 'Dose wählen' }));
    expect(bar).toHaveTextContent('1 ausgewählt');
    await userEvent.click(within(bar).getAllByRole('button')[0] as HTMLElement);
    await more('Neuer Artikel');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/new'));
  });

  it('the one figure of a row is the stock; where none is kept it is the price', async () => {
    phone();
    const figure = () => document.querySelector('.phone-rows__head')?.textContent;
    const { unmount } = show({ items: ITEMS.map((item) => ({ ...item, trackStock: true })) });
    await screen.findByRole('list', { name: /Artikel/ });
    expect(figure()).toBe('Bestand');
    await waitFor(() => expect(document.querySelector('.phone-rows__row')).toHaveTextContent('Bestand 7'));
    expect(document.querySelector('.phone-rows__row')).toHaveTextContent('Preis CHF 10.00');
    unmount();
    show();
    await screen.findByRole('list', { name: /Artikel/ });
    expect(figure()).toBe('Preis CHF');
  });

  it('the head has no (?): the help is the last entry of the three dots, and hands the focus back', async () => {
    phone();
    const { container } = show();
    await screen.findByRole('list', { name: /Artikel/ });
    expect(container.querySelector('.surface-header .help-trigger')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu den Artikeln' }));
    expect(words('menuitem').at(-1)).toBe('Hilfe zu Artikel');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Hilfe zu Artikel' }));
    expect(screen.getByRole('dialog', { name: 'Artikel' })).toHaveTextContent('Der Artikelstamm');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Mehr zu den Artikeln' })).toHaveFocus();
  });

  it('a row opens the item', async () => {
    phone();
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Kabel 3 × 1.5' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/items/i5'));
  });

  it('the phone can have the table (tables.phone_rows)', async () => {
    phone();
    show({ prefs: { 'tables.phone_rows': 'table' } });
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });
});
