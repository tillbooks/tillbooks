/**
 * «The size decides» in the table (`docs/planning/design/size-decides.md`). jsdom lays nothing out, so every column has a width given
 * here and the frame is told its room by hand; the pictures are the browser's. SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext } from '../../lib/capabilities';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { DataTable } from '../DataTable';
import { MeasuredList } from './NarrowList';
import { PageRoomProvider, type PageRoom } from '../../lib/pageRoom';
import { tellRoomless, useColumnLayout, useRoomless } from '../../lib/columnLayout';
import { allowConsole } from '../../test-console';
import { TableColumnsMenu } from './TableColumnsMenu';
import { engine, view } from './tableViews.fixture';
import { useTableList, type TableColumn, type TableList } from './useTableList';

interface Row { id: string; name: string; group: string; unit: string; stock: number; sold: number }
const ROWS: Row[] = ['Schraube M4', 'Mutter M4', 'Holzleiste'].map((name, i) => ({ id: `i${i}`, name, group: i === 2 ? 'Holz' : 'Metall', unit: 'Stk', stock: 10 + i, sold: 5 * i + 1 }));
const COLUMNS: TableColumn<Row>[] = [
  { key: 'name', header: 'Name', name: true },
  { key: 'group', header: 'Gruppe', kind: 'category', plain: true },
  { key: 'unit', header: 'Einheit', kind: 'category', plain: true },
  { key: 'stock', header: 'Lager', kind: 'number' },
  { key: 'sold', header: 'Verkauft', kind: 'number', plain: true },
];
/** The name asks for 200 at the most; all of them 650, the pinned ones 290. */
const WIDTH: Record<string, number> = { name: 200, group: 150, unit: 100, stock: 90, sold: 110 };
let room = 1000;
const watchers = new Set<() => void>();
const real = { rect: Element.prototype.getBoundingClientRect, client: Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth') };

beforeEach(() => {
  room = 1000;
  watchers.clear();
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly told: () => void) {}
    observe() { watchers.add(this.told); }
    unobserve() {}
    disconnect() { watchers.delete(this.told); }
  });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const key = this instanceof HTMLElement ? this.dataset.colKey : undefined;
    return { width: key === undefined ? 0 : (WIDTH[key] ?? 0), height: 0, top: 0, bottom: 0, left: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => room });
});
afterEach(() => {
  cleanup();
  Element.prototype.getBoundingClientRect = real.rect;
  if (real.client !== undefined) Object.defineProperty(Element.prototype, 'clientWidth', real.client);
  vi.unstubAllGlobals();
});

const rowKey = (r: Row) => r.id;
type Options = { columns?: TableColumn<Row>[]; rest?: 'page' | 'opened'; expand?: Parameters<typeof DataTable<Row>>[0]['expand']; rowHref?: (row: Row) => string | undefined; acts?: boolean; rows?: Row[]; alone?: boolean; views?: { kind: string } };
let latest: TableList<Row> | null = null;
function Page({ columns = COLUMNS, rows = ROWS, rest = 'page', expand, rowHref, acts, alone, views }: Options) {
  const list = useTableList<Row>({ id: 'things', columns: useMemo(() => columns, [columns]), rows, rowKey, loads: 'all', ...(rest === undefined ? {} : { rest }), ...(acts === undefined ? {} : { acts }), ...(views === undefined ? {} : { views }) });
  latest = list;
  const opens = { ...(expand === undefined ? {} : { expand }), ...(rowHref === undefined ? {} : { rowHref }) };
  if (alone === true) return <><TableColumnsMenu /><DataTable list={list} caption="Artikel" {...opens} /></>;
  return (
    <>
      <TableColumnsMenu />
      <MeasuredList><DataTable list={list} caption="Artikel" addColumn {...opens} /></MeasuredList>
    </>
  );
}
function mount(page: React.ReactElement, prefs: Record<string, unknown> = {}) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value as never);
  const client = new TillClient(async () => ({ status: 200, body: { ok: true, prefs: [] } }));
  const wrap = (child: React.ReactElement) => (
    <MemoryRouter><TillClientProvider client={client}><I18nProvider initialLocale="de-CH"><WorkspaceProvider initialId="ws_test"><PrefsProvider store={store}>{child}</PrefsProvider></WorkspaceProvider></I18nProvider></TillClientProvider></MemoryRouter>
  );
  const view = render(wrap(page));
  return { store, again: (child: React.ReactElement) => view.rerender(wrap(child)) };
}
const to = (width: number) => ((room = width), act(() => [...watchers].forEach((told) => told())));
const heads = () => Array.from(document.querySelectorAll<HTMLElement>('thead th[data-col-key]')).map((th) => th.dataset.colKey).join(' ');
const pin = (name: string) => screen.getByRole('button', { name: `Immer zeigen: ${name}` });
/** The mouse goes there; null: out of the window. */
const mouse = (at: Element | null) => act(() => void (at === null ? fireEvent(document.body, new MouseEvent('pointerout', { bubbles: true, relatedTarget: null })) : fireEvent.pointerOver(at, { pointerType: 'mouse' })));
const headOf = (key: string) => document.querySelector<HTMLElement>(`thead th[data-col-key="${key}"]`) as HTMLElement;
const row = () => document.querySelector('tbody tr') as Element;
/** What waits for a click that may still come. */
const soon = () => act(() => new Promise((done) => setTimeout(done, 80)));
const twoLines = () => document.querySelector('.narrow-list--lines') !== null;
const ALL = 'name group unit stock sold';

