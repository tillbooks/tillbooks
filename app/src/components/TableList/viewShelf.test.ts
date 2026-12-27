/**
 * The views of a table in two windows of one person (`viewShelf.ts`): both read and write the same entry of the browser, each
 * sends its own changes. And a browser that keeps nothing. SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TillClient } from '../../lib/client';
import { engine, holdNext, saves, view, waiting, type Engine } from './tableViews.fixture';
import { clashes, filterPart, shown } from './viewModel';
import { shelfOf, type ViewShelf } from './viewShelf';

const all = () => true;
const amount = filterPart('amount');
const closed: (() => void)[] = [];
afterEach(() => closed.splice(0).forEach((close) => close()));
/** One window: a client of its own on the same engine. */
const open = async (on: Engine): Promise<ViewShelf> => {
  const client = new TillClient((name, input) => on.client.call(name, input as Record<string, unknown>) as never);
  const shelf = shelfOf(client, { workspaceId: 'ws_test', entityKind: 'vendor_bill', tableId: 'receipts' }, 'user:test');
  closed.push(shelf.subscribe(() => undefined));
  await shelf.read();
  return shelf;
};
const at = (shelf: ViewShelf) => shown(shelf.state(shelf.views![0]!));
/** What the browser tells the other windows after a write. */
const heard = () => window.dispatchEvent(new StorageEvent('storage', { key: 'till.views.ws_test/receipts/user:test' }));
const settle = () => new Promise((r) => setTimeout(r, 10));

describe('two windows of one person', () => {
  let on: Engine;
  let first: ViewShelf;
  let second: ViewShelf;
  beforeEach(async () => {
    on = engine([view({})]);
    first = await open(on);
    second = await open(on);
  });

  it('each keeps the other’s change and shows it, and a save takes both along', async () => {
    first.put('v1', [['columns', ['name', 'place']]]);
    second.put('v1', [['sort', [{ key: 'name', dir: 'asc' }]]]);
    heard();
    for (const window of [first, second]) expect(at(window)).toMatchObject({ columns: ['name', 'place'], sort: [{ key: 'name', dir: 'asc' }] });
    await first.save('v1', all);
    heard();
    await settle();
    expect(on.rows[0]).toMatchObject({ columns: ['name', 'place'], sort: [{ key: 'name', dir: 'asc' }] });
    for (const window of [first, second]) expect([window.state(window.views![0]!).changes, at(window)]).toEqual([{}, expect.objectContaining({ columns: ['name', 'place'] })]);
    expect(waiting()).toBeNull();
  });

  it('the other window reads the list while my save is on its way: what I put back meanwhile still goes in', async () => {
    const go = holdNext(on);
    // The engine has not stored it when the other window reads.
    const row = { ...on.rows[0]! };
    first.put('v1', [[amount, '<500']]);
    const saving = first.save('v1', all);
    await settle();
    const after = { ...on.rows[0]! };
    Object.assign(on.rows[0]!, row);
    heard();
    await second.read();
    Object.assign(on.rows[0]!, after);
    first.put('v1', [[amount, '<50']]);
    go();
    await saving;
    await first.save('v1', all);
    expect([on.rows[0]!.filters, at(first).filters, waiting()]).toEqual([{ amount: '<50' }, { amount: '<50' }, null]);
  });

  it('undo starts from what I saved, not from what the view became since', async () => {
    first.put('v1', [[amount, '<500']]);
    await first.save('v1', all);
    await second.read();
    second.put('v1', [[amount, '>1']]);
    await second.save('v1', all);
    expect(on.rows[0]!.filters).toEqual({ amount: '>1' });
    // This window knows by now what the other one made of it: that is no leave to write over it.
    await first.read();
    await first.undo('v1', all);
    expect([on.rows[0]!.filters, at(first).filters]).toEqual([{ amount: '>1' }, { amount: '<50' }]);
  });

  it('both change the same part: the later one is asked, and neither is written over', async () => {
    first.put('v1', [['columns', ['name']]]);
    await first.save('v1', all);
    second.put('v1', [['columns', ['place']]]);
    expect(await second.save('v1', all)).toBe(false);
    expect([on.rows[0]!.columns, at(second).columns]).toEqual([['name'], ['place']]);
  });
});

