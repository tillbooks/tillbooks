// D262: the shared column head, option B «Menü am Kopf». Synthetic rows only (Atelier Feldmann GmbH's suppliers).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { I18nProvider } from '../../i18n';
import { PrefsProvider, type PrefValue } from '../../lib/prefs';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { prefsStore } from '../../surfaces/Bank/test-prefs';
import { BzGrid } from '../Buchungszeile/Buchungszeile';
import { HeaderFilterHead, HeaderStrip, useHeaderFilter, type HeaderColumn, type HeaderFilterOptions, type HeaderFilterView } from './index';

interface Row {
  id: string;
  date: string;
  party: string;
  account: string;
  name: string;
  minor: number;
  currency: string;
}

const ROWS: Row[] = [
  { id: 'r1', date: '2026-12-03', party: 'Holzhandel Emme AG', account: '4000', name: 'Materialaufwand', minor: -479220, currency: 'CHF' },
  { id: 'r2', date: '2026-11-28', party: 'Garage Moser AG', account: '6200', name: 'Fahrzeugaufwand', minor: -18050, currency: 'CHF' },
  { id: 'r3', date: '2026-12-01', party: 'Zahlfix', account: '6570', name: 'Informatikaufwand', minor: -3018, currency: 'USD' },
  { id: 'r4', date: '2026-11-15', party: 'Café Rosengarten', account: '', name: '', minor: 125000, currency: 'CHF' },
];

const COLUMNS: HeaderColumn<Row>[] = [
  { key: 'date', label: 'Datum', kind: 'date', value: (r) => r.date, className: 'bz-c bz-c--date' },
  { key: 'party', label: 'Gegenpartei', kind: 'text', value: (r) => r.party, className: 'bz-c bz-c--party' },
  { key: 'books', label: 'Buchen auf', kind: 'account', value: (r) => (r.account === '' ? null : { number: r.account, name: r.name }), className: 'bz-c bz-c--books' },
  { key: 'amount', label: 'Betrag', kind: 'amount', value: (r) => ({ minor: r.minor, currency: r.currency }), className: 'bz-c bz-c--amount', align: 'end' },
];

function List({
  id = 'test.list',
  strip = false,
  columns = COLUMNS,
  options = {},
  hiddenSelected = 0,
  onView,
}: {
  id?: string;
  strip?: boolean;
  columns?: HeaderColumn<Row>[];
  options?: Omit<HeaderFilterOptions, 'id'>;
  hiddenSelected?: number;
  onView?: (view: HeaderFilterView<Row>) => void;
}) {
  const { rows, view } = useHeaderFilter(ROWS, columns, { id, today: new Date(Date.UTC(2026, 11, 4)), ...options });
  onView?.(view);
  return (
    <BzGrid label="Liste">
      {strip ? <HeaderStrip view={view} /> : <HeaderFilterHead view={view} hiddenSelected={hiddenSelected} />}
      {rows.map((r) => (
        <div key={r.id} data-row={r.id} className="bz-sub">
          {r.party}
        </div>
      ))}
    </BzGrid>
  );
}

function renderList(seed: Record<string, PrefValue> = {}, node: ReactNode = <List />) {
  const store = prefsStore(seed);
  const tree = (n: ReactNode) => (
    <I18nProvider>
      <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>{n}</PrefsProvider>
        </WorkspaceProvider>
      </TillClientProvider>
    </I18nProvider>
  );
  const r = render(tree(node));
  return { ...r, rerenderWith: (n: ReactNode) => r.rerender(tree(n)) };
}

