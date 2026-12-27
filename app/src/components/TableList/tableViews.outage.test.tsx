/**
 * US-G00.17 while nobody answers: the save, «Merken» and the list itself get no answer, and TILL is there again later. And a head
 * that is off when the filters are cleared. The fourth critic's reproductions on f0fea3c05. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { alerts, choose, engine, gear, keys, latest, mount, names, saves, view, wait, waiting, type Engine, type Row } from './tableViews.fixture';
import { useTableList, type TableList } from './index';

const mine = { 'tables.open_view': { 'ws_test/receipts': 'v1' } };
const company = () => view({ viewId: 'v2', name: 'Firma', shared: true, isDefault: true });
const dotted = (name: string) => screen.queryByRole('button', { name: `Ansicht: ${name}, geändert` }) !== null;
const button = (name: string) => screen.getByRole('button', { name });
/** Nobody answers; `arrives`: the engine took the save all the same. */
const out = (on: Engine, arrives: boolean) => {
  on.state.lose = arrives;
  on.state.off = arrives ? ['list_saved_views'] : ['update_saved_view', 'list_saved_views'];
};
const back = (on: Engine) => {
  on.state.lose = false;
  on.state.off = [];
};

describe('a save without an answer, and the list has none either', () => {
  it.each([true, false])('X1 a view for all, taken over again when TILL is back: nothing waits any more (the first one arrived: %s)', async (arrives) => {
    const on = engine([company()]);
    await mount(on);
    const { user } = await gear();
    act(() => latest.view.setFilter('amount', '<500'));
    out(on, arrives);
    await user.click(button('Für alle übernehmen'));
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('keine Antwort')]));
    back(on);
    await user.click(button('Für alle übernehmen'));
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<500' }));
    // At once: the answer says that TILL is back, so nobody waits for the next try of the list.
    await wait(100);
    expect([dotted('Firma'), waiting()]).toEqual([false, null]);
    // What a colleague makes of it later is simply how it is.
    on.rows[0]!.filters = { amount: '>50' };
    act(() => latest.view.setSort('name', 'asc'));
    await user.click(button('Für alle übernehmen'));
    await waitFor(() => expect(latest.view.state.filters).toEqual({ amount: '>50' }));
    expect(alerts()).toEqual([]);
  });

  it('X1own of my own view, it says so and asks the list again by itself', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    out(on, true);
    await gear();
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('keine Antwort')]), { timeout: 3000 });
    expect(alerts()[0]).not.toContain('nichts geändert');
    back(on);
    await waitFor(() => expect([dotted('Kleine'), waiting(), alerts()]).toEqual([false, null, []]), { timeout: 4000 });
    expect(saves(on)).toHaveLength(1);
  });

  it('and where the list says that it did not arrive, that is said, and the change waits', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    on.state.off = ['update_saved_view'];
    await gear();
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('Es wurde nichts geändert')]), { timeout: 3000 });
    expect([dotted('Kleine'), names()]).toEqual([true, 'bc']);
  });
});

describe('«Rückgängig» after an answer that was lost', () => {
  it('X4 takes back that save, and not the one before it', async () => {
    const on = engine([view({ columns: ['name', 'place', 'amount'] })], mine);
    await mount(on);
    act(() => latest.layout.toggle('place'));
    await waitFor(() => expect(on.rows[0]!.columns).toEqual(['name', 'amount']), { timeout: 3000 });
    on.state.lose = true;
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect([on.rows[0]!.sort, waiting()]).toEqual([[{ key: 'name', dir: 'asc' }], null]), { timeout: 3000 });
    on.state.lose = false;
    const { user } = await gear();
    await user.click(button('Letzte Änderung zurücknehmen'));
    await waitFor(() => expect([on.rows[0]!.sort, on.rows[0]!.columns]).toEqual([[], ['name', 'amount']]));
  });
});

describe('«Merken» without an answer', () => {
  it('X3 the list shows it as soon as TILL answers again, as the words say', async () => {
    const on = engine([]);
    await mount(on);
    on.state.loseCreate = true;
    on.state.off = ['list_saved_views'];
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Neu{Enter}');
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('sobald TILL wieder antwortet')]));
    on.state.loseCreate = false;
    on.state.off = [];
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Neu' })).toBeInTheDocument(), { timeout: 4000 });
  });

  it('a name somebody took since: the list shows whose it is', async () => {
    const on = engine([]);
    await mount(on);
    const { user } = await gear();
    on.rows.push(company());
    on.state.taken = true;
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Firma{Enter}');
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Firma/ })).toBeInTheDocument());
  });
});

