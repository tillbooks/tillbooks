/**
 * S32: A COLUMN THAT IS EMPTY IN EVERY ROW FOLDS AWAY (`tables.empty_columns`). It is back with its first value, by the gear and by
 * «+»; one the person switched on, one that filters and one whose rows are still being read stay. SYNTHETIC BY CONSTRUCTION.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useMemo } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { TableGear, useTableList, type TableColumn, type TableList, type TableListOptions } from './index';
import { ALL } from './loads';

interface Tool {
  id: string;
  name: string;
  group: string | null;
  unit: string;
  tax: string | null;
}
const tool = (id: string, name: string, over: Partial<Tool> = {}): Tool => ({ id, name, group: null, unit: 'Stück', tax: null, ...over });
const PLAIN = [tool('a', 'Zange'), tool('b', 'Hammer')];
const GROUPED = [tool('a', 'Zange', { group: 'Werkzeug' }), tool('b', 'Hammer')];
const COLUMNS: TableColumn<Tool>[] = [
  { key: 'name', header: 'Artikel', name: true },
  { key: 'group', header: 'Kategorie', kind: 'category' },
  { key: 'unit', header: 'Einheit' },
  // Empty in every row, and its cell says so in a word.
  { key: 'tax', header: 'MWST', render: (r) => r.tax ?? <span>fehlt</span> },
  { key: 'place', header: 'Ort', hidden: true, value: () => null },
];

let latest: TableList<Tool>;
function Page({ rows = PLAIN, ...rest }: Partial<TableListOptions<Tool>>) {
  const columns = useMemo(() => rest.columns ?? COLUMNS, [rest.columns]);
  const list = useTableList<Tool>({ id: 'tools', rowKey: (r) => r.id, loads: 'all', ...rest, rows, columns });
  latest = list;
  return (
    <>
      <TableGear />
      <DataTable list={list} caption="Werkzeuge" addColumn />
    </>
  );
}
function engine(seed: Record<string, PrefValue> = {}) {
  const values = new Map<string, PrefValue>(Object.entries(seed));
  const client = new TillClient(async (name, input) => {
    const body = (input ?? {}) as Record<string, unknown>;
    if (name === 'prefs_list') return { status: 200, body: { ok: true, prefs: [...values].map(([key, value]) => ({ key, value, isDefault: false })) } };
    if (name === 'prefs_set') values.set(body.key as string, body.value as PrefValue);
    if (name === 'prefs_reset') values.delete(body.key as string);
    return { status: 200, body: { ok: true, key: body.key, value: body.value ?? {}, isDefault: name === 'prefs_reset' } };
  });
  return { client, values };
}
async function mount(props: Partial<TableListOptions<Tool>> = {}, on = engine()) {
  const store = new PrefsStore(on.client, 'ws_test', { useCache: false });
  const page = (now: Partial<TableListOptions<Tool>>) => (
    <I18nProvider>
      <MemoryRouter>
        <TillClientProvider client={on.client}>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={store}>
              <Page {...now} />
            </PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>
  );
  const view = render(page(props));
  await act(async () => {
    await Promise.resolve();
  });
  return { ...view, on, again: (now: Partial<TableListOptions<Tool>>) => view.rerender(page(now)) };
}
const heads = () => [...document.querySelectorAll<HTMLElement>('thead th[data-col-key]')].map((th) => th.dataset.colKey).join(' ');
const box = async (name: string) => {
  if (screen.queryByRole('group', { name: 'Spalten' }) === null) await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  return within(screen.getByRole('group', { name: 'Spalten' })).getByRole('checkbox', { name });
};

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('a column that says nothing in any row', () => {
  it('folds away; one whose cell says «fehlt» stays', async () => {
    await mount();
    expect(heads()).toBe('name unit tax');
    expect(await box('Kategorie')).toHaveAttribute('aria-checked', 'false');
    expect(await box('MWST')).toHaveAttribute('aria-checked', 'true');
  });

  it('is back with its first value, though the person arranged the others meanwhile', async () => {
    const page = await mount();
    await userEvent.click(await box('Einheit'));
    expect(heads()).toBe('name tax');
    expect(page.on.values.get('tables.columns')).toEqual({ tools: { on: ['name', 'tax'], off: ['unit', 'place'] } });
    page.again({ rows: GROUPED });
    expect(heads()).toBe('name group tax');
  });

  it('the gear brings it back, empty, and it stays', async () => {
    const page = await mount();
    await userEvent.click(await box('Kategorie'));
    expect(heads()).toBe('name group unit tax');
    page.unmount();
    await mount({}, page.on);
    await waitFor(() => expect(heads()).toBe('name group unit tax'));
  });

  it('«+» after the last head brings it back too', async () => {
    await mount();
    await userEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Kategorie' }));
    expect(heads()).toBe('name group unit tax');
  });

  it('a place given in the gear shows it there', async () => {
    await mount();
    await act(async () => latest.layout.move('group', 'tax'));
    expect(heads()).toBe('name unit tax group');
  });

  it('a list with a column preference of its own keeps it in there', async () => {
    const columns = COLUMNS.map((c) => (c.key === 'group' ? { ...c, key: 'category', value: (r: Tool) => r.group } : c));
    const choice = { pref: 'items.list_columns', of: ['category', 'unit'] };
    const page = await mount({ columns, choice });
    expect(heads()).toBe('name unit tax');
    await userEvent.click(await box('Einheit'));
    expect(page.on.values.get('items.list_columns')).toEqual(['category']);
    page.again({ columns, choice, rows: GROUPED });
    expect(heads()).toBe('name category tax');
  });
});

describe('what never folds', () => {
  it('a column the page’s own search left without a value', async () => {
    await mount({ rows: GROUPED, keep: (r) => r.id === 'b' });
    expect(latest.rows).toHaveLength(1);
    expect(heads()).toBe('name group unit tax');
  });

  it('a column that filters or sorts', async () => {
    const page = await mount({ rows: GROUPED });
    act(() => latest.view.setFilter('group', 'Werkzeug'));
    page.again({ rows: PLAIN });
    expect(heads()).toBe('name group unit tax');
    act(() => latest.view.clearAll());
    expect(heads()).toBe('name unit tax');
    act(() => latest.view.replaceState({ filters: {}, sort: { key: 'group', dir: 'asc' } }));
    expect(heads()).toBe('name group unit tax');
  });

  it('while rows are still coming nothing goes, and what was folded stays folded', async () => {
    const page = await mount({ loads: { ...ALL, complete: false, reading: true } });
    expect(heads()).toBe('name group unit tax');
    page.again({ loads: ALL });
    expect(heads()).toBe('name unit tax');
    page.again({ loads: { ...ALL, complete: false, reading: true } });
    expect(heads()).toBe('name unit tax');
  });

  it('a column whose values the page has not read, and a list the engine filters', async () => {
    const page = await mount({ columns: COLUMNS.map((c) => (c.key === 'group' ? { ...c, unread: true } : c)) });
    expect(heads()).toBe('name group unit tax');
    page.unmount();
    await mount({ loads: { ...ALL, complete: false, asked: true, total: 2 } });
    expect(heads()).toBe('name group unit tax');
  });

  it('every column, where the person wants them (tables.empty_columns = show)', async () => {
    await mount({}, engine({ 'tables.empty_columns': 'show' }));
    await waitFor(() => expect(heads()).toBe('name group unit tax'));
  });
});

describe('a column a filter of the page turns round (`meanwhile`)', () => {
  const turned = (key: string, meanwhile: 'away' | 'shown') => COLUMNS.map((c) => (c.key === key ? { ...c, meanwhile } : c));

  it('folds while every row says the same, and is back with the end of the filter; nothing is stored', async () => {
    const page = await mount({ rows: GROUPED, columns: turned('group', 'away') });
    expect(heads()).toBe('name unit tax');
    expect(await box('Kategorie')).toHaveAttribute('aria-checked', 'false');
    page.again({ rows: GROUPED });
    expect(heads()).toBe('name group unit tax');
    expect(page.on.values.has('tables.columns')).toBe(false);
  });

  it('«+» and the gear bring it back until the filter goes, and the next one folds it again', async () => {
    const page = await mount({ rows: GROUPED, columns: turned('group', 'away') });
    await userEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Kategorie' }));
    expect(heads()).toBe('name group unit tax');
    expect(page.on.values.has('tables.columns')).toBe(false);
    page.again({ rows: GROUPED });
    page.again({ rows: GROUPED, columns: turned('group', 'away') });
    expect(heads()).toBe('name unit tax');
    await userEvent.click(await box('Kategorie'));
    expect(heads()).toBe('name group unit tax');
  });

  it('it stays the person’s own column while they arrange the others', async () => {
    const page = await mount({ rows: GROUPED, columns: turned('group', 'away') });
    await userEvent.click(await box('Einheit'));
    expect(heads()).toBe('name tax');
    expect(page.on.values.get('tables.columns')).toEqual({ tools: { on: ['name', 'group', 'tax'], off: ['unit', 'place'] } });
    // Chosen by hand it still folds: the filter says it, not the person.
    page.again({ rows: GROUPED, columns: turned('group', 'away') });
    expect(heads()).toBe('name tax');
    page.again({ rows: GROUPED });
    expect(heads()).toBe('name group tax');
    expect(latest.layout.own).toBeUndefined();
  });

  it('a hidden one shows while the filter asks about it, and can be put away', async () => {
    const page = await mount({ rows: GROUPED, columns: turned('place', 'shown') });
    expect(heads()).toBe('name group unit tax place');
    expect(latest.layout.own).toEqual(['name', 'group', 'unit', 'tax']);
    await userEvent.click(await box('Ort'));
    expect(heads()).toBe('name group unit tax');
    page.again({ rows: GROUPED });
    page.again({ rows: GROUPED, columns: turned('place', 'shown') });
    expect(heads()).toBe('name group unit tax place');
    expect(page.on.values.has('tables.columns')).toBe(false);
  });

  it('never one that filters, nor where the person wants every column', async () => {
    const page = await mount({ rows: GROUPED, columns: turned('group', 'away') });
    act(() => latest.view.setFilter('group', 'Werkzeug'));
    expect(heads()).toBe('name group unit tax');
    page.unmount();
    await mount({ rows: GROUPED, columns: turned('group', 'away') }, engine({ 'tables.empty_columns': 'show' }));
    await waitFor(() => expect(heads()).toBe('name group unit tax'));
  });
});