const shown = () => Array.from(document.querySelectorAll('[data-row]')).map((e) => e.getAttribute('data-row'));
const funnel = (column: string) => screen.getByRole('button', { name: `Filter ${column}` });
const menu = (column: string) => screen.getByRole('group', { name: `Filter ${column}` });

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('the shared column head (D262, pick B)', () => {
  it('a click on a name sorts ascending, then descending, then back to the list order; the arrow shows it', () => {
    renderList();
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    const sort = () => screen.getByRole('button', { name: /^Betrag/ });
    // D262 round 3: Betrag sorts with its sign by default (tables.amount_sort = signed): largest out first.
    fireEvent.click(sort());
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(sort().getAttribute('data-sort')).toBe('asc');
    fireEvent.click(sort());
    expect(shown()).toEqual(['r4', 'r3', 'r2', 'r1']);
    expect(sort().getAttribute('data-sort')).toBe('desc');
    fireEvent.click(sort());
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(sort().getAttribute('data-sort')).toBeNull();
  });

  it('in a window of its own the menu stays inside that window\'s right edge', () => {
    const list = render(<div role="dialog" aria-modal="true" aria-label="Fenster"><I18nProvider><List /></I18nProvider></div>);
    const box = (left: number, width: number) => ({ left, right: left + width, width, top: 0, bottom: 30, height: 30, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.getAttribute('aria-label') === 'Fenster' ? box(100, 700) : box(650, 100);
    });
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240);
    try {
      fireEvent.click(funnel('Gegenpartei'));
      // 800 is the window's edge: 8 of air, 240 for the menu.
      expect(menu('Gegenpartei').style.left).toBe('552px');
    } finally {
      rect.mockRestore();
      width.mockRestore();
      list.unmount();
    }
  });

  it('tables.amount_sort = size sorts Betrag by its size, the sign ignored', () => {
    renderList({ 'tables.amount_sort': 'size' });
    const sort = () => screen.getByRole('button', { name: /^Betrag/ });
    fireEvent.click(sort());
    expect(shown()).toEqual(['r3', 'r2', 'r4', 'r1']);
    fireEvent.click(sort());
    expect(shown()).toEqual(['r1', 'r4', 'r2', 'r3']);
  });

  it('blanks sort last both ways; tables.sort_cycle = desc_asc_off starts descending', () => {
    renderList({ 'tables.sort_cycle': 'desc_asc_off' });
    fireEvent.click(screen.getByRole('button', { name: /^Buchen auf/ }));
    expect(shown()).toEqual(['r3', 'r2', 'r1', 'r4']);
    fireEvent.click(screen.getByRole('button', { name: /^Buchen auf/ }));
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
  });

  it('the funnel opens the menu below: the field narrows while typing, Enter closes, the filter stands in the head with its cross', () => {
    renderList();
    fireEvent.click(funnel('Buchen auf'));
    const field = within(menu('Buchen auf')).getByRole('textbox', { name: 'Filter Buchen auf' });
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: '!6570' } });
    expect(shown()).toEqual(['r1', 'r2', 'r4']);
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.queryByRole('group', { name: 'Filter Buchen auf' })).toBeNull();
    const clear = screen.getByRole('button', { name: 'Filter Buchen auf löschen' });
    expect(clear.closest('.hf-active')?.textContent).toContain('!6570');
    fireEvent.click(clear);
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
  });

  it('the menu sorts with Auf, Ab and Standard', () => {
    renderList();
    fireEvent.click(funnel('Datum'));
    fireEvent.click(within(menu('Datum')).getByRole('button', { name: 'Auf' }));
    expect(shown()).toEqual(['r4', 'r2', 'r3', 'r1']);
    fireEvent.click(within(menu('Datum')).getByRole('button', { name: 'Standard' }));
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
  });

  it('a value in the list cycles: only this, without this, all again; counts follow the other filters', () => {
    renderList();
    fireEvent.click(funnel('Buchen auf'));
    const value = () => within(menu('Buchen auf')).getByRole('checkbox', { name: /6570 Informatikaufwand/ });
    fireEvent.click(value());
    expect(value().getAttribute('aria-checked')).toBe('true');
    expect(shown()).toEqual(['r3']);
    fireEvent.click(value());
    expect(value().getAttribute('aria-checked')).toBe('mixed');
    expect(shown()).toEqual(['r1', 'r2', 'r4']);
    fireEvent.click(value());
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    // The blank account is a value too ("Leer", written "=").
    expect(within(menu('Buchen auf')).getByRole('checkbox', { name: /Leer/ })).toBeTruthy();
  });

  it('an amount column offers the quick list with counts', () => {
    renderList();
    fireEvent.click(funnel('Betrag'));
    const quick = within(menu('Betrag')).getByRole('button', { name: /Eingang/ });
    expect(quick.textContent).toContain('1');
    fireEvent.click(quick);
    expect(shown()).toEqual(['r4']);
    fireEvent.click(within(menu('Betrag')).getByRole('button', { name: /Fremdwährung/ }));
    expect(shown()).toEqual(['r3']);
  });

  it('a term not understood is named beside the heads and ignored; the others still apply', () => {
    renderList();
    fireEvent.click(funnel('Betrag'));
    fireEvent.change(within(menu('Betrag')).getByRole('textbox'), { target: { value: ">abc, >1'000" } });
    expect(shown()).toEqual(['r1', 'r4']);
    expect(document.querySelector('.hf-tools .hf-bad')?.textContent).toContain('>abc');
  });

  it('clear-all empties every filter and offers its undo', () => {
    renderList();
    fireEvent.click(funnel('Gegenpartei'));
    fireEvent.change(within(menu('Gegenpartei')).getByRole('textbox'), { target: { value: '*AG' } });
    expect(shown()).toEqual(['r1', 'r2']);
    fireEvent.click(screen.getByRole('button', { name: 'Alle 1 Filter löschen' }));
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    fireEvent.click(screen.getByRole('button', { name: 'Filter zurückholen' }));
    expect(shown()).toEqual(['r1', 'r2']);
  });

  it('the sign list opens from the tools', () => {
    renderList();
    fireEvent.click(screen.getByRole('button', { name: 'Zeichen' }));
    const legend = screen.getByRole('group', { name: 'Zeichen' });
    expect(legend.textContent).toContain('ohne x');
    expect(legend.textContent).toContain('Betrag nach Grösse');
  });

  it('remembers the filters and the sort of a list by its id (tables.filter_memory = remember)', () => {
    const first = renderList();
    fireEvent.click(funnel('Gegenpartei'));
    fireEvent.change(within(menu('Gegenpartei')).getByRole('textbox'), { target: { value: 'Zahlfix' } });
    expect(shown()).toEqual(['r3']);
    first.unmount();
    expect(window.localStorage.getItem('till.head.test.list')).toContain('Zahlfix');
    renderList();
    expect(shown()).toEqual(['r3']);
  });

  it('under session the memory lasts for the window only (sessionStorage)', () => {
    const first = renderList({ 'tables.filter_memory': 'session' });
    fireEvent.click(screen.getByRole('button', { name: /^Datum/ }));
    first.unmount();
    expect(window.localStorage.getItem('till.head.test.list')).toBeNull();
    expect(window.sessionStorage.getItem('till.head.test.list')).toContain('date');
  });

  it('tables.header_filter = off: names only, nothing filters', () => {
    window.localStorage.setItem('till.head.test.list', JSON.stringify({ filters: { party: 'Zahlfix' }, sort: null }));
    renderList({ 'tables.header_filter': 'off' });
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(screen.queryByRole('button', { name: 'Filter Datum' })).toBeNull();
    expect(document.querySelector('.bz-head')?.textContent).toContain('Gegenpartei');
  });

  it('the phone strip puts a filtered column first and opens the menu as a dialog with the row count', () => {
    renderList({}, <List strip />);
    fireEvent.click(funnel('Gegenpartei'));
    const dialog = screen.getByRole('dialog', { name: 'Gegenpartei' });
    act(() => {
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Garage' } });
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '1 Zeilen zeigen' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(shown()).toEqual(['r2']);
    const chips = Array.from(document.querySelectorAll('.hf-chip')).map((c) => c.getAttribute('data-col'));
    expect(chips[0]).toBe('party');
  });

  it('a column may opt out of sorting or filtering; a sort-only list has no funnels', () => {
    const cols = COLUMNS.map((c) => (c.key === 'date' ? { ...c, sortable: false } : c.key === 'party' ? { ...c, filterable: false } : c));
    const first = renderList({}, <List columns={cols} />);
    expect(screen.queryByRole('button', { name: /^Datum/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Filter Gegenpartei' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Filter Datum' })).toBeTruthy();
    first.unmount();
    renderList({}, <List options={{ sortOnly: true }} />);
    expect(screen.queryByRole('button', { name: /^Filter / })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Betrag/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Betrag/ }));
    expect(shown()).toEqual(['r4', 'r3', 'r2', 'r1']);
  });

  it('server mode leaves the rows to the host and loads a saved view through replaceState', () => {
    let view: HeaderFilterView<Row> | null = null;
    renderList({}, <List options={{ mode: 'server' }} onView={(v) => (view = v)} />);
    act(() => view?.replaceState({ filters: { party: 'Zahlfix' }, sort: { key: 'amount', dir: 'asc' } }));
    expect(shown()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(view!.state.filters.party).toBe('Zahlfix');
    expect(view!.countWith('amount', '+')).toBeNull();
    expect(screen.getByRole('button', { name: 'Filter Gegenpartei löschen' })).toBeTruthy();
  });

  it("the list's own order shows as a quiet arrow until a column sorts it; the arrow keeps its room while unsorted", () => {
    renderList({}, <List options={{ defaultSort: { key: 'date', dir: 'desc' } }} />);
    const date = screen.getByRole('button', { name: /^Datum/ });
    expect(date.getAttribute('data-sort')).toBeNull();
    expect(date.querySelector('.hf-sort__arrow--quiet svg')).not.toBeNull();
    expect(screen.getByRole('button', { name: /^Betrag/ }).querySelector('.hf-sort__arrow')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Betrag/ }));
    expect(screen.getByRole('button', { name: /^Datum/ }).querySelector('.hf-sort__arrow--quiet')).toBeNull();
  });

  it('an active filter stands in the head row beside its funnel, with its cross; the head stays one row', () => {
    renderList();
    expect(document.querySelectorAll('.hf-active')).toHaveLength(0);
    fireEvent.click(funnel('Gegenpartei'));
    act(() => {
      fireEvent.change(within(menu('Gegenpartei')).getByRole('textbox'), { target: { value: 'Garage' } });
    });
    const cell = document.querySelector('[data-col="party"]') as HTMLElement;
    const active = cell.querySelector('.hf-active') as HTMLElement;
    expect(active.textContent).toContain('Garage');
    // One row: the filter is a child of the cell itself, beside the name and the funnel, not a second line.
    expect(active.parentElement).toBe(cell);
    expect(cell.querySelector('.hf-funnel')?.parentElement).toBe(cell);
    expect(within(active).getByRole('button', { name: 'Filter Gegenpartei löschen' })).toBeTruthy();
  });

  it('the head says how many ticked rows the filters hide', () => {
    renderList({}, <List hiddenSelected={2} />);
    expect(document.querySelector('.hf-tools')?.textContent).toContain('2 ausgewählt, ausgeblendet');
  });
});
