/**
 * D311, the shared list (`useTableList`, `useTablePick`, `useAllRows`, «Spalten» in the gear) through a real `DataTable`.
 *
 * What is asserted: a page that only names its columns gets the sort and the filter; amounts and dates sort by value, texts
 * in German order with umlauts, blanks last both ways; the count and the total follow the filter and say so; a list that is
 * cut says it above its rows whatever is filtered, and one that still reads never answers a sort from a part; a ticked row
 * the filter hides is counted and never handed to an act; the gear hides, shows and moves columns and the choice is there
 * after a reload; the column that names the row stays; custom fields come as hidden columns whose values are read once one
 * shows. SYNTHETIC BY CONSTRUCTION: invented receipts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type Err } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { SurfaceHeader } from '../SurfaceHeader';
import { ALL_ROWS_MAX, TableGear, asked, cut, cutAt, useAllRows, useTableList, useTablePick, type RowPage, type TableColumn, type TableList, type TableListOptions } from './index';

interface Receipt {
  id: string;
  name: string;
  date: string | null;
  minor: number | null;
  currency?: string;
  pieces?: number;
}

const ROWS: Receipt[] = [
  { id: 'a', name: 'Zahnrad Meier', date: '2026-02-10', minor: 100000 },
  { id: 'b', name: 'Ähren Bäckerei', date: '2026-01-05', minor: -2000 },
  { id: 'c', name: 'Bergwerk Sonnhalde', date: null, minor: 9900 },
  { id: 'd', name: 'Öl und Farbe', date: '2025-12-30', minor: null },
];

const COLUMNS: TableColumn<Receipt>[] = [
  { key: 'name', header: 'Lieferant', name: true },
  { key: 'date', header: 'Datum', kind: 'date' },
  { key: 'amount', header: 'Betrag', kind: 'amount', total: true, value: (r) => (r.minor === null ? null : { minor: r.minor, currency: r.currency ?? 'CHF' }) },
  { key: 'pieces', header: 'Stück', kind: 'number', hidden: true },
];

const byId = (r: Receipt): string => r.id;
let latest: TableList<Receipt>;
let acted: readonly Receipt[] = [];
let actWords = '';
let pickAll: () => void = () => undefined;
let setTicks: (keys: readonly string[]) => void;

function Page({ rows = ROWS, ticks = false, folds = false, loading = false, ...rest }: Partial<TableListOptions<Receipt>> & { ticks?: boolean; folds?: boolean; loading?: boolean }) {
  const columns = useMemo(() => rest.columns ?? COLUMNS, [rest.columns]);
  const list = useTableList<Receipt>({ id: 'receipts', rowKey: byId, loads: 'all', ...rest, rows, columns });
  const pick = useTablePick(list, { label: (r) => `${r.name} auswählen`, allLabel: 'Alle auswählen' });
  latest = list;
  acted = pick.rows;
  actWords = pick.words;
  pickAll = () => pick.set(rows.map(byId));
  setTicks = pick.set;
  return (
    <>
      <SurfaceHeader title="Belege" {...list.count} actions={<TableGear />} />
      <DataTable list={list} caption="Belege" loading={loading} collapsibleGroups={folds} {...(ticks ? { pick } : {})} />
    </>
  );
}

function engine(seed: Record<string, PrefValue> = {}, answers: Record<string, (input: Record<string, unknown>) => Record<string, unknown>> = {}) {
  const values = new Map<string, PrefValue>(Object.entries(seed));
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const client = new TillClient(async (name, input) => {
    const body = (input ?? {}) as Record<string, unknown>;
    calls.push({ name, input: body });
    if (name === 'prefs_list') return { status: 200, body: { ok: true, prefs: [...values].map(([key, value]) => ({ key, value, isDefault: false })) } };
    if (name === 'prefs_set') values.set(body.key as string, body.value as PrefValue);
    if (name === 'prefs_reset') values.delete(body.key as string);
    const answer = answers[name];
    return { status: 200, body: { ok: true, key: body.key, value: body.value ?? {}, isDefault: name === 'prefs_reset', ...(answer?.(body) ?? {}) } };
  });
  return { client, values, calls };
}
type Engine = ReturnType<typeof engine>;

function tree(node: ReactNode, on: Engine) {
  return (
    <I18nProvider>
      <MemoryRouter initialEntries={['/belege']}>
        <TillClientProvider client={on.client}>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={new PrefsStore(on.client, 'ws_test', { useCache: false })}>{node}</PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>
  );
}
async function mount(node: ReactNode = <Page />, on: Engine = engine()) {
  const view = render(tree(node, on));
  await act(async () => {
    await Promise.resolve();
  });
  return view;
}

const names = () => latest.rows.map((r) => r.id).join('');
const heads = () => screen.getAllByRole('columnheader').map((th) => th.textContent ?? '');
const headerCount = () => document.querySelector('.surface-header-count')?.textContent;
const foot = () => document.querySelector('tfoot')?.textContent ?? '';
const openGear = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  return screen.getByRole('group', { name: 'Spalten' });
};

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('sort and filter from the columns alone', () => {
  it('sorts amounts and dates by value, texts in German order, blanks last both ways', async () => {
    await mount();
    act(() => latest.view.setSort('amount', 'asc'));
    expect(names()).toBe('bcad');
    act(() => latest.view.setSort('amount', 'desc'));
    expect(names()).toBe('acbd');
    act(() => latest.view.setSort('date', 'asc'));
    expect(names()).toBe('dbac');
    act(() => latest.view.setSort('date', 'desc'));
    expect(names()).toBe('abdc');
    act(() => latest.view.setSort('name', 'asc'));
    expect(names()).toBe('bcda');
  });

  it('says the order to a screen reader and keeps the row named by its name column', async () => {
    await mount();
    act(() => latest.view.setSort('date', 'desc'));
    expect(screen.getByRole('columnheader', { name: /Datum/ })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('columnheader', { name: /Betrag/ })).toHaveAttribute('aria-sort', 'none');
    expect(screen.getByRole('rowheader', { name: 'Öl und Farbe' })).toBeInTheDocument();
  });

  it('counts and sums what the filter leaves, and says out of how many', async () => {
    await mount();
    expect(headerCount()).toBe('4');
    expect(foot()).toContain('Total');
    expect(foot()).toContain("1'079.00");
    act(() => latest.view.setFilter('amount', '>50'));
    expect(names()).toBe('ac');
    expect(headerCount()).toMatch(/2.*4/);
    expect(foot()).toContain('Total, 2 von 4');
    expect(foot()).toContain("1'099.00");
  });

  it('sums every currency for itself', async () => {
    await mount(<Page rows={[...ROWS, { id: 'e', name: 'Euro GmbH', date: null, minor: 500, currency: 'EUR' }]} />);
    const sums = [...document.querySelectorAll('.table-list__sum')].map((el) => el.textContent);
    expect(sums).toHaveLength(2);
    expect(sums.join(' ')).toContain('EUR');
  });

  it('keeps the heads and offers the way back when nothing matches', async () => {
    await mount();
    act(() => latest.view.setFilter('name', 'gibt es nicht'));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(heads().join(' ')).toContain('Betrag');
    await userEvent.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(names()).toBe('abcd');
  });

  it("the page's own search counts as a filter", async () => {
    await mount(<Page keep={(r) => r.name.includes('Berg')} />);
    expect(names()).toBe('c');
    expect(latest.count).toEqual({ count: 1, countOf: 4 });
    expect(foot()).toContain('Total, 1 von 4');
  });

  it('a column in the order of the list alone is empty while the list is sorted otherwise', async () => {
    const running: TableColumn<Receipt>[] = [...COLUMNS.slice(0, 3), { key: 'saldo', header: 'Saldo', kind: 'amount', ownOrder: true, value: () => ({ minor: 77700, currency: 'CHF' }) }];
    await mount(<Page columns={running} />);
    expect(screen.getAllByText(/777\.00/)).toHaveLength(4);
    act(() => latest.view.setSort('name', 'asc'));
    expect(screen.queryByText(/777\.00/)).toBeNull();
  });

  it('groups the rows the filter leaves', async () => {
    await mount(<Page group={(rows) => [{ key: 'g', header: `Gruppe ${rows.length}`, rows: [...rows] }]} />);
    act(() => latest.view.setFilter('amount', '>50'));
    expect(screen.getByText('Gruppe 2')).toBeInTheDocument();
  });

  it('says the currency of an amount column to a screen reader: every cell under it is read with its head', async () => {
    await mount();
    expect(screen.getByRole('columnheader', { name: 'Betrag CHF' })).toBeInTheDocument();
    // The name and its currency are one label, with the arrow after both.
    const sort = screen.getByRole('button', { name: 'Betrag CHF' });
    expect([...sort.children].map((el) => el.className)).toEqual(['hf-sort__label', 'hf-unit', 'hf-sort__arrow']);
    act(() => latest.view.setSort('amount', 'asc'));
    expect(screen.getByRole('button', { name: /^Betrag CHF, / })).toBeInTheDocument();
  });

  it('says it with plain heads and without handles too', async () => {
    await mount(<Page />, engine({ 'tables.header_filter': 'off', 'tables.column_resize': false }));
    expect(await screen.findByRole('columnheader', { name: 'Betrag CHF' })).toBeInTheDocument();
  });

  it('the words of the total have the room of the empty columns after them', async () => {
    await mount();
    act(() => latest.view.setFilter('amount', '>50'));
    const words = screen.getByText('Total, 2 von 4').closest('td') as HTMLTableCellElement;
    expect(words.colSpan).toBe(2);
    const widths = [...document.querySelectorAll('tfoot td')].reduce((sum, td) => sum + (td as HTMLTableCellElement).colSpan, 0);
    expect(widths).toBe(document.querySelectorAll('thead tr > *').length);
  });

  it('beside «+» one tool of the filters at the end of the heads: the signs, or the way back while something is filtered', async () => {
    await mount();
    const tools = () => within(document.querySelector('.data-table-head-tools') as HTMLElement).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent).filter((name) => name !== 'Spalte einblenden');
    expect(tools()).toHaveLength(1);
    const signs = tools()[0];
    act(() => latest.view.setFilter('amount', '>50'));
    expect(tools()).toHaveLength(1);
    expect(tools()[0]).not.toBe(signs);
  });

  it('a name may take two lines, unless the person wants one', async () => {
    const { unmount } = await mount();
    expect(screen.getByText('Zahnrad Meier')).toHaveClass('data-table-lines');
    unmount();
    await mount(<Page />, engine({ 'tables.name_lines': 'one' }));
    await waitFor(() => expect(document.querySelector('.data-table-lines')).toBeNull());
  });

  it('has no accessibility finding', async () => {
    const { container } = await mount(<Page ticks />);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the switches of a list', () => {
  const sorts = (head: string) => within(screen.getByRole('columnheader', { name: new RegExp(head) })).queryAllByRole('button').length;

  it('sortable: false keeps the rows in their own order and still filters', async () => {
    await mount(<Page sortable={false} />);
    expect(screen.getByRole('columnheader', { name: /Betrag/ })).not.toHaveAttribute('aria-sort');
    act(() => latest.view.setSort('amount', 'asc'));
    expect(names()).toBe('abcd');
    act(() => latest.view.setFilter('name', 'Öl'));
    expect(names()).toBe('d');
  });

  it('filterable: false sorts and hides no row', async () => {
    await mount(<Page filterable={false} />);
    act(() => latest.view.setSort('amount', 'asc'));
    expect(names()).toBe('bcad');
    act(() => latest.view.setFilter('name', 'Öl'));
    expect(latest.rows).toHaveLength(ROWS.length);
  });

  it('a single column can leave the sort or the funnel out', async () => {
    await mount(<Page columns={[COLUMNS[0]!, { ...COLUMNS[1]!, filterable: false }, { ...COLUMNS[2]!, sortable: false, filterable: false }]} />);
    expect(sorts('Betrag')).toBe(0);
    expect(sorts('Datum')).toBeGreaterThan(0);
    expect(sorts('Datum')).toBeLessThan(sorts('Lieferant'));
  });

  it('configurable: false leaves the list out of the gear', async () => {
    const page = await mount();
    await openGear();
    page.unmount();
    await mount(<Page configurable={false} />);
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(screen.queryByRole('group', { name: 'Spalten' })).toBeNull();
  });

  it('«+» after the last head lays a hidden column open, without a word from the page; not where nothing is to choose', async () => {
    const page = await mount();
    await userEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Stück' }));
    expect(screen.getByRole('columnheader', { name: /Stück/ })).toBeInTheDocument();
    page.unmount();
    await mount(<Page configurable={false} />);
    expect(screen.queryByRole('button', { name: 'Spalte einblenden' })).toBeNull();
  });

  it('a filter kept from before a column lost its funnel hides no row', async () => {
    const page = await mount();
    act(() => latest.view.setFilter('name', 'Öl'));
    expect(names()).toBe('d');
    page.unmount();
    await mount(<Page columns={[{ ...COLUMNS[0]!, filterable: false }, ...COLUMNS.slice(1)]} />);
    expect(latest.rows).toHaveLength(ROWS.length);
  });
});

describe('a list that does not hold every row', () => {
  it('says it above the rows, filtered or not', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here says how much of the list is here («Die ersten 4 ...»); the rows are handed in, nothing is read.
    await mount(<Page loads={cut({ truncated: true, total: 3400 })} />);
    expect(screen.getByRole('status')).toHaveTextContent("Die ersten 4 von 3'400");
    expect(headerCount()).toBe("4 von 3'400");
    act(() => latest.view.setFilter('amount', '>50'));
    expect(screen.getByRole('status')).toHaveTextContent("Die ersten 4 von 3'400");
    // The filter only saw the four rows that are here.
    expect(latest.count).toEqual({ count: 2, countOf: 4 });
  });

  it('names only what it shows when the engine does not tell the total', async () => {
    // LOADING-PROOF-EXEMPT: the role="status" here says how much of the list is here («Die ersten 4 ...»); the rows are handed in, nothing is read.
    await mount(<Page loads={cutAt(4, 4)} />);
    expect(screen.getByRole('status')).toHaveTextContent('Die ersten 4, weitere fehlen');
    expect(cutAt(3, 4).complete).toBe(true);
  });

  it('names its sum as a part, never as the whole, and says the currency of every row it read', async () => {
    const { unmount } = await mount(<Page loads={cut({ truncated: true, total: 3400 })} />);
    expect(foot()).toContain("Total der ersten 4 von 3'400");
    // Nobody knows the currency of the rows that are not here: the head claims none.
    expect(screen.getByRole('columnheader', { name: 'Betrag' })).toBeInTheDocument();
    expect(document.querySelector('tbody')?.textContent).toContain('CHF');
    expect(foot()).toContain('CHF');
    act(() => latest.view.setFilter('amount', '>50'));
    expect(foot()).toContain('Total, 2 von 4 geladenen');
    act(() => latest.view.clearAll());
    unmount();
    await mount(<Page loads={cutAt(4, 4)} rows={[...ROWS.slice(0, 3), { id: 'e', name: 'Euro GmbH', date: null, minor: 500, currency: 'EUR' }]} />);
    expect(foot()).toContain('Total der ersten 4, weitere fehlen');
    expect([...document.querySelectorAll('.table-list__sum')].map((el) => el.textContent?.slice(0, 3))).toEqual(['CHF', 'EUR']);
  });

  it('shows no answer to a sort while the rest is still being read', async () => {
    const reading = { ...cut({ truncated: true, total: 9 }), reading: true };
    await mount(<Page loads={reading} />);
    expect(screen.getByRole('table')).toBeInTheDocument();
    act(() => latest.view.setSort('name', 'asc'));
    expect(latest.waiting).toBe(true);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('hands the state to the engine and neither sorts nor sums a page itself', async () => {
    await mount(<Page loads={asked(120)} />);
    act(() => latest.view.setSort('name', 'asc'));
    expect(names()).toBe('abcd');
    expect(latest.count.count).toBe(120);
    expect(foot()).toBe('');
  });

  it('a filter and a sort on a hidden column do not reach the engine, and are back with the column', async () => {
    await mount(<Page loads={asked(120)} />);
    act(() => latest.view.setFilter('amount', '>50'));
    act(() => latest.view.setSort('amount', 'desc'));
    expect(latest.view.state).toEqual({ filters: { amount: '>50' }, sort: { key: 'amount', dir: 'desc' } });
    await act(async () => latest.layout.toggle('amount'));
    expect(latest.view.state).toEqual({ filters: {}, sort: null });
    const quiet = latest.view.state;
    await act(async () => latest.layout.toggle('pieces'));
    expect(latest.view.state).toBe(quiet);
    await act(async () => latest.layout.toggle('amount'));
    expect(latest.view.state).toEqual({ filters: { amount: '>50' }, sort: { key: 'amount', dir: 'desc' } });
  });

  it('a total that never stands still: the rows that came are shown, and the list is not called complete though as many rows as the total stand', async () => {
    // Somebody writes between every two pages, so every second page names another total. After the restarts are used up
    // the list stands as it came: a row may be twice in it and another missing, so it may not say that it is whole.
    let asks = 0;
    const read = async ({ offset }: { offset: number; cursor: string | null }): Promise<RowPage<{ id: string }>> => {
      asks += 1;
      // The first page of a reading says 2, the second says 3: the total moved under it, every time.
      return offset === 0 ? { ok: true, rows: [{ id: `a${asks}` }], total: 2 } as RowPage<{ id: string }> : { ok: true, rows: [{ id: `b${asks}` }, { id: `c${asks}` }], total: 3 } as RowPage<{ id: string }>;
    };
    const { result } = renderHook(() => useAllRows(read));
    await waitFor(() => expect(result.current.loads.reading).toBe(false));
    expect(result.current.rows).toHaveLength(3);
    expect(result.current.loads.total).toBe(3);
    expect(result.current.loads.complete).toBe(false);
  });

  it('reads page after page until every row is here, and offers the rest again when a page fails', async () => {
    let fail = true;
    const read = vi.fn(async ({ offset }: { offset: number }): Promise<RowPage<number> | Err> => {
      if (offset === 4 && fail) return { ok: false, error: 'transport_error' } as unknown as Err;
      return { rows: [offset, offset + 1].filter((n) => n < 5), total: 5 };
    });
    const { result } = renderHook(() => useAllRows(read));
    await waitFor(() => expect(result.current.loads.retry).not.toBeNull());
    expect(result.current.rows).toEqual([0, 1, 2, 3]);
    expect(result.current.loads.complete).toBe(false);
    fail = false;
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.loads.complete).toBe(true));
    expect(result.current.rows).toEqual([0, 1, 2, 3, 4]);
  });

  it('another question starts over: the rows of the one before never stand under it, also while the new ones are read', async () => {
    let answer: (() => void) | null = null;
    const one = async (): Promise<RowPage<string>> => ({ rows: ['one'], total: 1 });
    const two = () => new Promise<RowPage<string>>((done) => { answer = () => done({ rows: ['two'], total: 1 }); });
    const seen: string[] = [];
    const { result, rerender } = renderHook(({ read }: { read: () => Promise<RowPage<string>> }) => {
      const all = useAllRows(read);
      if (read === two) seen.push(...all.rows);
      return all;
    }, { initialProps: { read: one as () => Promise<RowPage<string>> } });
    await waitFor(() => expect(result.current.rows).toEqual(['one']));
    rerender({ read: two });
    expect(result.current).toMatchObject({ rows: [], loading: true });
    await act(async () => answer!());
    expect(result.current).toMatchObject({ rows: ['two'], loading: false });
    expect(new Set(seen)).toEqual(new Set(['two']));
    // The same question again: what stands stays until the answer is here.
    act(() => result.current.reload());
    expect(result.current).toMatchObject({ rows: ['two'], loading: false });
  });

  it('somebody books between two pages: the reading begins again, no row twice and none missing', async () => {
    const book = [5, 4, 3, 2, 1];
    let pages = 0;
    const read = async ({ offset }: { offset: number }): Promise<RowPage<number>> => {
      pages += 1;
      if (pages === 2) book.unshift(6);
      return { rows: book.slice(offset, offset + 2), total: book.length };
    };
    const { result } = renderHook(() => useAllRows(read));
    await waitFor(() => expect(result.current.loads.complete).toBe(true));
    expect(result.current.rows).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it('a list that never stands still is shown, and never called whole', async () => {
    let total = 10;
    const read = async ({ offset }: { offset: number }): Promise<RowPage<number>> => ({ rows: Array.from({ length: 5 }, (_, i) => offset + i), total: (total += 1) });
    const { result } = renderHook(() => useAllRows(read, 15));
    await waitFor(() => expect(result.current.loads.reading).toBe(false));
    expect(result.current.rows).toHaveLength(15);
    expect(result.current.loads.complete).toBe(false);
  });

  it('read again and not answered: the rows stay beside the error; a right that is gone takes them along', async () => {
    let answer: RowPage<string> | Err = { rows: ['one'], total: 1 };
    const read = async () => answer;
    const { result } = renderHook(() => useAllRows(read));
    await waitFor(() => expect(result.current.rows).toEqual(['one']));
    answer = { ok: false, error: 'transport_error' } as unknown as Err;
    await act(async () => result.current.reload());
    expect(result.current).toMatchObject({ rows: ['one'], error: { error: 'transport_error' } });
    answer = { ok: false, error: 'permission_denied' } as unknown as Err;
    await act(async () => result.current.reload());
    expect(result.current).toMatchObject({ rows: [], error: { error: 'permission_denied' } });
  });

  it('follows a cursor, and stops at the most it reads', async () => {
    const read = async ({ cursor }: { cursor: string | null }): Promise<RowPage<number>> => {
      const at = cursor === null ? 0 : Number(cursor);
      return { rows: [at, at + 1], cursor: at + 2 >= 100 ? null : String(at + 2) };
    };
    const whole = renderHook(() => useAllRows(read));
    await waitFor(() => expect(whole.result.current.loads.complete).toBe(true));
    expect(whole.result.current.rows).toHaveLength(100);
    const some = renderHook(() => useAllRows(read, 10));
    await waitFor(() => expect(some.result.current.loads.reading).toBe(false));
    expect(some.result.current.rows).toHaveLength(10);
    expect(some.result.current.loads).toMatchObject({ complete: false, retry: null });
    expect(ALL_ROWS_MAX).toBeGreaterThanOrEqual(5000);
  });
});

describe('ticks and a filter', () => {
  it('an act takes the ticked rows on screen; the hidden ones are counted, kept and never handed over', async () => {
    await mount(<Page ticks />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'Zahnrad Meier auswählen' }));
    await user.click(screen.getByRole('checkbox', { name: 'Ähren Bäckerei auswählen' }));
    expect(acted.map(byId)).toEqual(['a', 'b']);
    act(() => latest.view.setFilter('amount', '>50'));
    expect(acted.map(byId)).toEqual(['a']);
    expect(screen.getByText('1 ausgewählt, ausgeblendet')).toBeInTheDocument();
    // «Alle» takes the rows on screen and leaves the hidden tick as it is.
    await user.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    expect(acted.map(byId)).toEqual(['a', 'c']);
    act(() => latest.view.clearAll());
    expect(acted.map(byId)).toEqual(['a', 'b', 'c']);
  });

  it('a tick from another page of the engine’s answer is said, and no act reaches it', async () => {
    await mount(<Page ticks loads={asked(120)} />);
    act(() => setTicks(['a', 'on-page-2', 'on-page-3']));
    expect(acted.map(byId)).toEqual(['a']);
    expect(screen.getByText('2 ausgewählt, ausgeblendet')).toBeInTheDocument();
  });

  it('says the hidden ticks when the heads do not filter: the search of the page hides rows too', async () => {
    const on = engine({ 'tables.header_filter': 'off' });
    const view = await mount(<Page ticks />, on);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    await act(async () => view.rerender(tree(<Page ticks keep={ONLY_A} />, on)));
    expect(acted.map(byId)).toEqual(['a']);
    expect(screen.getByText('3 ausgewählt, ausgeblendet')).toBeInTheDocument();
  });

  const twoGroups = (rows: readonly Receipt[]) => [{ key: 'g1', header: 'Erste', rows: rows.filter((r) => r.id < 'c') }, { key: 'g2', header: 'Zweite', rows: rows.filter((r) => r.id >= 'c') }];

  it('a closed group keeps its ticks and says how many on its head; the words of the act say all of them', async () => {
    await mount(<Page ticks folds group={twoGroups} />);
    const user = userEvent.setup();
    expect(actWords).toBe('');
    await user.click(screen.getByRole('checkbox', { name: 'Alle auswählen' }));
    await user.click(screen.getByRole('button', { name: 'Erste' }));
    expect(screen.queryByText('Zahnrad Meier')).toBeNull();
    expect(screen.getByRole('button', { name: 'Erste 2 ausgewählt' })).toHaveAttribute('aria-expanded', 'false');
    expect(acted).toHaveLength(4);
    expect(actWords).toBe('4 ausgewählt');
    await user.click(screen.getByRole('button', { name: 'Erste 2 ausgewählt' }));
    expect(screen.getByRole('button', { name: 'Erste' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('says the ticks of a group whose rows the page left out', async () => {
    const closed = (rows: readonly Receipt[]) => twoGroups(rows).map((g) => (g.key === 'g1' ? { ...g, rows: [] } : g));
    await mount(<Page ticks group={closed} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Bergwerk Sonnhalde auswählen' }));
    expect(screen.queryByText(/geschlossenen/)).toBeNull();
    act(() => pickAll());
    expect(acted).toHaveLength(4);
    expect(screen.getByText('2 ausgewählt in geschlossenen Gruppen')).toBeInTheDocument();
  });
});

describe('«Spalten» in the gear', () => {
  it('hides and shows a column at once, keeps the one that names the row, and holds after a reload', async () => {
    const on = engine();
    const { unmount } = await mount(<Page />, on);
    expect(heads().join(' ')).not.toContain('Stück');
    const group = await openGear();
    const user = userEvent.setup();
    await user.click(within(group).getByRole('checkbox', { name: 'Stück' }));
    await user.click(within(group).getByRole('checkbox', { name: 'Datum' }));
    await user.click(within(group).getByRole('checkbox', { name: 'Lieferant' }));
    expect(heads().map((h) => h.trim()).join(' ')).toMatch(/Lieferant.*Betrag.*Stück/);
    expect(heads().join(' ')).not.toContain('Datum');
    expect(on.values.get('tables.columns')).toEqual({ receipts: { on: ['name', 'amount', 'pieces'], off: ['date'] } });
    unmount();
    await mount(<Page />, on);
    await waitFor(() => expect(heads().join(' ')).not.toContain('Datum'));
  });

  it('moves a column with Alt and an arrow key, and the reset puts everything back', async () => {
    const on = engine();
    await mount(<Page />, on);
    const group = await openGear();
    const user = userEvent.setup();
    act(() => within(group).getByRole('checkbox', { name: 'Betrag' }).focus());
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(latest.columns.map((c) => c.key)).toEqual(['name', 'amount', 'date']);
    expect(within(group).getByRole('checkbox', { name: 'Betrag' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /Standard/ }));
    expect(latest.columns.map((c) => c.key)).toEqual(['name', 'date', 'amount']);
    expect(on.values.get('tables.columns')).toEqual({});
  });

  it('a change in one company keeps the columns of another one', async () => {
    const on = engine({ 'tables.columns': { receipts: { on: ['name', 'field.region', 'amount', 'date'], off: ['pieces'] } } });
    await mount(<Page />, on);
    await waitFor(() => expect(latest.layout.changed).toBe(true));
    await act(async () => latest.layout.toggle('date'));
    expect(on.values.get('tables.columns')).toEqual({ receipts: { on: ['name', 'field.region', 'amount'], off: expect.arrayContaining(['pieces', 'date']) } });
    await act(async () => latest.layout.reset());
    expect(on.values.get('tables.columns')).toEqual({ receipts: { on: ['name', 'field.region', 'date', 'amount'], off: ['pieces'] } });
    expect(latest.layout.changed).toBe(false);
    expect(latest.columns.map((c) => c.key)).toEqual(['name', 'date', 'amount']);
  });

  it('a hidden column neither filters nor sorts unseen', async () => {
    await mount();
    act(() => latest.view.setFilter('amount', '>50'));
    await act(async () => latest.layout.toggle('amount'));
    expect(names()).toBe('abcd');
    expect(latest.view.activeCount).toBe(0);
  });
});

describe('custom fields as columns', () => {
  it('are offered hidden, and their values are read once one of them shows', async () => {
    const on = engine({}, {
      list_field_defs: () => ({ fieldDefs: [{ key: 'garantie', type: 'date', labelI18n: { 'de-CH': 'Garantie bis', en: 'Warranty until' } }, { key: 'pfand', type: 'money', labelI18n: { 'de-CH': 'Pfand' } }] }),
      list_field_values: () => ({ records: { a: { garantie: '2027-03-01', pfand: 1500 }, b: { garantie: '2027-01-01' } } }),
    });
    await mount(<Page customFields={CUSTOM} />, on);
    await waitFor(() => expect(latest.layout.entries.map((e) => e.label)).toContain('Garantie bis'));
    expect(on.calls.some((c) => c.name === 'list_field_values')).toBe(false);
    await act(async () => latest.layout.toggle('field.garantie'));
    await waitFor(() => expect(screen.getByText('01.03.2027')).toBeInTheDocument());
    expect(on.calls.find((c) => c.name === 'list_field_values')?.input).toMatchObject({ entityKind: 'vendor_bill', entityIds: ['a', 'b', 'c', 'd'] });
    act(() => latest.view.setSort('field.garantie', 'asc'));
    expect(names().startsWith('ba')).toBe(true);
  });

  /** An engine whose values the test changes, refuses or holds. */
  const fields = (seed: Record<string, Record<string, unknown>>) => {
    const now = { values: seed, refuse: false };
    const on = engine({}, {
      list_field_defs: () => ({ fieldDefs: [{ key: 'garantie', type: 'text', labelI18n: { 'de-CH': 'Garantie bis' } }] }),
      list_field_values: () => (now.refuse ? { ok: false, error: 'permission_denied' } : { records: now.values }),
    });
    return { now, on, reads: () => on.calls.filter((c) => c.name === 'list_field_values').length };
  };
  const show = async (on: Engine, page: ReactNode = <Page customFields={CUSTOM} />) => {
    const view = await mount(page, on);
    await waitFor(() => expect(latest.layout.entries.map((e) => e.label)).toContain('Garantie bis'));
    await act(async () => latest.layout.toggle('field.garantie'));
    return view;
  };

  it('says which fields could not be read, neither sorts nor filters by them, and reads them again', async () => {
    const { now, on } = fields({ a: { garantie: 'Zwei Jahre' }, b: { garantie: 'Ein Jahr' } });
    now.refuse = true;
    await show(on);
    expect(await screen.findByText('Nicht gelesen: Garantie bis')).toBeInTheDocument();
    expect(heads().some((h) => h.includes('Garantie bis'))).toBe(true);
    expect(screen.queryByRole('button', { name: /Garantie bis.*filtern/i })).toBeNull();
    act(() => latest.view.setFilter('field.garantie', 'Ein'));
    expect(names()).toBe('abcd');
    now.refuse = false;
    await userEvent.click(screen.getByRole('button', { name: 'Nochmals lesen' }));
    expect(await screen.findByText('Ein Jahr')).toBeInTheDocument();
    expect(screen.queryByText(/Nicht gelesen/)).toBeNull();
    // The filter the person set takes effect as soon as the values are here.
    expect(names()).toBe('b');
  });

  it('shows a value written in this window, and what an agent wrote once the page reads its rows again', async () => {
    const { now, on, reads } = fields({ a: { garantie: 'Zwei Jahre' } });
    let setRows: (rows: Receipt[]) => void = () => undefined;
    const Host = () => {
      const [rows, set] = useState(ROWS);
      setRows = set;
      return <Page customFields={CUSTOM} rows={rows} />;
    };
    await show(on, <Host />);
    await screen.findByText('Zwei Jahre');
    now.values = { a: { garantie: 'Drei Jahre' } };
    await act(async () => void (await on.client.call('set_field_value', { workspaceId: 'ws_test', entityKind: 'vendor_bill', entityId: 'a', fieldKey: 'garantie', value: 'Drei Jahre' })));
    expect(await screen.findByText('Drei Jahre')).toBeInTheDocument();
    now.values = { a: { garantie: 'Vier Jahre' } };
    await act(async () => {
      await on.client.call('list_bills', { workspaceId: 'ws_test' });
      setRows(ROWS.map((r) => ({ ...r })));
    });
    expect(await screen.findByText('Vier Jahre')).toBeInTheDocument();
    // The same records in a new array are not a new reading.
    const asked = reads();
    await act(async () => setRows([...latest.every]));
    expect(reads()).toBe(asked);
    expect(asked).toBe(3);
  });

  it('keeps the old values, and says so, when reading them again is refused', async () => {
    const { now, on } = fields({ a: { garantie: 'Zwei Jahre' } });
    await show(on);
    await screen.findByText('Zwei Jahre');
    now.refuse = true;
    await act(async () => void (await on.client.call('set_field_value', { workspaceId: 'ws_test', entityKind: 'vendor_bill', entityId: 'a', fieldKey: 'garantie', value: 'x' })));
    expect(await screen.findByText('Nicht gelesen: Garantie bis')).toBeInTheDocument();
    expect(screen.getByText('Zwei Jahre')).toBeInTheDocument();
  });

  it('shows no answer to a filter on a field while its values are still being read', async () => {
    window.localStorage.setItem('till.head.receipts', JSON.stringify({ filters: { 'field.garantie': 'Ein' }, sort: null }));
    const { on } = fields({ b: { garantie: 'Ein Jahr' } });
    let go: () => void = () => undefined;
    const held = new TillClient(async (name, input) => {
      if (name === 'list_field_values') await new Promise<void>((r) => { go = r; });
      return { status: 200, body: (await on.client.call(name, input as Record<string, unknown>)).body } as never;
    });
    await show({ ...on, client: held });
    expect(latest.waiting).toBe(true);
    await act(async () => go());
    await waitFor(() => expect(latest.waiting).toBe(false));
    expect(names()).toBe('b');
  });

  it('reads once for a page that copies its rows on every drawing', async () => {
    const { on, reads } = fields({ a: { garantie: 'Zwei Jahre' } });
    let draw: () => void = () => undefined;
    const Host = () => {
      const [, set] = useState(0);
      draw = () => set((n) => n + 1);
      return <Page customFields={CUSTOM} rows={ROWS.map((r) => ({ ...r }))} />;
    };
    await show(on, <Host />);
    await screen.findByText('Zwei Jahre');
    // The page's own start answered calls: at most one reading more, whatever the number of drawings.
    await act(async () => draw());
    const before = reads();
    for (let i = 0; i < 10; i += 1) await act(async () => draw());
    expect(reads()).toBe(before);
    expect(before).toBeLessThanOrEqual(2);
  });

  it('names the fields when only a part of a long list could be read, and keeps what came', async () => {
    const many = Array.from({ length: 700 }, (_, i): Receipt => ({ id: `r${i}`, name: `Beleg ${i}`, date: null, minor: i }));
    const { on } = fields({});
    const part = new TillClient(async (name, input) => {
      const ids = (input as { entityIds?: string[] }).entityIds ?? [];
      // The first page comes, the second call breaks off.
      if (name === 'list_field_values' && ids[0] !== 'r0') throw new Error('network');
      if (name === 'list_field_values') return { status: 200, body: { ok: true, records: { r0: { garantie: 'Zwei Jahre' } } } } as never;
      return { status: 200, body: (await on.client.call(name, input as Record<string, unknown>)).body } as never;
    });
    await show({ ...on, client: part }, <Page customFields={CUSTOM} rows={many} />);
    expect(await screen.findByText('Nicht gelesen: Garantie bis')).toBeInTheDocument();
    expect(screen.getByText('Zwei Jahre')).toBeInTheDocument();
  });

  it.each([false, true])('asks the engine once for a remembered field filter and never in a circle (values refused: %s)', async (refuse) => {
    window.localStorage.setItem('till.head.receipts', JSON.stringify({ filters: { 'field.garantie': 'Ein' }, sort: { key: 'field.garantie', dir: 'asc' } }));
    const { now, on } = fields({ b: { garantie: 'Ein Jahr' } });
    now.refuse = refuse;
    const questions: string[] = [];
    const Host = () => {
      const [rows, setRows] = useState<Receipt[]>([]);
      const list = useTableList<Receipt>({ id: 'receipts', rowKey: byId, loads: asked(rows.length), columns: COLUMNS, rows, customFields: CUSTOM });
      latest = list;
      const { state } = list.view;
      useEffect(() => {
        let live = true;
        questions.push(JSON.stringify(state));
        if (questions.length > 20) return undefined;
        setRows((was) => (was.length === 0 ? was : []));
        const timer = setTimeout(() => live && setRows([...ROWS]), 2);
        return () => {
          live = false;
          clearTimeout(timer);
        };
      }, [state]);
      return <DataTable list={list} caption="Belege" />;
    };
    await mount(<Host />, on);
    await waitFor(() => expect(latest.layout.entries.map((e) => e.label)).toContain('Garantie bis'));
    if (!latest.layout.shown.includes('field.garantie')) await act(async () => latest.layout.toggle('field.garantie'));
    for (let i = 0; i < 30; i += 1) await act(async () => void (await new Promise((r) => setTimeout(r, 5))));
    expect(questions.length).toBeLessThanOrEqual(3);
    expect(questions[0]).toContain('field.garantie');
    expect(questions.at(-1)).toContain('field.garantie');
    expect(latest.waiting).toBe(false);
  });

  it('hands the value list the very state the page reads by', async () => {
    const got: unknown[] = [];
    await mount(<Page loads={asked(120)} valuesOf={(_, state) => { got.push(state); return null; }} />);
    act(() => latest.view.setFilter('amount', '>50'));
    got.length = 0;
    latest.view.valuesOf('name');
    latest.view.valuesOf('name');
    expect(got[0]).toBe(latest.view.state);
    expect(got[1]).toBe(latest.view.state);
  });
});

