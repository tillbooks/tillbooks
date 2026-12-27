/** The column choice for a table that draws its own rows, and the right a column can need (`needs`). */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { DataTable, type DataTableColumn } from '../DataTable';
import { useHeaderFilter, type HeaderColumn, type HeaderFilterView } from '../HeaderFilter/useHeaderFilter';
import { CapabilitiesContext, CAP, type Capabilities, type Whoami } from '../../lib/capabilities';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { TableGear } from './TableGear';
import { useColumnChoice, type ChoiceColumn } from './useColumnChoice';
import { useTableList, type TableColumn } from './useTableList';

interface Row {
  id: string;
  name: string;
  place: string;
  cost: number;
}
const ROWS: Row[] = [
  { id: '1', name: 'Velo', place: 'Bern', cost: 30 },
  { id: '2', name: 'Anker', place: 'Thun', cost: 10 },
  { id: '3', name: 'Zelt', place: 'Bern', cost: 20 },
];
// A right that exists stands in for the cost right, which this branch does not have yet.
const RIGHT = CAP.manageChart;
const HEADS: (HeaderColumn<Row> & ChoiceColumn)[] = [
  { key: 'name', label: 'Name', kind: 'text', value: (r) => r.name },
  { key: 'place', label: 'Ort', kind: 'text', value: (r) => r.place },
  { key: 'cost', label: 'Einstand', kind: 'number', value: (r) => r.cost, needs: RIGHT },
];
const COLUMNS: DataTableColumn<Row>[] = [
  { key: 'name', header: 'Name', render: (r) => r.name },
  { key: 'place', header: 'Ort', render: (r) => r.place },
  { key: 'cost', header: 'Einstand', numeric: true, render: (r) => r.cost },
  { key: 'act', header: 'Tun', headerHidden: true, render: () => <button type="button">Weg</button> },
];

const rights = (has: boolean, status: Capabilities['status'] = 'ready'): Capabilities => ({
  whoami: status === 'ready' ? ({ actor: 'p1', provisioned: true, isMember: true, capabilities: has ? [RIGHT] : [] } as unknown as Whoami) : null,
  can: (c) => status !== 'ready' || (has && c === RIGHT),
  refresh: () => undefined,
  status,
});

let view: HeaderFilterView<Row>;
function Own({ off, listed, words = 'name' }: { off?: boolean; listed?: boolean; words?: string }) {
  const chosen = useColumnChoice({ id: 'test.choice', columns: HEADS, rowNames: ['name'], ...(off === undefined ? {} : { off }), ...(listed === undefined ? {} : { listed }) });
  const head = useHeaderFilter(ROWS, chosen.of(HEADS), { id: 'test.choice' });
  view = head.view;
  return (
    <DataTable
      tableId="test.choice"
      caption="Liste"
      columns={chosen.of(COLUMNS)}
      rows={head.rows}
      rowKey={(r) => r.id}
      headerFilter={head.view}
      footer={chosen.foot([
        { key: words, content: 'Total' },
        { key: 'cost', content: '60' },
      ])}
    />
  );
}
const SHARED: TableColumn<Row>[] = [
  { key: 'name', header: 'Name', name: true },
  { key: 'place', header: 'Ort' },
  { key: 'cost', header: 'Einstand', kind: 'number', needs: RIGHT, total: true },
];
function Shared() {
  const list = useTableList<Row>({ id: 'test.shared', columns: SHARED, rows: ROWS, rowKey: (r) => r.id, loads: 'all' });
  view = list.view;
  return <DataTable list={list} caption="Liste" addColumn />;
}