describe('the filters are cleared while a column is off', () => {
  it.each<[string, Row, string]>([['my own view', view({ columns: ['name', 'place', 'amount'], filters: { place: 'Chur', amount: '<50' } }), 'In die Ansicht übernehmen'], ['a view for all', { ...company(), columns: ['name', 'place', 'amount'], filters: { place: 'Chur', amount: '<50' } }, 'Für alle übernehmen']])(
    'X2 %s keeps the filter nobody sees, and «Rückgängig» brings back the one on screen',
    async (_, row, take) => {
      const on = engine([{ ...row }], { 'tables.open_view': { 'ws_test/receipts': row.viewId } });
      await mount(on);
      const settle = async () => {
        await wait(900);
        if (!row.shared) return;
        const { user } = await gear();
        await user.click(button(take));
        await wait(30);
        await user.keyboard('{Escape}');
      };
      act(() => latest.layout.toggle('amount'));
      await settle();
      expect(keys()).toBe('name place');
      act(() => latest.view.clearAll());
      await settle();
      expect(on.rows[0]!.filters).toEqual({ amount: '<50' });
      act(() => latest.view.undoClear?.());
      await settle();
      expect(on.rows[0]!.filters).toEqual({ place: 'Chur', amount: '<50' });
      expect(dotted(row.name as string)).toBe(false);
    },
    20_000,
  );
});

describe('what this browser kept, and who the person is', () => {
  it.each([undefined, { x: 1 }])('S3 a kept view without a text as its name is none', async (name) => {
    const kept = { columns: ['name'], widths: {}, sort: [], filters: {} };
    window.localStorage.setItem('till.views.ws_test/receipts/user:test', JSON.stringify({ v9: { view: { id: 'v9', name, kept }, changes: { sort: { is: [], was: [{ key: 'name', dir: 'asc' }] } } } }));
    const on = engine([view({})], mine);
    await mount(on);
    await gear();
    expect(screen.queryByRole('button', { name: 'Zurückholen' })).toBeNull();
  });

  it('X6 the rights came late: the view that was open stays the open one', async () => {
    const on = engine([company(), view({})], mine);
    let list!: TableList<{ id: string; name: string }>;
    const rows = [{ id: 'a', name: 'Zahnrad Meier' }];
    const columns = [{ key: 'name', header: 'Lieferant', name: true }, { key: 'place', header: 'Ort' }];
    const views = { kind: 'vendor_bill' };
    const byId = (r: { id: string }) => r.id;
    const Page = () => {
      list = useTableList({ id: 'receipts', rowKey: byId, loads: 'all', rows, columns, views });
      return <DataTable list={list} caption="Belege" />;
    };
    const store = new PrefsStore(on.client, 'ws_test', { useCache: false });
    const page = (caps: object) => (
      <I18nProvider>
        <MemoryRouter>
          <TillClientProvider client={on.client}>
            <WorkspaceProvider initialId="ws_test">
              <CapabilitiesContext.Provider value={{ can: () => true, ...caps } as never}>
                <PrefsProvider store={store}>
                  <Page />
                </PrefsProvider>
              </CapabilitiesContext.Provider>
            </WorkspaceProvider>
          </TillClientProvider>
        </MemoryRouter>
      </I18nProvider>
    );
    const shown = render(page({ status: 'failed', whoami: null }));
    await waitFor(() => expect(list.views?.open?.name).toBe('Kleine'));
    shown.rerender(page({ status: 'ready', whoami: { actor: 'user:test' } }));
    await wait(100);
    expect([list.views?.open?.name, on.values.get('tables.open_view')]).toEqual(['Kleine', mine['tables.open_view']]);
  });
});

it('the name I change is the one that stood there when I began, also when an answer brings another one meanwhile', async () => {
  const on = engine([company()]);
  await mount(on);
  const { user } = await gear();
  await choose(user, 'Firma', 'Umbenennen');
  const field = screen.getByRole('textbox', { name: /Neuer Name/ });
  await user.clear(field);
  await user.type(field, 'Meiner');
  on.rows[0]!.name = 'Agent';
  act(() => latest.view.setSort('name', 'asc'));
  await user.click(button('Für alle übernehmen'));
  // Leaving the field tried it: the other name is said, the field stays.
  await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('inzwischen geändert')]));
  expect(screen.getByRole('textbox', { name: /Neuer Name/ })).toHaveValue('Meiner');
  await wait(50);
  expect(on.rows[0]!.name).toBe('Agent');
});