describe('A word with a place in a row of words', () => {
  const RANK = ['Öl und Farbe', 'Zahnrad Meier', 'Ähren Bäckerei'];
  it('sorts and lists by its place, a word without one last both ways', async () => {
    await mount(<Page columns={[{ ...(COLUMNS[0] as TableColumn<Receipt>), order: (r) => (RANK.includes(r.name) ? RANK.indexOf(r.name) : null) }, ...COLUMNS.slice(1)]} />);
    act(() => latest.view.setSort('name', 'asc'));
    expect(latest.rows.map((r) => r.id)).toEqual(['d', 'a', 'b', 'c']);
    act(() => latest.view.setSort('name', 'desc'));
    expect(latest.rows.map((r) => r.id)).toEqual(['b', 'a', 'd', 'c']);
    expect(latest.view.valuesOf('name').map((e) => e.bucket.key)).toEqual([...RANK, 'Bergwerk Sonnhalde']);
  });

  it('keeps its filters under a name of its own where they belong to one company', async () => {
    window.localStorage.setItem('till.head.receipts.ws_a', JSON.stringify({ filters: { name: 'Meier' }, sort: null }));
    const { unmount } = await mount(<Page headId="receipts.ws_a" />);
    expect(latest.rows.map((r) => r.id)).toEqual(['a']);
    unmount();
    await mount(<Page headId="receipts.ws_b" />);
    expect(latest.rows).toHaveLength(4);
  });
});

const ONLY_A = (r: Receipt): boolean => r.id === 'a';
const CUSTOM = { entityKind: 'vendor_bill' };
