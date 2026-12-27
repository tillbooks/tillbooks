/**
 * The bench of the view tests (US-G00.17): a real `DataTable` with its gear, and an engine that keeps preferences and views as
 * the real one does (`test/customization/table-views.test.mjs` holds that one). SYNTHETIC BY CONSTRUCTION.
 */
import type { ReactNode } from 'react';
import { beforeEach, expect } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type Err } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { SurfaceHeader } from '../SurfaceHeader';
import { ListRows, TableGear, useTableList, useViewNames, type TableColumn, type TableList } from './index';

interface Receipt {
  id: string;
  name: string;
  place: string;
  minor: number;
}
const ROWS: Receipt[] = [
  { id: 'a', name: 'Zahnrad Meier', place: 'Uster', minor: 100000 },
  { id: 'b', name: 'Bäckerei Ähre', place: 'Chur', minor: 2000 },
  { id: 'c', name: 'Bergwerk Sonnhalde', place: 'Chur', minor: 9900 },
];
const COLUMNS: TableColumn<Receipt>[] = [
  { key: 'name', header: 'Lieferant', name: true },
  { key: 'place', header: 'Ort' },
  { key: 'amount', header: 'Betrag', kind: 'amount', value: (r) => ({ minor: r.minor, currency: 'CHF' }) },
];
const VIEWS = { kind: 'vendor_bill' };
const byId = (r: Receipt): string => r.id;
/** The list as the page last drew it. */
export let latest: TableList<Receipt>;

function Page() {
  const list = useTableList<Receipt>({ id: 'receipts', rowKey: byId, loads: 'all', rows: ROWS, columns: COLUMNS, views: VIEWS });
  latest = list;
  return (
    <>
      <SurfaceHeader title="Belege" {...list.count} actions={<TableGear />} />
      <DataTable list={list} caption="Belege" />
    </>
  );
}

/** The same page with the names of its views on it (`tables.view_names`), and its rows as the phone draws them. */
export function NamedPage({ rows = ROWS, whole }: { rows?: Receipt[]; whole?: Receipt[] }) {
  const list = useTableList<Receipt>({ id: 'receipts', rowKey: byId, loads: 'all', rows, columns: COLUMNS, views: VIEWS, namesOnPage: true, whole });
  const named = useViewNames(list);
  latest = list;
  return (
    <>
      <SurfaceHeader title="Belege" {...list.count} titleMenu={named.titleMenu} toolbar={named.bar} actions={<TableGear />} />
      {named.side}
      <div {...named.panel}>
        <ListRows list={list} caption="Belege" rowLabel={(r) => r.name} onRowClick={() => undefined} addColumn />
      </div>
    </>
  );
}

export type Row = Record<string, unknown> & { viewId: string; shared: boolean };
export const view = (over: Partial<Row>): Row => ({ viewId: 'v1', name: 'Kleine', shared: false, isDefault: false, tableId: 'receipts', columns: ['name', 'amount'], widths: {}, sort: [], filters: { amount: '<50' }, ...over });

