/**
 * US-G00.17, what an answer finds on the page: something half drawn, a filter just cleared, a change that waits, the focus on a
 * button that goes. The slips the third critic found on f423d366f stand here one by one. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { TillClient } from '../../lib/client';
import { alerts, choose, engine, gear, holdNext, keys, latest, line, mount, saves, view, wait, type Engine, type Row } from './tableViews.fixture';
import { shown } from './viewModel';
import { shelfOf } from './viewShelf';

const CHANGED = 'Diese Ansicht wurde inzwischen geändert.';
const KEY = 'till.views.ws_test/receipts/user:test';
const mine = { 'tables.open_view': { 'ws_test/receipts': 'v1' } };
const company = (over: Partial<Row> = {}) => view({ viewId: 'v2', name: 'Firma', shared: true, isDefault: true, ...over });
const button = (name: string) => screen.getByRole('button', { name });
const dotted = (name: string) => screen.queryByRole('button', { name: `Ansicht: ${name}, geändert` }) !== null;
const three = { columns: ['name', 'place', 'amount'], widths: { place: 100, amount: 160 } };
const edge = () => screen.getByRole('separator', { name: 'Spaltenbreite: Betrag' });
/** A window of the same person without a page. */
const second = async (on: Engine) => {
  const client = new TillClient((name, input) => on.client.call(name, input as Record<string, unknown>) as never);
  const shelf = shelfOf(client, { workspaceId: 'ws_test', entityKind: 'vendor_bill', tableId: 'receipts' }, 'user:test');
  await shelf.read();
  return shelf;
};
const heard = () => act(() => void window.dispatchEvent(new StorageEvent('storage', { key: KEY })));

