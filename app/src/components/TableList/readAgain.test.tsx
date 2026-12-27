/**
 * A list read to its end that is read again (the item page's «Bewegungen», third check of the stock tables, 26.12.2026):
 * what stood stays, empty or filled, with and without a remembered sort. A first read still shows the loading shape, and a
 * first read that fails is an error, never an empty list. Invented rows.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useCallback, useMemo, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type Err } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { useKeptRows } from '../../lib/useDesk';
import { DataTable } from '../DataTable';
import { useAllRows, useTableList, type RowPage, type TableColumn, type TableList } from './index';

interface Mv { id: string; day: string; qty: number }
const COLUMNS: TableColumn<Mv>[] = [
  { key: 'day', header: 'Datum', kind: 'date', name: true },
  { key: 'qty', header: 'Menge', kind: 'number' },
];
type Ans = RowPage<Mv> | Err;
let pending: ((a: Ans) => void)[] = [];
let latest: TableList<Mv>;
let out: { loading: boolean; failed: Err | null; error: Err | undefined; rows: number; complete: boolean; reading: boolean };
const byId = (m: Mv) => m.id;

function Card({ version, kept }: { version: number; kept: boolean }) {
  const read = useCallback(async (): Promise<Ans> => { void version; return new Promise<Ans>((r) => pending.push(r)); }, [version]);
  const all = useAllRows<Mv>(read);
  const keptRows = useKeptRows(all);
  const moves = kept ? keptRows : { ...all, failed: null };
  const columns = useMemo(() => COLUMNS, []);
  const list = useTableList<Mv>({ id: 'kept-moves', columns, rows: moves.rows, rowKey: byId, loads: moves.loads });
  latest = list;
  out = { loading: moves.loading, failed: moves.failed, error: moves.error, rows: moves.rows.length, complete: moves.loads.complete, reading: moves.loads.reading };
  if (moves.error !== undefined) return <p>FEHLER</p>;
  return <DataTable list={list} caption="Bewegungen" loading={moves.loading} emptyState={<p>LEER</p>} />;
}
function tree(node: ReactNode) {
  const client = new TillClient(async (name) => (name === 'prefs_list' ? { status: 200, body: { ok: true, prefs: [] } } : { status: 200, body: { ok: true } }));
  return (
    <I18nProvider><MemoryRouter><TillClientProvider client={client}><WorkspaceProvider initialId="ws_test">
      <PrefsProvider store={new PrefsStore(client, 'ws_test', { useCache: false })}>{node}</PrefsProvider>
    </WorkspaceProvider></TillClientProvider></MemoryRouter></I18nProvider>
  );
}
const tick = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const answer = async (a: Ans) => { const r = pending.shift()!; await act(async () => { r(a); await Promise.resolve(); }); await tick(); };
const shape = () => ({ leer: screen.queryByText('LEER') !== null, table: screen.queryByRole('table') !== null, fehler: screen.queryByText('FEHLER') !== null, waiting: latest.waiting, ...out });
const ROWS: Mv[] = [{ id: 'a', day: '2026-01-02', qty: 3 }, { id: 'b', day: '2026-01-01', qty: -1 }];

beforeEach(() => { window.localStorage.clear(); pending = []; });

describe.each([false, true])('a list read to its end, read again (a sort is remembered: %s)', (sorted) => {
  const start = async () => {
    if (sorted) window.localStorage.setItem('till.head.kept-moves', JSON.stringify({ filters: {}, sort: { key: 'qty', dir: 'asc' } }));
    const view = render(tree(<Card version={1} kept />));
    await tick();
    return { again: async (v: number) => { view.rerender(tree(<Card version={v} kept />)); await tick(); } };
  };

  it('empty: loading at first, then its empty state, which stays while it is read again and when that read fails', async () => {
    // LOADING-PROOF-EXEMPT: the test holds the read itself: `answer` hands over the reply of the request that `start` sent, and throws without one.
    const { again } = await start();
    expect(shape()).toMatchObject({ leer: false, fehler: false });
    await answer({ rows: [], total: 0 });
    expect(shape()).toMatchObject({ leer: true, waiting: false });
    await again(2);
    expect(shape()).toMatchObject({ leer: true, waiting: false, reading: true });
    await answer({ ok: false, error: 'transport_error' } as Err);
    expect(shape()).toMatchObject({ leer: true, fehler: false });
    expect(out.failed).not.toBeNull();
  });

  it('filled: the rows stay on screen while they are read again', async () => {
    const { again } = await start();
    await answer({ rows: ROWS, total: 2 });
    expect(shape()).toMatchObject({ table: true, waiting: false, rows: 2 });
    await again(2);
    expect(shape()).toMatchObject({ table: true, waiting: false, rows: 2, reading: true });
    await answer({ rows: ROWS, total: 2 });
    expect(shape()).toMatchObject({ table: true, waiting: false, rows: 2 });
  });

  it('a first read that fails is an error, not an empty list', async () => {
    await start();
    await answer({ ok: false, error: 'transport_error' } as Err);
    expect(shape()).toMatchObject({ fehler: true, leer: false });
  });
});