describe('T1 two windows, a save of each on its way', () => {
  const SORT = [{ key: 'name', dir: 'asc' }];
  const sort = (shelf: ViewShelf) => [on.rows[0]!.sort, at(shelf).sort, waiting()];
  let on: Engine;
  let first: ViewShelf;
  let second: ViewShelf;
  /** The first one's save of the columns and the second one's of the sort are with the engine, and neither is answered. */
  let answerFirst: () => void;
  let answerSecond: () => void;
  let firstSaves: Promise<boolean>;
  let secondSaves: Promise<boolean>;
  beforeEach(async () => {
    on = engine([view({})]);
    first = await open(on);
    second = await open(on);
    answerFirst = holdNext(on);
    first.put('v1', [['columns', ['name']]]);
    heard();
    firstSaves = first.save('v1', all);
    await settle();
    answerSecond = holdNext(on);
    second.put('v1', [['sort', SORT]]);
    heard();
    secondSaves = second.save('v1', all);
    await settle();
  });

  it('the answer to one says nothing of the other’s: what I put back meanwhile still goes in', async () => {
    answerFirst();
    await firstSaves;
    heard();
    second.put('v1', [['sort', []]]);
    heard();
    answerSecond();
    await secondSaves;
    expect(at(second).sort).toEqual([]);
    await second.save('v1', all);
    heard();
    await settle();
    expect(sort(second)).toEqual([[], [], null]);
  });

  it('nor does the list one of them reads', async () => {
    answerFirst();
    await firstSaves;
    second.put('v1', [['sort', []]]);
    heard();
    // As the engine answers a list it was asked for before the other one's save came in.
    const row = on.rows[0]!;
    row.sort = [];
    await first.read();
    row.sort = SORT;
    answerSecond();
    await secondSaves;
    await second.save('v1', all);
    expect(sort(second)).toEqual([[], [], null]);
  });

  it('an answer older than what the other window knows takes nothing of it', async () => {
    answerSecond();
    await secondSaves;
    // The answer to the first one still holds the sort of before.
    second.put('v1', [['sort', []]]);
    heard();
    answerFirst();
    await firstSaves;
    heard();
    await settle();
    expect([at(second).sort, second.state(second.views![0]!).changes.sort]).toEqual([[], { is: [], was: SORT }]);
    await second.save('v1', all);
    expect(sort(second)).toEqual([[], [], null]);
  });

  it('a third window opens meanwhile: it does not end the saves of the others, and nobody is asked', async () => {
    const third = await open(on);
    const its = third.state(third.views![0]!);
    expect([Object.keys(its.changes), clashes(its, all), at(third)]).toEqual([['columns', 'sort'], [], expect.objectContaining({ columns: ['name'], sort: SORT })]);
    answerFirst();
    answerSecond();
    await Promise.all([firstSaves, secondSaves]);
    heard();
    await settle();
    expect([sort(third), third.state(third.views![0]!).changes, on.rows[0]!.columns]).toEqual([[SORT, SORT, null], {}, ['name']]);
  });
});

it('a list asked for before another window of mine wrote is asked for again', async () => {
  const on = engine([view({})]);
  const [first, second] = [await open(on), await open(on)];
  // The first window knows the sort of an agent and puts it back to what it was; the second one's list is older than both.
  let go: () => void = () => undefined;
  on.state.hold = new Promise((r) => (go = r));
  const reading = second.read();
  await settle();
  on.state.hold = null;
  on.rows[0]!.sort = [{ key: 'name', dir: 'asc' }];
  await first.read();
  first.put('v1', [['sort', []]]);
  heard();
  go();
  await reading;
  heard();
  await settle();
  expect([at(first).sort, at(second).sort, first.state(first.views![0]!).changes.sort?.is]).toEqual([[], [], []]);
});

it('had back after a save whose end nobody knows: that save is over with the view it was sent to', async () => {
  const on = engine([view({ shared: true })]);
  const shelf = await open(on);
  shelf.put('v1', [['columns', ['place']]]);
  Object.assign(on.state, { lose: true, refuse: 'list_saved_views' });
  await shelf.save('v1', all);
  await settle();
  Object.assign(on.state, { lose: false, refuse: '' });
  on.rows.length = 0;
  await shelf.read();
  await shelf.restore(true);
  expect(at(shelf).columns).toEqual(['place']);
  const back = shelf.views![0]!.id;
  shelf.put(back, [['columns', ['name', 'amount']]]);
  expect([shelf.state(shelf.views![0]!).changes, waiting()]).toEqual([{}, null]);
});