const show = async (what: ReactNode, caps?: Capabilities) => {
  const values = new Map<string, PrefValue>();
  const client = new TillClient(async (name, input) => {
    const { key, value } = (input ?? {}) as { key: string; value: PrefValue };
    if (name === 'prefs_list') return { status: 200, body: { ok: true, prefs: [...values].map(([k, v]) => ({ key: k, value: v, isDefault: false })) } };
    if (name === 'prefs_set') values.set(key, value);
    return { status: 200, body: { ok: true, key, value: value ?? {}, isDefault: false } };
  });
  const page = (
    <>
      <TableGear />
      {what}
    </>
  );
  const drawn = render(
    <I18nProvider>
      <MemoryRouter>
        <TillClientProvider client={client}>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={new PrefsStore(client, 'ws_test', { useCache: false })}>
              {caps === undefined ? page : <CapabilitiesContext.Provider value={caps}>{page}</CapabilitiesContext.Provider>}
            </PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return drawn;
};
const heads = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((h) => h.textContent?.replace(/\s+/g, ' ').trim() ?? '').filter((h) => h !== '');
const firstCells = () => [...screen.getByRole('table').querySelectorAll('tbody tr')].map((tr) => tr.querySelector('th, td')?.textContent);
const openGear = () => userEvent.click(document.querySelector('.page-view__trigger') as HTMLElement);
const panel = () => document.querySelector('.page-view__panel') as HTMLElement;

beforeEach(() => localStorage.clear());

describe('useColumnChoice', () => {
  it('names every column in the gear and takes one off, the buttons stay at the end', async () => {
    await show(<Own />);
    expect(heads().join('|')).toContain('Ort');
    await openGear();
    await userEvent.click(within(panel()).getByRole('checkbox', { name: /Ort/ }));
    await waitFor(() => expect(heads().join('|')).not.toContain('Ort'));
    expect(screen.getAllByRole('button', { name: 'Weg' })).toHaveLength(3);
const cells = [...(screen.getByRole('table').querySelector('tbody tr') as Element).children].map((c) => c.textContent).filter((c) => c !== '');
    expect(cells).toEqual(['Velo', '30', 'Weg']);
  });

  it('a filter and a sort on a hidden column wait until it is back', async () => {
    await show(<Own />);
    act(() => view.setFilter('place', 'Bern'));
    act(() => view.setSort('place', 'asc'));
    expect(firstCells()).toEqual(['Velo', 'Zelt']);
    await openGear();
    await userEvent.click(within(panel()).getByRole('checkbox', { name: /Ort/ }));
    await waitFor(() => expect(firstCells()).toEqual(['Velo', 'Anker', 'Zelt']));
    expect(view.activeCount).toBe(0);
    await userEvent.click(within(panel()).getByRole('checkbox', { name: /Ort/ }));
    await waitFor(() => expect(firstCells()).toEqual(['Velo', 'Zelt']));
  });

  it('the words of the total move when their column is hidden, the sum goes with its own', async () => {
    await show(<Own words="place" />);
    await openGear();
    await userEvent.click(within(panel()).getByRole('checkbox', { name: /Ort/ }));
    await waitFor(() => expect(heads().join('|')).not.toContain('Ort'));
    const foot = () => screen.getByRole('table').querySelector('tfoot')?.textContent;
    expect(foot()).toBe('Total60');
    await userEvent.click(within(panel()).getByRole('checkbox', { name: /Einstand/ }));
    // «Total» without its sum says nothing.
    await waitFor(() => expect(foot() ?? '').toBe(''));
  });

  it('a form without columns to choose, and a table that is not on screen, are not in the gear', async () => {
    const { unmount } = await show(<Own off />);
    await openGear();
    expect(within(panel()).queryByRole('checkbox')).toBeNull();
    unmount();
    await show(<Own listed={false} />);
    await openGear();
    expect(within(panel()).queryByRole('checkbox')).toBeNull();
  });
});

describe('a column that needs a right', () => {
  it.each([
    ['own rows', <Own key="o" />],
    ['own rows, a form without choice', <Own key="n" off />],
    ['the shared list', <Shared key="s" />],
  ])('%s: without the right it is nowhere, not even by name', async (_name, what) => {
    await show(what, rights(false));
    act(() => view.setFilter('cost', '>15'));
    act(() => view.setSort('cost', 'asc'));
    expect(firstCells()).toEqual(['Velo', 'Anker', 'Zelt']);
    await openGear();
    expect(document.body.textContent).not.toContain('Einstand');
    expect(document.body.innerHTML).not.toContain('Einstand');
    expect(screen.getByRole('table').querySelector('tfoot')?.textContent ?? '').not.toContain('60');
  });

  it.each([
    ['own rows', <Own key="o" />],
    ['the shared list', <Shared key="s" />],
  ])('%s: with the right it is a column like the others', async (_name, what) => {
    await show(what, rights(true));
    act(() => view.setSort('cost', 'asc'));
    expect(firstCells()).toEqual(['Anker', 'Zelt', 'Velo']);
    await openGear();
    expect(within(panel()).getByRole('checkbox', { name: /Einstand/ })).toBeTruthy();
  });

  it.each(['loading', 'failed'] as const)('while the engine has not said who is here (%s) the name does not show', async (status) => {
    await show(<Shared />, rights(true, status));
    expect(document.body.innerHTML).not.toContain('Einstand');
  });
});