describe('which columns stand', () => {
  it('the last ones that may leave go first, the pinned ones stand, and each comes back', () => {
    mount(<Page />);
    expect(heads()).toBe(ALL);
    to(649);
    expect(heads()).toBe('name group unit stock');
    to(539);
    expect(heads()).toBe('name group stock');
    to(439);
    expect(heads()).toBe('name stock');
    expect(twoLines()).toBe(false);
    to(459);
    expect(heads()).toBe('name stock');
    to(460);
    expect(heads()).toBe('name group stock');
    to(1000);
    expect(heads()).toBe(ALL);
  });

  it('only where not even the pinned ones fit the row takes two lines, with every column', () => {
    mount(<Page />);
    to(290);
    expect([heads(), twoLines()]).toEqual(['name stock', false]);
    to(289);
    expect([heads(), twoLines()]).toEqual([ALL, true]);
    to(290);
    expect([heads(), twoLines()]).toEqual(['name stock', false]);
  });

  it('a list that does not say where the rest is shown, one set to «Immer alle», and a column nobody read keep all', () => {
    room = 300;
    mount(<Page rest={undefined as never} />);
    cleanup();
    mount(<Page />, { 'tables.column_room': 'all', 'tables.narrow_rows': 'table' });
    expect(heads()).toBe(ALL);
    expect(screen.queryByRole('button', { name: /Immer zeigen/ })).toBeNull();
    cleanup();
    mount(<Page columns={COLUMNS.map(({ plain: _, ...c }) => c)} />, { 'tables.narrow_rows': 'table' });
    expect(heads()).toBe(ALL);
  });

  it('where the list pays or books, only a column that says it is spare may leave', () => {
    room = 300;
    mount(<Page acts columns={COLUMNS.map((c) => (c.key === 'group' ? { ...c, spare: true } : c))} />, { 'tables.narrow_rows': 'table' });
    expect(heads()).toBe('name unit stock sold');
    expect(pin('Einheit')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(pin('Einheit'));
    expect(heads()).toBe('name unit stock sold');
  });
});

describe('what a person can do about it', () => {
  it('the gear names what has no room, a pin brings it back, and nothing but the pin is stored', () => {
    room = 560;
    const { store } = mount(<Page />);
    expect(heads()).toBe('name group unit stock');
    const line = document.querySelector<HTMLElement>('[data-column="sold"]') as HTMLElement;
    expect(line).toHaveAttribute('data-roomless');
    expect(within(line).getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
    expect(document.querySelector('caption')?.textContent).toContain('1 Spalte ohne Platz: Verkauft');
    fireEvent.click(pin('Verkauft'));
    expect(heads()).toBe('name group stock sold');
    expect(store.value('tables.columns')).toEqual({ things: { on: [], off: [], pinned: ['sold'] } });
    fireEvent.click(pin('Verkauft'));
    expect(heads()).toBe('name group unit stock');
    expect(store.value('tables.columns')).toEqual({});
  });

  it('a pin taken off lets a column go; one that names the row keeps it', () => {
    room = 430;
    mount(<Page />);
    expect(heads()).toBe('name stock');
    fireEvent.click(pin('Lager'));
    expect(heads()).toBe('name group');
    expect(pin('Name')).toHaveAttribute('aria-disabled', 'true');
  });

  it('«+» offers it, and choosing it there pins it', () => {
    room = 560;
    mount(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Verkauft' }));
    expect(heads()).toBe('name group stock sold');
  });

  it('a change of width stores nothing', () => {
    const { store } = mount(<Page />);
    for (const width of [600, 450, 280, 900]) to(width);
    expect(store.value('tables.columns') ?? {}).toEqual({});
  });
});

describe('what does not leave now', () => {
  it('a column that sorts comes, and goes only when the pointer leaves the head', () => {
    room = 560;
    mount(<Page />);
    to(1000);
    const sort = () => fireEvent.click(document.querySelector('th[data-col-key="sold"] .hf-cell button') as HTMLElement);
    sort();
    to(560);
    expect(heads()).toBe('name group stock sold');
    // Descending, then the list's own order again: the column stays under the pointer, and goes with it.
    mouse(headOf('sold'));
    sort();
    sort();
    expect(heads()).toBe('name group stock sold');
    mouse(row());
    expect(heads()).toBe('name group unit stock');
  });

  it('a column whose edge was moved stays, whatever the room does, and keeps the focus', () => {
    mount(<Page />, { 'tables.narrow_rows': 'table' });
    const edge = screen.getByRole('separator', { name: /Verkauft/ });
    act(() => edge.focus());
    fireEvent.keyDown(edge, { key: 'ArrowRight' });
    to(560);
    expect(heads().split(' ')).toContain('sold');
    to(420);
    expect(heads()).toBe('name stock sold');
    expect(document.activeElement).toBe(edge);
  });

  it('a column that is taken away while it has no room is named nowhere', () => {
    room = 560;
    const { again } = mount(<Page />);
    expect(document.body.textContent).toContain('Verkauft');
    again(<Page columns={COLUMNS.filter((c) => c.key !== 'sold')} />);
    expect(document.body.textContent).not.toContain('Verkauft');
  });
});

describe('the foot', () => {
  const sums = COLUMNS.map((c) => (c.key === 'stock' ? { ...c, total: true } : c));
  it('a sum is pinned; taken off, it goes with its column and no word «Total» stands alone', () => {
    room = 300;
    mount(<Page columns={sums} />);
    expect(document.querySelector('tfoot')?.textContent).toBe('Total33');
    fireEvent.click(pin('Lager'));
    to(280);
    expect(heads()).toBe('name');
    expect(document.querySelector('tfoot')).toBeNull();
  });
  it('the word moves to a column that stands', () => {
    room = 300;
    mount(<Page columns={[sums[1], sums[0], ...sums.slice(2)] as TableColumn<Row>[]} />);
    expect(heads()).toBe('name stock');
    expect(document.querySelector('tfoot')?.textContent).toBe('Total33');
  });
});

describe('what the critic of 25.12.2026 found without a test', () => {
  const Roomless = () => <p data-testid="roomless">{[...useRoomless('things')].join(' ')}</p>;

  it('a column switched on with «+» shows, also where it has no room', () => {
    room = 560;
    mount(<Page columns={COLUMNS.map((c) => (c.key === 'sold' ? { ...c, hidden: true } : c))} />);
    expect(heads()).toBe('name group unit stock');
    fireEvent.click(screen.getByRole('button', { name: 'Spalte einblenden' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Verkauft' }));
    expect(heads()).toBe('name group stock sold');
  });

  it('a column in the list’s own order never leaves', () => {
    room = 300;
    mount(<Page columns={COLUMNS.map((c) => (c.key === 'sold' ? { ...c, ownOrder: true } : c))} />, { 'tables.narrow_rows': 'table' });
    expect(heads()).toBe('name stock sold');
    expect(pin('Verkauft')).toHaveAttribute('aria-disabled', 'true');
  });

  it('nor one the page’s own filter asks about, nor one that filters', () => {
    room = 560;
    const { again } = mount(<Page columns={COLUMNS.map((c) => (c.key === 'sold' ? { ...c, meanwhile: 'shown' as const } : c))} />);
    expect(heads()).toBe('name group stock sold');
    again(<Page />);
    to(1000);
    act(() => latest?.view.replaceState({ filters: { sold: '>1' }, sort: null }));
    to(560);
    expect(heads()).toBe('name group stock sold');
  });

  it('nor one a filter of the page folded and the person turned back', () => {
    mount(<Page columns={COLUMNS.map((c) => (c.key === 'sold' ? { ...c, meanwhile: 'away' as const } : c))} />);
    expect(heads()).toBe('name group unit stock');
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-column="sold"]') as HTMLElement).getByRole('checkbox'));
    to(560);
    expect(heads()).toBe('name group stock sold');
  });

  it('nor under the pointer when its sort or filter ends, on a page whose columns and rows are made anew by that', () => {
    let setArranged: (on: boolean) => void = () => undefined;
    function Restless() {
      const [arranged, set] = useState(false);
      setArranged = set;
      const columns = useMemo(() => COLUMNS.map((c) => ({ ...c, value: (r: Row) => (arranged ? r : { ...r })[c.key as 'name'] })), [arranged]);
      const rows = useMemo(() => (arranged ? [...ROWS] : ROWS), [arranged]);
      return <Page columns={columns} rows={rows} />;
    }
    mount(<Restless />);
    const arrange = (filters: Record<string, string>, sort: { key: string; dir: 'asc' } | null) => {
      // The rows are other ones, and so are the widths a little.
      const on = Object.keys(filters).length > 0 || sort !== null;
      WIDTH.stock = on ? 88 : 90;
      act(() => latest?.view.replaceState({ filters, sort }));
      act(() => setArranged(on));
    };
    arrange({}, null);
    mouse(headOf('sold'));
    arrange({ sold: '>1' }, null);
    to(560);
    arrange({}, null);
    expect(heads()).toBe('name group stock sold');
    arrange({}, { key: 'sold', dir: 'asc' });
    arrange({}, null);
    expect(heads()).toBe('name group stock sold');
    mouse(null);
    expect(heads()).toBe('name group unit stock');
    // The hand is not on the head (a chip above the list): it goes at once.
    arrange({ sold: '>1' }, null);
    expect(heads()).toBe('name group stock sold');
    arrange({}, null);
    expect(heads()).toBe('name group unit stock');
  });

  it('by keyboard: the head that ended its order stays while it has the focus', async () => {
    room = 560;
    mount(<Page />, { 'tables.narrow_rows': 'table' });
    act(() => latest?.view.replaceState({ filters: {}, sort: { key: 'sold', dir: 'desc' } }));
    const button = headOf('sold').querySelector('.hf-sort') as HTMLElement;
    act(() => button.focus());
    fireEvent.click(button);
    expect(latest?.view.state.sort).toBeNull();
    expect(heads()).toBe('name group stock sold');
    act(() => button.blur());
    await soon();
    expect(heads()).toBe('name group unit stock');
  });

  describe('the filter of a column without room', () => {
    const start = async () => {
      mount(<Page />, { 'tables.narrow_rows': 'table' });
      mouse(headOf('sold'));
      fireEvent.click(within(headOf('sold')).getByRole('button', { name: /^Filter/ }));
      const field = document.querySelector<HTMLInputElement>('.hf-menu__top input') as HTMLInputElement;
      act(() => field.focus());
      fireEvent.change(field, { target: { value: '>1' } });
      to(560);
      await soon();
      fireEvent.change(field, { target: { value: '' } });
      await soon();
      return field;
    };
    it('emptied, it keeps its open panel wherever pointer and focus are; closed, the column goes', async () => {
      const field = await start();
      expect(heads()).toBe('name group stock sold');
      mouse(row());
      act(() => field.blur());
      await soon();
      expect([heads(), document.contains(field)]).toEqual(['name group stock sold', true]);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(document.contains(field)).toBe(false);
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      await soon();
      expect(heads()).toBe('name group unit stock');
    });
    it('a panel that closes is asked about by itself, whoever closed it', async () => {
      const field = await start();
      mouse(row());
      act(() => field.blur());
      await soon();
      fireEvent.click(within(headOf('sold')).getByRole('button', { name: /^Filter/ }));
      await soon();
      expect([heads(), document.contains(field)]).toEqual(['name group unit stock', false]);
    });
    it('a press on a row closes the panel, and the column goes only after the click', async () => {
      const field = await start();
      const cell = row().children[1] as Element;
      mouse(cell);
      fireEvent.pointerDown(cell, { button: 0, pointerType: 'mouse' });
      fireEvent.mouseDown(cell);
      act(() => field.blur());
      await soon();
      expect([heads(), document.contains(field)]).toEqual(['name group stock sold', false]);
      fireEvent.pointerUp(cell, { button: 0, pointerType: 'mouse' });
      expect(heads()).toBe('name group stock sold');
      fireEvent.click(cell);
      await soon();
      expect(heads()).toBe('name group unit stock');
    });
    it('several emptied after the window got narrower: the table is the one of a fresh start', async () => {
      await start();
      mouse(row());
      act(() => latest?.view.replaceState({ filters: { sold: '>1', unit: 'Stk', group: 'Metall' }, sort: null }));
      to(300);
      act(() => latest?.view.replaceState({ filters: {}, sort: null }));
      fireEvent.keyDown(document, { key: 'Escape' });
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      await soon();
      expect(heads()).toBe('name stock');
    });
  });

  it('«Immer alle» and back: the size decides again', () => {
    const { store } = mount(<Page />, { 'tables.narrow_rows': 'table' });
    to(430);
    to(440);
    // The 20 px it needs to come back are of the table before, not of the one that comes.
    expect(heads()).toBe('name stock');
    act(() => void store.set('tables.column_room', 'all'));
    expect(heads()).toBe(ALL);
    act(() => void store.set('tables.column_room', 'size'));
    expect(heads()).toBe('name group stock');
  });

  it('nothing stays from the view before: over several views no column piles up', async () => {
    room = 440;
    const on = engine([
      view({ viewId: 'v1', name: 'Verkauft', tableId: 'things', columns: ALL.split(' '), filters: { sold: '>1' } }),
      view({ viewId: 'v2', name: 'Stück', tableId: 'things', columns: ALL.split(' '), filters: { unit: 'Stk' } }),
    ]);
    const caps = { status: 'ready', whoami: { actor: 'user:test' }, can: () => true } as never;
    render(
      <MemoryRouter><TillClientProvider client={on.client}><I18nProvider initialLocale="de-CH"><WorkspaceProvider initialId="ws_test"><CapabilitiesContext.Provider value={caps}><PrefsProvider store={new PrefsStore(on.client, 'ws_test', { useCache: false })}>
        <Page views={{ kind: 'things' }} />
      </PrefsProvider></CapabilitiesContext.Provider></WorkspaceProvider></I18nProvider></TillClientProvider></MemoryRouter>,
    );
    await waitFor(() => expect(latest?.waiting).toBe(false));
    const open = (id: string | null) => act(async () => latest?.views?.show(id));
    expect(heads()).toBe('name group stock');
    await open('v1');
    expect(heads()).toBe('name stock sold');
    // Its filter is emptied under the hand: it stays, but not in another view.
    mouse(headOf('sold'));
    act(() => latest?.view.replaceState({ filters: {}, sort: null }));
    expect(heads()).toBe('name stock sold');
    await open('v2');
    expect(heads()).toBe('name unit stock');
    // A width moved by hand is of this view.
    fireEvent.keyDown(within(headOf('unit')).getByRole('separator'), { key: 'ArrowRight' });
    await open(null);
    expect(heads()).toBe('name group stock');
  });

  it('a line of the gear keeps the focus when its column loses its room', () => {
    room = 540;
    mount(<Page />);
    const box = () => within(document.querySelector<HTMLElement>('[data-column="unit"]') as HTMLElement).getByRole('checkbox');
    act(() => box().focus());
    const was = box();
    to(530);
    expect(document.querySelector('[data-column="unit"]')).toHaveAttribute('data-roomless');
    expect(box()).toBe(was);
    expect(document.activeElement).toBe(was);
  });

  it('while an edge is dragged nothing leaves; let go, the others give way to it', () => {
    mount(<Page />, { 'tables.narrow_rows': 'table' });
    const edge = screen.getByRole('separator', { name: /Verkauft/ });
    fireEvent.pointerDown(edge, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(edge, { clientX: 200, pointerId: 1 });
    to(560);
    expect(heads()).toBe(ALL);
    fireEvent.pointerUp(edge, { clientX: 200, pointerId: 1 });
    expect(heads()).toBe('name stock sold');
  });

  it('a width dragged long before counts with no more than a long text', () => {
    room = 290 + 150 + 320;
    mount(<Page columns={COLUMNS.filter((c) => c.key !== 'sold')} />, { 'tables.column_widths': { things: { unit: 900 } } });
    expect(heads()).toBe('name group unit stock');
    to(room - 1);
    expect(heads()).toBe('name group stock');
  });

  it('the other columns are drawn in the turn that hears of the room, not in a later one', () => {
    allowConsole(/not wrapped in act|flushSync/);
    mount(<Page />);
    room = 560;
    [...watchers].forEach((told) => told());
    expect(heads()).toBe('name group unit stock');
  });

  it('a list that went from the screen names no column any more', () => {
    room = 560;
    const { again } = mount(<><Page /><Roomless /></>);
    expect(screen.getByTestId('roomless')).toHaveTextContent('sold');
    again(<Roomless />);
    expect(screen.getByTestId('roomless')).toBeEmptyDOMElement();
    act(() => tellRoomless('things', []));
  });

  it('decides by the room the list will have, and a long list judges nothing while the menu slides', () => {
    room = 420;
    const page: PageRoom = { settled: () => 1000, report: () => undefined, turn: '' };
    const many = Array.from({ length: 400 }, (_, i): Row => ({ ...(ROWS[i % 3] as Row), id: `r${i}` }));
    mount(<PageRoomProvider value={page}><Page rows={many} /></PageRoomProvider>);
    expect(heads()).toBe(ALL);
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '401');
  });

  it('a list in a side panel has its own room, not the page’s', () => {
    room = 560;
    const page: PageRoom = { settled: () => 1000, report: (_, asked) => { if (asked !== null) throw new Error('asked the page'); }, turn: '' };
    mount(<PageRoomProvider value={page}><aside><Page alone /></aside></PageRoomProvider>);
    expect(heads()).toBe('name group unit stock');
  });

  it('pins are the person’s for the list, whichever view is open', () => {
    const cols = [{ key: 'a', label: 'A', pin: 'locked' as const }, { key: 'b', label: 'B', pin: 'free' as const }];
    function View() {
      const layout = useColumnLayout('things', cols, { view: { id: 'v1', columns: ['a', 'b'], changed: false, set: () => { throw new Error('the view changed'); } } });
      return <button type="button" onClick={() => layout.pin?.('b', true)}>{layout.entries.filter((e) => e.pinned).map((e) => e.key).join(' ')}</button>;
    }
    const { store } = mount(<View />);
    fireEvent.click(screen.getByRole('button', { name: 'a' }));
    expect(screen.getByRole('button')).toHaveTextContent('a b');
    expect(store.value('tables.columns')).toEqual({ things: { on: [], off: [], pinned: ['b'] } });
  });
});

describe('a card whose rows open below themselves', () => {
  const expand = { label: (r: Row) => r.name, render: (r: Row) => <p>Mehr zu {r.name}</p> };
  const card = (more: Partial<Options> = {}) => <Page alone rest="opened" expand={expand} {...more} />;
  const said = () => [...document.querySelectorAll('.data-table-rest > div')].map((div) => div.textContent);
  const open = (name: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}`) }));
  const field = (key: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${key}"]`) as HTMLInputElement;
  /** Every column but the name is typed in; what is typed is stored on leaving. */
  const TYPED = COLUMNS.map((c) => (c.name === true ? c : { ...c, value: (r: Row) => r[c.key as 'unit'], render: (r: Row) => (r.id === 'i0' ? <input aria-label={c.key} defaultValue={String(r[c.key as 'unit'])} /> : 'x') }));

  it('what has no room stands first in the opened part, by its name and its own cell, and comes back into the row', () => {
    room = 440;
    mount(card());
    expect(heads()).toBe('name group stock');
    open('Schraube');
    expect(said()).toEqual(['EinheitStk', 'Verkauft1']);
    expect(document.querySelector('.data-table-detail')?.firstElementChild?.className).toBe('data-table-rest');
    expect(document.querySelector('.data-table-detail')?.textContent).toContain('Mehr zu Schraube M4');
    to(1000);
    expect(heads()).toBe(ALL);
    expect(said()).toEqual([]);
  });

  it('a blank one is not named, and one the person took off neither', () => {
    room = 300;
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'unit' ? { ...c, render: () => null } : c)) }));
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-column="group"]') as HTMLElement).getByRole('checkbox'));
    open('Schraube');
    expect(said()).not.toContain('EinheitStk');
    expect(said()).toEqual(['Verkauft1']);
  });

  it('one row that does not open, one that leads to a page, or a list without an opened part: every column stays', () => {
    room = 440;
    mount(card({ expand: { ...expand, canExpand: (r) => r.id !== 'i2' } }));
    expect(heads()).toBe(ALL);
    cleanup();
    mount(card({ rowHref: (r) => (r.id === 'i1' ? '/x' : undefined) }));
    expect(heads()).toBe(ALL);
    cleanup();
    mount(<Page alone rest="opened" />);
    expect(heads()).toBe(ALL);
  });

  it('a column whose cell is typed in stays while it is, and goes when the field is left', async () => {
    mount(card({ columns: TYPED }));
    act(() => field('sold').focus());
    const typed = field('sold');
    to(460);
    expect(heads()).toBe('name stock sold');
    expect(field('sold')).toBe(typed);
    act(() => typed.blur());
    await soon();
    expect(heads()).toBe('name group stock');
  });

  it('while somebody types in the opened part no column comes back into the row; others may still leave', async () => {
    room = 440;
    mount(card({ columns: TYPED }));
    open('Schraube');
    const typed = field('sold');
    act(() => typed.focus());
    to(1000);
    expect(heads()).toBe('name group stock');
    expect([document.contains(typed), document.activeElement === typed]).toEqual([true, true]);
    to(300);
    expect(heads()).toBe('name stock');
    expect(document.contains(typed)).toBe(true);
    to(1000);
    act(() => typed.blur());
    await soon();
    expect(heads()).toBe(ALL);
  });

  it('when not even the pinned ones fit, the one that may goes below the name, is not dimmed and not said twice', () => {
    room = 300;
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'stock' ? { ...c, under: true } : c)) }));
    expect(heads()).toBe('name stock');
    to(289);
    expect(heads()).toBe('name');
    expect([...document.querySelectorAll('.data-table-below')].map((d) => d.textContent)).toEqual(['Lager 10', 'Lager 11', 'Lager 12']);
    open('Schraube');
    expect(said()).toEqual(['GruppeMetall', 'EinheitStk', 'Verkauft1']);
    expect(document.querySelector('[data-column="stock"]')).not.toHaveAttribute('data-roomless');
    to(309);
    expect(heads()).toBe('name');
    to(310);
    expect(heads()).toBe('name stock');
    expect(document.querySelector('.data-table-below')).toBeNull();
  });

  it('beside one below the name no free column takes its room, and what is typed there stays there', async () => {
    WIDTH.group = 50;
    try {
      room = 289;
      mount(card({ columns: TYPED.map((c) => (c.key === 'stock' ? { ...c, under: true } : c)) }));
      expect(heads()).toBe('name');
      const typed = field('stock');
      expect(typed.closest('.data-table-below')).not.toBeNull();
      act(() => typed.focus());
      to(1000);
      expect([heads(), document.activeElement === typed]).toEqual(['name', true]);
      act(() => typed.blur());
      await soon();
      expect(heads()).toBe(ALL);
    } finally {
      WIDTH.group = 150;
    }
  });

  it('rows read anew while somebody types below the name leave the field, its text and the focus', () => {
    room = 280;
    const columns = TYPED.map((c) => (c.key === 'stock' ? { ...c, under: true } : c));
    const { again } = mount(card({ columns }));
    const typed = field('stock');
    act(() => typed.focus());
    fireEvent.change(typed, { target: { value: '77' } });
    again(card({ columns, rows: ROWS.map((r) => ({ ...r })) }));
    expect([document.contains(typed), document.activeElement === typed, field('stock').value]).toEqual([true, true, '77']);
  });

  it('an open picker whose list has the focus elsewhere keeps its column, and a refused text too', async () => {
    // LOADING-PROOF-EXEMPT: no loading state is asserted: the words are of a cell with a picker and a field, and nothing is read.
    const Cell = ({ id }: { id: string }) => {
      const [open, setOpen] = useState(false);
      const [wrong, setWrong] = useState(false);
      return id !== 'i0' ? null : <><button type="button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>Wählen</button><input aria-label="frei" aria-invalid={wrong || undefined} onChange={(e) => setWrong(e.target.value === 'nein')} /></>;
    };
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'sold' ? { ...c, render: (r: Row) => <Cell id={r.id} /> } : c)) }));
    const picker = screen.getByRole('button', { name: 'Wählen' });
    fireEvent.click(picker);
    to(460);
    expect([heads(), document.contains(picker)]).toEqual(['name stock sold', true]);
    // Closed by keyboard, its button has the focus back.
    act(() => picker.focus());
    fireEvent.click(picker);
    await soon();
    expect([heads(), document.activeElement === picker]).toEqual(['name stock sold', true]);
    fireEvent.change(field('frei'), { target: { value: 'nein' } });
    act(() => picker.blur());
    await soon();
    expect(heads()).toBe('name stock sold');
    fireEvent.change(field('frei'), { target: { value: 'ja' } });
    await soon();
    expect(heads()).toBe('name group stock');
  });

  it('whatever a cell opened elsewhere on the page and has the focus counts as that cell, in the row and in the opened part', async () => {
    // As the Studio's calendar: no `aria-expanded`, only the focus says that it is open.
    const Day = () => {
      const [open, setOpen] = useState(false);
      return <><button type="button" onClick={() => setOpen(true)}>Kalender</button>{open && createPortal(<div role="dialog"><button type="button" autoFocus onClick={() => setOpen(false)}>12. Mai</button></div>, document.body)}</>;
    };
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'sold' ? { ...c, render: (r: Row) => (r.id === 'i0' ? <Day /> : null) } : c)) }));
    open('Schraube');
    const day = () => screen.queryByRole('button', { name: '12. Mai' });
    const press = async (name: string) => {
      act(() => screen.getByRole('button', { name }).focus());
      fireEvent.click(screen.getByRole('button', { name }));
      await soon();
    };
    await press('Kalender');
    to(460);
    await soon();
    expect([heads(), document.activeElement === day()]).toEqual(['name stock sold', true]);
    await press('12. Mai');
    expect(heads()).toBe('name group stock');
    await press('Kalender');
    to(1000);
    await soon();
    expect([heads(), document.activeElement === day()]).toEqual(['name group stock', true]);
    await press('12. Mai');
    expect(heads()).toBe(ALL);
  });

  it('a field that waits for its answer keeps its place until it has it', async () => {
    // LOADING-PROOF-EXEMPT: `aria-busy` is the typed cell's own, set by the test; nothing is read.
    let answer: () => void = () => undefined;
    const Cell = () => {
      const [waits, setWaits] = useState(false);
      answer = () => setWaits(false);
      return <input aria-label="sold" aria-busy={waits || undefined} onBlur={() => setWaits(true)} />;
    };
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'sold' ? { ...c, render: (r: Row) => (r.id === 'i0' ? <Cell /> : null) } : c)) }));
    act(() => field('sold').focus());
    to(460);
    act(() => field('sold').blur());
    await soon();
    expect(heads()).toBe('name stock sold');
    act(() => answer());
    await soon();
    expect(heads()).toBe('name group stock');
  });

  it('what is typed in the opened part stays there when the row goes on two lines, and when another row stops opening', async () => {
    room = 460;
    mount(<Page rest="opened" expand={expand} columns={TYPED} />);
    open('Schraube');
    const typed = field('sold');
    const stays = () => [document.contains(typed), document.activeElement === typed, typed.value];
    act(() => typed.focus());
    fireEvent.change(typed, { target: { value: '77' } });
    to(280);
    expect([twoLines(), ...stays()]).toEqual([true, true, true, '77']);
    act(() => typed.blur());
    await soon();
    expect(heads()).toBe(ALL);
    cleanup();
    room = 460;
    const one = mount(card({ columns: TYPED }));
    open('Schraube');
    const next = field('sold');
    act(() => next.focus());
    one.again(card({ columns: TYPED, expand: { ...expand, canExpand: (r) => r.id !== 'i2' } }));
    expect([document.contains(next), document.activeElement === next]).toEqual([true, true]);
    act(() => next.blur());
    await soon();
    expect(heads()).toBe(ALL);
  });

  it('the only list of the page, whose row stops opening and opens again, still knows where somebody types', async () => {
    const one = mount(card({ columns: TYPED }));
    const typed = field('sold');
    act(() => typed.focus());
    one.again(card({ columns: TYPED, expand: { ...expand, canExpand: (r) => r.id !== 'i2' } }));
    to(460);
    one.again(card({ columns: TYPED }));
    await soon();
    expect([heads(), document.activeElement === typed]).toEqual(['name stock sold', true]);
  });

  it('what had the focus and is taken away by a key does not keep its column', async () => {
    const Cell = () => {
      const [open, setOpen] = useState(true);
      return open ? <input aria-label="sold" onKeyDown={() => setOpen(false)} /> : null;
    };
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'sold' ? { ...c, render: (r: Row) => (r.id === 'i0' ? <Cell /> : 'x') } : c)) }));
    act(() => field('sold').focus());
    to(460);
    await soon();
    expect(heads()).toBe('name stock sold');
    fireEvent.keyDown(field('sold'), { key: 'Escape' });
    fireEvent.keyUp(document.body, { key: 'Escape' });
    await soon();
    expect(heads()).toBe('name group stock');
  });

  it('from one cell to what it opened: asked only when the cell has heard of it', () => {
    const Cell = () => {
      const [open, setOpen] = useState(false);
      return <><input aria-label="sold" onKeyDown={() => setOpen(true)} />{open && createPortal(<input aria-label="dort" />, document.body)}</>;
    };
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'sold' ? { ...c, render: (r: Row) => (r.id === 'i0' ? <Cell /> : 'x') } : c)) }));
    act(() => field('sold').focus());
    to(460);
    fireEvent.keyDown(field('sold'), { key: 'ArrowDown' });
    act(() => field('dort').focus());
    expect([heads(), document.activeElement === field('dort')]).toEqual(['name stock sold', true]);
  });

  it('a pinned one that may go below the name stays in the row while it is typed in there', async () => {
    mount(card({ columns: TYPED.map((c) => (c.key === 'stock' ? { ...c, under: true } : c)) }));
    const typed = field('stock');
    act(() => typed.focus());
    to(200);
    expect([heads(), document.activeElement === typed]).toEqual(['name stock', true]);
    act(() => typed.blur());
    await soon();
    expect(heads()).toBe('name');
  });

  it('the field left by a press keeps its column until the click has come, in the row and in the opened part', async () => {
    mount(card({ columns: TYPED, expand: { ...expand, render: () => <button type="button">Tun</button> } }));
    open('Schraube');
    const leave = async (typed: HTMLElement, stands: string, after: string) => {
      const act_ = screen.getByRole('button', { name: 'Tun' });
      fireEvent.pointerDown(act_, { button: 0, pointerType: 'mouse' });
      act(() => typed.blur());
      await soon();
      expect(heads()).toBe(stands);
      fireEvent.pointerUp(act_, { button: 0, pointerType: 'mouse' });
      fireEvent.click(act_);
      await soon();
      expect(heads()).toBe(after);
    };
    act(() => field('sold').focus());
    to(460);
    await leave(field('sold'), 'name stock sold', 'name group stock');
    act(() => field('sold').focus());
    to(1000);
    await leave(field('sold'), 'name group stock', ALL);
  });

  it('a field in a table of the opened part is that table’s, not a column of this one', () => {
    const inner = { ...expand, render: () => <table><tbody><tr><td data-col="sold"><input aria-label="innen" /></td></tr></tbody></table> };
    mount(card({ expand: inner }));
    open('Schraube');
    act(() => field('innen').focus());
    field('innen').setAttribute('aria-invalid', 'true');
    to(460);
    expect(heads()).toBe('name group stock');
  });

  it('«Immer alle» keeps the row whole, however narrow', () => {
    room = 200;
    mount(card({ columns: COLUMNS.map((c) => (c.key === 'stock' ? { ...c, under: true } : c)) }), { 'tables.column_room': 'all' });
    expect(heads()).toBe(ALL);
  });
});