describe('something is half drawn when an answer brings a colleague’s', () => {
  const dragged = async (by: () => Promise<void>) => {
    fireEvent.pointerDown(edge(), { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(edge(), { clientX: 130, pointerId: 1 });
    await by();
    fireEvent.pointerMove(edge(), { clientX: 160, pointerId: 1 });
    fireEvent.pointerUp(edge(), { clientX: 160, pointerId: 1 });
  };
  const keyed = async (by: () => Promise<void>) => {
    fireEvent.keyDown(edge(), { key: 'ArrowRight' });
    await by();
    fireEvent.keyDown(edge(), { key: 'ArrowRight' });
  };

  it.each([['the pointer', dragged], ['the arrow keys', keyed]] as const)('W1 my own view, a width by %s: theirs stay in the view until I say so', async (_, draw) => {
    const on = engine([view(three)], mine);
    await mount(on);
    on.rows[0]!.widths = { place: 300, amount: 160 };
    const go = holdNext(on);
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    await draw(async () => {
      go();
      await wait(20);
    });
    await wait(1500);
    expect(on.rows[0]).toMatchObject({ sort: [{ key: 'name', dir: 'asc' }], widths: { place: 300, amount: 160 } });
    expect(dotted('Kleine')).toBe(true);
    await gear();
    expect(alerts()).toEqual([expect.stringContaining(CHANGED)]);
  });

  it('W2 a shared view: said before I take mine over', async () => {
    const on = engine([company(three)]);
    await mount(on);
    const { user } = await gear();
    act(() => latest.view.setSort('name', 'asc'));
    on.rows[0]!.widths = { place: 300, amount: 160 };
    const go = holdNext(on);
    await user.click(button('Für alle übernehmen'));
    fireEvent.keyDown(edge(), { key: 'ArrowRight' });
    go();
    await wait(700);
    expect([alerts(), on.rows[0]!.widths]).toEqual([[expect.stringContaining(CHANGED)], { place: 300, amount: 160 }]);
    await user.click(button('Für alle übernehmen'));
    await waitFor(() => expect(on.rows[0]!.widths).toMatchObject({ place: 100 }));
  });

  it('a width drawn and put back is no change, whatever came meanwhile', async () => {
    const on = engine([view(three)], mine);
    await mount(on);
    on.rows[0]!.widths = { place: 300, amount: 160 };
    const go = holdNext(on);
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    fireEvent.keyDown(edge(), { key: 'ArrowRight' });
    go();
    await wait(20);
    fireEvent.keyDown(edge(), { key: 'ArrowLeft' });
    await wait(1500);
    expect([latest.widths?.widths, saves(on).length, dotted('Kleine')]).toEqual([{ place: 300, amount: 160 }, 1, false]);
  });

  it('a column moved after theirs came is moved in theirs', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    on.rows[0]!.columns = ['name', 'place', 'amount'];
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(keys()).toBe('name place amount'), { timeout: 3000 });
    act(() => latest.layout.move('amount', 'place'));
    await waitFor(() => expect(on.rows[0]!.columns).toEqual(['name', 'amount', 'place']), { timeout: 3000 });
  });

  it('a width taken back with Escape after theirs came is no change, and theirs show', async () => {
    const on = engine([view(three)], mine);
    await mount(on);
    on.rows[0]!.widths = { place: 300, amount: 200 };
    const go = holdNext(on);
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    fireEvent.pointerDown(edge(), { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(edge(), { clientX: 130, pointerId: 1 });
    go();
    await wait(20);
    fireEvent.keyDown(edge(), { key: 'Escape' });
    expect(edge()).toHaveAttribute('aria-valuenow', '200');
    await wait(900);
    expect([on.rows[0]!.widths, saves(on).length]).toEqual([{ place: 300, amount: 200 }, 1]);
  });
});

describe('«Rückgängig» after clearing the filters', () => {
  it('U2 brings the filters back, and leaves the sort and the filter somebody else set since', async () => {
    const on = engine([view({ columns: ['name', 'place', 'amount'] })], mine);
    await mount(on);
    on.rows[0]!.sort = [{ key: 'place', dir: 'desc' }];
    act(() => latest.view.clearAll());
    await waitFor(() => expect(latest.view.state.sort).toEqual({ key: 'place', dir: 'desc' }), { timeout: 3000 });
    act(() => latest.view.setFilter('place', 'Chur'));
    act(() => latest.view.undoClear?.());
    expect(latest.view.state).toEqual({ filters: { amount: '<50', place: 'Chur' }, sort: { key: 'place', dir: 'desc' } });
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<50', place: 'Chur' }), { timeout: 3000 });
    expect(on.rows[0]!.sort).toEqual([{ key: 'place', dir: 'desc' }]);
  });
});

describe('an act that did not go', () => {
  it('C1 the answer to «Merken» is lost though the engine took it: the view is there, and open', async () => {
    const on = engine([]);
    on.state.loseCreate = true;
    await mount(on);
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Neu{Enter}');
    await waitFor(() => expect(latest.views?.open?.name).toBe('Neu'));
    expect([on.rows.length, alerts(), line('Neu').getAttribute('aria-checked')]).toEqual([1, [], 'true']);
  });

  it('C1 it did not arrive: said, and the name is free for the next try', async () => {
    const on = engine([]);
    on.state.never = true;
    await mount(on);
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Neu{Enter}');
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('Es wurde nichts geändert')]));
    on.state.never = false;
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), '{Enter}');
    await waitFor(() => expect(latest.views?.open?.name).toBe('Neu'));
  });

  it('C1 nor can the list be read: it does not say that nothing changed', async () => {
    const on = engine([]);
    await mount(on);
    on.state.loseCreate = true;
    on.state.refuse = 'list_saved_views';
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Neu{Enter}');
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('keine Antwort')]));
    expect(alerts()[0]).not.toContain('nichts geändert');
  });

  it('N1 the name is taken by now: the words say what to do, when I share and when I have a view back', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    on.state.taken = true;
    const { user } = await gear();
    await choose(user, 'Kleine', 'Mit allen teilen');
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('Gib einer der beiden einen anderen Namen')]));
    await choose(user, 'Kleine', 'Löschen');
    await user.click(await screen.findByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining('Gib einer der beiden einen anderen Namen')]));
    expect(button('Zurückholen')).toBeInTheDocument();
  });

  it.each([
    ['view_too_large', 'zu gross'],
    ['not_owner', 'gehört jemand anderem'],
  ])('N1 %s has words of its own', async (code, words) => {
    const on = engine([company()]);
    await mount(on);
    on.state.wrong = code;
    const { user } = await gear();
    await choose(user, 'Firma', 'Nur für mich');
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining(words)]));
    expect(alerts()[0]).not.toContain('Melde');
  });
});