describe('a browser that refuses to keep', () => {
  const refuse = (times?: number) => {
    const full = () => {
      throw new Error('full');
    };
    const spy = vi.spyOn(window.localStorage, 'setItem');
    return times === undefined ? spy.mockImplementation(full) : spy.mockImplementationOnce(full);
  };

  it('S1 another window of mine writes: my change stays here, beside the other one’s', async () => {
    const on = engine([view({ shared: true })]);
    const [first, second] = [await open(on), await open(on)];
    const spy = refuse();
    first.put('v1', [['columns', ['name', 'place']]]);
    heard();
    await settle();
    expect(at(first).columns).toEqual(['name', 'place']);
    spy.mockRestore();
    second.put('v1', [[amount, '<500']]);
    heard();
    expect(at(first)).toMatchObject({ columns: ['name', 'place'], filters: { amount: '<500' } });
  });

  it('refused once and taken the next time: from then on both windows have one entry again', async () => {
    const on = engine([view({ shared: true })]);
    const [first, second] = [await open(on), await open(on)];
    refuse(1);
    first.put('v1', [['columns', ['name', 'place']]]);
    first.put('v1', [[amount, '<500']]);
    heard();
    expect(at(second)).toMatchObject({ columns: ['name', 'place'], filters: { amount: '<500' } });
    // What the other window takes back is taken back here too.
    second.drop('v1', all);
    heard();
    expect(at(first)).toMatchObject({ columns: ['name', 'amount'], filters: { amount: '<50' } });
  });
});

it('a view that waits is offered only once the list says that it is gone', async () => {
  const on = engine([view({ shared: true })]);
  (await open(on)).put('v1', [['columns', ['place']]]);
  on.state.refuse = 'list_saved_views';
  const shelf = await open(on);
  expect([shelf.views, shelf.removed]).toEqual([[], null]);
  on.state.refuse = '';
  on.rows.length = 0;
  await shelf.read();
  expect(shelf.removed).toMatchObject({ view: { id: 'v1' }, waits: true });
});

it('a browser that keeps nothing: the change lives in this window and goes in', async () => {
  const on = engine([view({})]);
  const shelf = await open(on);
  vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  shelf.put('v1', [['columns', ['name', 'place']]]);
  shelf.put('v1', [[amount, '<500']]);
  expect(at(shelf)).toMatchObject({ columns: ['name', 'place'], filters: { amount: '<500' } });
  expect(await shelf.save('v1', all)).toBe(true);
  expect(saves(on)).toHaveLength(1);
  expect(on.rows[0]).toMatchObject({ columns: ['name', 'place'], filters: { amount: '<500' } });
});

it('«Bis zum Schliessen»: filters and the sort wait in this window, columns in the browser, and both come back together', async () => {
  const on = engine([view({ shared: true })]);
  const shelf = await open(on);
  shelf.headsIn = 'session';
  shelf.put('v1', [['columns', ['place']], [amount, '<500']]);
  const parts = (store: Storage) => Object.keys(JSON.parse(store.getItem('till.views.ws_test/receipts/user:test') ?? '{}').v1?.changes ?? {});
  expect([parts(window.localStorage), parts(window.sessionStorage)]).toEqual([['columns'], [amount]]);
  expect(at(await open(on))).toMatchObject({ columns: ['place'], filters: { amount: '<500' } });
});

it('what waits is one person’s: another one at the same browser starts from the view', async () => {
  const on = engine([view({ shared: true })]);
  (await open(on)).put('v1', [['columns', ['place']]]);
  const other = shelfOf(on.client, { workspaceId: 'ws_test', entityKind: 'vendor_bill', tableId: 'receipts' }, 'user:other');
  await other.read();
  expect(at(other).columns).toEqual(['name', 'amount']);
});