const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function engine(seed: Row[] = [], prefs: Record<string, PrefValue> = {}) {
  const values = new Map<string, PrefValue>(Object.entries(prefs));
  const rows = [...seed];
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const state = {
    refuse: '',
    /** What never reaches the engine: no answer comes. */
    off: [] as string[],
    /** The answer to an update, to a create, is lost after the engine took it. */
    lose: false,
    loseCreate: false,
    /** A create never reaches the engine. */
    never: false,
    taken: false,
    /** What the engine answers to the next writes. */
    wrong: '',
    hold: null as Promise<void> | null,
    slow: [] as Promise<void>[],
  };
  let n = 0;
  const client = new TillClient(async (name, input) => {
    const body = (input ?? {}) as Record<string, unknown>;
    calls.push({ name, input: body });
    if (state.off.includes(name)) return { status: 0, body: { ok: false, error: 'transport_error' } as Err };
    if (state.refuse === name) return { status: 403, body: { ok: false, error: 'permission_denied' } as Err };
    if (state.taken && /^(create|update)_saved_view$/.test(name)) return { status: 422, body: { ok: false, error: 'view_name_taken' } as Err };
    if (state.wrong !== '' && /^(create|update)_saved_view$/.test(name)) return { status: 422, body: { ok: false, error: state.wrong } as Err };
    if (state.never && name === 'create_saved_view') return { status: 0, body: { ok: false, error: 'transport_error' } as Err };
    const done = (more: Record<string, unknown> = {}) => ({ status: 200, body: { ok: true as const, ...more } });
    switch (name) {
      case 'prefs_list':
        return done({ prefs: [...values].map(([key, value]) => ({ key, value, isDefault: false })) });
      case 'prefs_set':
        values.set(body.key as string, body.value as PrefValue);
        return done({ key: body.key, value: body.value, isDefault: false });
      case 'list_saved_views':
        if (state.hold !== null) {
          const old = done({ savedViews: rows.map((r) => ({ ...r })) });
          await state.hold;
          return old;
        }
        return done({ savedViews: rows.filter((r) => r.tableId === body.tableId).map((r) => ({ ...r })) });
      case 'create_saved_view': {
        const { name: called, columns, widths, sort, filters, shared, isDefault, tableId } = body;
        const row = { viewId: `n${(n += 1)}`, name: called, columns, widths, sort, filters, shared: shared === true, isDefault, tableId } as Row;
        await state.slow.shift();
        rows.push(row);
        if (state.loseCreate) return { status: 0, body: { ok: false, error: 'transport_error' } as Err };
        return done({ savedView: row });
      }
      case 'update_saved_view': {
        const row = rows.find((r) => r.viewId === body.viewId);
        if (row === undefined) return { status: 404, body: { ok: false, error: 'not_found' } as Err };
        const patch = body.patch as Record<string, unknown>;
        const parts = Object.entries((body.expected ?? {}) as Record<string, unknown>).filter(([k, v]) => !eq(row[k], v) && !eq(row[k], patch[k]));
        if (parts.length > 0) return { status: 409, body: { ok: false, error: 'view_changed_since', savedView: { ...row } } as Err };
        Object.assign(row, patch);
        if (patch.isDefault === true) for (const r of rows) if (r !== row && r.shared === row.shared) r.isDefault = false;
        const answer = done({ savedView: { ...row } });
        await state.slow.shift();
        return state.lose ? { status: 0, body: { ok: false, error: 'transport_error' } as Err } : answer;
      }
      case 'delete_saved_view':
        if (!rows.some((r) => r.viewId === body.viewId)) return { status: 404, body: { ok: false, error: 'not_found' } as Err };
        return done({ savedView: rows.splice(rows.findIndex((r) => r.viewId === body.viewId), 1)[0] });
      default:
        return done();
    }
  });
  const of = (name: string) => calls.filter((c) => c.name === name);
  return { client, values, rows, calls, of, state };
}
export type Engine = ReturnType<typeof engine>;

export async function mount(on: Engine, may = true, actor = 'user:test', page: ReactNode = <Page />) {
  const caps = { status: 'ready', whoami: { actor }, can: (c: string) => c !== 'manage_saved_views' || may } as never;
  const out = render(
    <I18nProvider>
      <MemoryRouter initialEntries={['/belege']}>
        <TillClientProvider client={on.client}>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <PrefsProvider store={new PrefsStore(on.client, 'ws_test', { useCache: false })}>
                {page}
              </PrefsProvider>
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </TillClientProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
  await waitFor(() => expect(latest.waiting).toBe(false));
  return out;
}
export const reload = async (on: Engine, out: { unmount: () => void }) => {
  out.unmount();
  // A new client is a new visit: nothing read before is known.
  const fresh = { ...on, client: new TillClient((name, input) => on.client.call(name, input as Record<string, unknown>) as never) };
  return mount(fresh);
};
export const names = () => latest.rows.map((r) => r.id).join('');
export const keys = () => latest.columns.map((c) => c.key).join(' ');
export const gear = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
  return { user, group: screen.getByRole('radiogroup', { name: 'Ansicht' }) };
};
export const line = (name: string | RegExp) => screen.getByRole('radio', { name });

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

export const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
/** Holds the answer to the next save until it is called: the engine has stored it by then. */
export function holdNext(on: Engine): () => void {
  let go: () => void = () => undefined;
  on.state.slow.push(new Promise((r) => (go = r)));
  return () => go();
}
/** What of a person's changes waits in this browser, over any view. */
export const waiting = (): string | null => window.localStorage.getItem('till.views.ws_test/receipts/user:test') ?? window.sessionStorage.getItem('till.views.ws_test/receipts/user:test');
export const alerts = () => screen.queryAllByRole('alert').map((a) => a.textContent);
export const saves = (on: Engine) => on.of('update_saved_view').map((c) => c.input as { patch: Record<string, unknown>; expected?: Record<string, unknown> });
/** One of a view's own acts, in the open gear. */
export async function choose(user: Awaited<ReturnType<typeof gear>>['user'], name: string, what: string) {
  await user.click(screen.getByRole('button', { name: `Aktionen für ${name}` }));
  await user.click(screen.getByRole('menuitem', { name: what }));
}