describe('where a change waits', () => {
  it('«Bis zum Schliessen», and the preferences answer late: nothing moves into the browser that stays', async () => {
    const on = engine([company()], { 'tables.filter_memory': 'session' });
    const out = await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await wait(20);
    const where = () => [window.localStorage, window.sessionStorage].map((store) => store.getItem(KEY) !== null);
    expect(where()).toEqual([false, true]);
    out.unmount();
    const put: string[] = [];
    const { setItem } = window.localStorage;
    window.localStorage.setItem = function set(key: string, value: string) {
      put.push(key);
      setItem.call(this, key, value);
    };
    try {
      const late = new TillClient(async (name, input) => {
        if (name === 'prefs_list') await new Promise((r) => setTimeout(r, 80));
        return on.client.call(name, input as Record<string, unknown>) as never;
      });
      await mount({ ...on, client: late });
      await wait(200);
    } finally {
      window.localStorage.setItem = setItem;
    }
    expect([where(), put.includes(KEY), latest.view.state.filters]).toEqual([[false, true], false, { amount: '<500' }]);
  });

  const KEPT = { columns: ['name'], widths: {}, sort: [], filters: {} };
  const entry = (changes: unknown, of: unknown = { id: 'v1', name: 'Kleine', shared: false, first: false, kept: KEPT }) => ({ v1: { view: of, changes } });
  it.each([
    ['no text', '{'],
    ['null', 'null'],
    ['a list', '[]'],
    ['no view', { v1: { changes: {} } }],
    ['a view that is gone, without its look', { v9: { view: { id: 'v9', name: 'Weg' }, changes: { sort: { is: [], was: ['x'] } } } }],
    ['an entry that is null', { v1: null }],
    ['changes that are null', entry(null)],
    ['a change that is null', entry({ columns: null })],
    ['a change without what it was', entry({ columns: { is: ['name'] } })],
    ['a change to nothing', entry({ columns: { is: null, was: ['name', 'amount'] } })],
    ['widths that are a list', entry({ widths: { is: [], was: {} } })],
    ['a filter that is no text', entry({ 'filter:amount': { is: 5, was: '<50' } })],
    ['a part nobody knows', entry({ colour: { is: 'red', was: 'blue' } })],
    ['what was sent has no names', entry({ sort: { is: [], was: [], sent: [[]] } })],
  ])('stored in a shape nobody wrote (%s): dropped, and the page is as the view has it', async (_, stored) => {
    window.localStorage.setItem(KEY, typeof stored === 'string' ? stored : JSON.stringify(stored));
    const on = engine([view({})], mine);
    await mount(on);
    await gear();
    expect([keys(), latest.view.state.filters, alerts(), latest.views?.removed, dotted('Kleine')]).toEqual(['name amount', { amount: '<50' }, [], null, false]);
  });

  it('a whole change beside a broken one stays', async () => {
    window.localStorage.setItem(KEY, JSON.stringify(entry({ columns: null, 'filter:amount': { is: '<500', was: '<50' } })));
    await mount(engine([view({})], mine));
    expect([keys(), latest.view.state.filters]).toEqual(['name amount', { amount: '<500' }]);
  });
});

it('a change of another window of mine shows here, and that window sends it', async () => {
  const on = engine([view({})], mine);
  await mount(on);
  const other = await second(on);
  other.put('v1', [['filter:amount', '<500']]);
  heard();
  await wait(1200);
  expect([latest.view.state.filters, saves(on)]).toEqual([{ amount: '<500' }, []]);
  await other.save('v1', () => true);
  heard();
  await waitFor(() => expect([dotted('Kleine'), latest.view.state.filters]).toEqual([false, { amount: '<500' }]));
  expect(shown(other.state(other.views![0]!)).filters).toEqual({ amount: '<500' });
});

it('K1 the button goes with its act: the focus is on the open view, never on the page', async () => {
  const on = engine([company()]);
  await mount(on);
  const { user } = await gear();
  const press = async (name: string) => {
    act(() => button(name).focus());
    await user.keyboard('{Enter}');
    await wait(80);
  };
  const change = () => act(() => latest.view.setFilter('amount', '<500'));
  const at = (name: string) => expect([document.activeElement?.getAttribute('role'), document.activeElement?.getAttribute('aria-label')]).toEqual(['radio', expect.stringContaining(name)]);
  change();
  await press('Änderung zurücknehmen');
  at('Firma');
  change();
  await press('Für alle übernehmen');
  at('Firma');
  await press('Letzte Änderung zurücknehmen');
  at('Firma');
  await choose(user, 'Firma', 'Löschen');
  await wait(80);
  at('Standard');
  await press('Zurückholen');
  at('Firma');
  // Somebody else removed it while mine waited: the offer is set aside.
  change();
  await wait(20);
  on.rows.length = 0;
  await press('Für alle übernehmen');
  at('Standard');
  await press('Änderung zurücknehmen');
  at('Standard');
  // Who clicks somewhere else is not fetched back.
  await act(async () => (document.activeElement as HTMLElement).blur());
  change();
  await wait(20);
  expect(document.activeElement).toBe(document.body);
});