describe('a window opens, or closes, while a save is on its way', () => {
  /** A save of this window that has not reached the engine: the row is as before until `arrive`. */
  const unarrived = async (on: Engine, shelf: ViewShelf, columns: string[]) => {
    const answer = holdNext(on);
    const before = { ...on.rows[0]! };
    shelf.put('v1', [['columns', columns]]);
    const saving = shelf.save('v1', all);
    await settle();
    const after = { ...on.rows[0]! };
    Object.assign(on.rows[0]!, before);
    return { saving, arrive: () => (Object.assign(on.rows[0]!, after), answer()) };
  };

  it('X5 the window opened meanwhile leaves the save alone: what I put back still goes in', async () => {
    const on = engine([view({})]);
    const first = await open(on);
    const { saving, arrive } = await unarrived(on, first, ['name']);
    first.put('v1', [['columns', ['name', 'amount']]]);
    await open(on);
    heard();
    await settle();
    arrive();
    await saving;
    await first.save('v1', all);
    heard();
    await settle();
    expect([on.rows[0]!.columns, at(first).columns, waiting()]).toEqual([['name', 'amount'], ['name', 'amount'], null]);
  });

  it.each([false, true])('X11 the saving window is closed: the other one ends its save once its time is over (opened before: %s)', async (before) => {
    vi.useFakeTimers();
    try {
      const on = engine([view({})]);
      const first = await open(on);
      const second = before ? await open(on) : null;
      holdNext(on);
      first.put('v1', [['columns', ['name']]]);
      void first.save('v1', all);
      await vi.advanceTimersByTimeAsync(20);
      closed.shift()!();
      const other = second ?? (await open(on));
      if (before) heard();
      await vi.advanceTimersByTimeAsync(20);
      expect([at(other).columns, waiting()]).toEqual([['name'], expect.any(String)]);
      await vi.advanceTimersByTimeAsync(12_000);
      expect([other.state(other.views![0]!).changes, waiting()]).toEqual([{}, null]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('a view that got no answer is not found in one of the same name that was there before', async () => {
  const on = engine([view({ name: 'Neu' })]);
  const shelf = await open(on);
  on.state.never = true;
  const { kept } = shelf.views![0]!;
  expect(await shelf.create({ name: 'Neu', shared: false, first: false, kept })).toMatchObject({ error: 'transport_error' });
});

describe('the way back, and what is left over, after answers that did not come', () => {
  const SORT = [{ key: 'name', dir: 'asc' }];
  const over = (shelf: ViewShelf) => shelf.take('v1', shelf.views![0]!.kept, all);

  it('N8 a save that never arrived and is sent again is one step back', async () => {
    const on = engine([view({})]);
    const shelf = await open(on);
    on.state.off = ['update_saved_view', 'list_saved_views'];
    shelf.put('v1', [['columns', ['name']]]);
    await shelf.save('v1', all);
    on.state.off = [];
    await over(shelf);
    await settle();
    expect(shelf.steps).toHaveLength(1);
    await shelf.undo('v1', all);
    expect([on.rows[0]!.columns, shelf.steps]).toEqual([['name', 'amount'], []]);
  });

  it('N9 a save that arrived without an answer, then another change: undo starts with the last', async () => {
    const on = engine([view({})]);
    const shelf = await open(on);
    [on.state.lose, on.state.off] = [true, ['list_saved_views']];
    shelf.put('v1', [['sort', SORT]]);
    await shelf.save('v1', all);
    [on.state.lose, on.state.off] = [false, []];
    shelf.put('v1', [['columns', ['name']]]);
    await over(shelf);
    await settle();
    await shelf.undo('v1', all);
    expect(on.rows[0]!.columns).toEqual(['name', 'amount']);
  });

  it('N4 a part sent once more as it was, after a reload while its save was on its way, is no step back', async () => {
    const on = engine([view({})]);
    const first = await open(on);
    holdNext(on);
    first.put('v1', [['sort', SORT]]);
    void first.save('v1', all);
    await settle();
    closed.shift()!();
    const again = await open(on);
    await again.save('v1', all);
    expect([on.rows[0]!.sort, again.steps]).toEqual([SORT, []]);
  });

  it.each([
    ['N1 the list gives no answer after the ten seconds: it is asked for again', 0, true],
    ['the clock was a month ahead when the save left: it ends, and the list is not asked for without a pause', 30 * 86_400_000, false],
  ])('%s', async (_, ahead, silent) => {
    vi.useFakeTimers();
    try {
      const on = engine([view({ columns: ['name'] })]);
      const save = `${Date.now() + ahead}.s`;
      const kept = { columns: ['name', 'amount'], widths: {}, sort: [], filters: { amount: '<50' } };
      window.localStorage.setItem('till.views.ws_test/receipts/user:test', JSON.stringify({ v1: { view: { id: 'v1', name: 'Kleine', kept }, changes: { columns: { is: ['name'], was: ['name', 'amount'], sent: { [save]: ['name'] } } } } }));
      await open(on);
      if (silent) on.state.off = ['list_saved_views'];
      await vi.advanceTimersByTimeAsync(11_000);
      on.state.off = [];
      await vi.advanceTimersByTimeAsync(20_000);
      expect(waiting()).toBeNull();
      expect(on.of('list_saved_views').length).toBeLessThan(6);
    } finally {
      vi.useRealTimers();
    }
  });
});
