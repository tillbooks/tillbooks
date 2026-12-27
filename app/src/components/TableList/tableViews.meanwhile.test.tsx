/**
 * US-G00.17, «Two at once»: a colleague, an agent or my own second window changed the view I am changing. Whatever the order of
 * change, save, answer, failure, reload and rename: nothing of theirs is written over without a word, nothing of mine is lost
 * without a word. The orders the critic of 23.12.2026 found on e958f677e stand here one by one; `viewModel.test.ts` tries
 * thousands. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { alerts, choose, engine, gear, holdNext, keys, latest, line, mount, names, reload, saves, view, wait, type Row } from './tableViews.fixture';

const CHANGED = 'Diese Ansicht wurde inzwischen geändert.';
const mine = { 'tables.open_view': { 'ws_test/receipts': 'v1' } };
const company = (over: Partial<Row> = {}) => view({ viewId: 'v2', name: 'Firma', shared: true, isDefault: true, ...over });
const takeAll = () => screen.getByRole('button', { name: 'Für alle übernehmen' });
const drop = () => screen.getByRole('button', { name: 'Änderung zurücknehmen' });
const dotted = (name: string) => screen.queryByRole('button', { name: `Ansicht: ${name}, geändert` }) !== null;
/** The window is closed with a change that is not in the view: the page never got to send it. */
const closeAndReopen = async (on: ReturnType<typeof engine>, out: { unmount: () => void }, meanwhile: () => void) => {
  const kept = JSON.stringify(on.rows);
  const store = window.localStorage;
  const disk = Array.from({ length: store.length }, (_, i) => store.key(i) ?? '').map((key) => [key, store.getItem(key) ?? ''] as const);
  out.unmount();
  await wait(20);
  on.rows.splice(0, on.rows.length, ...(JSON.parse(kept) as Row[]));
  for (const [key, value] of disk) store.setItem(key, value);
  meanwhile();
  on.calls.length = 0;
  return reload(on, { unmount: () => undefined });
};

describe('my change waits, and the page is opened again', () => {
  it('H1a the same columns changed by a colleague: said before I take mine over, and only the second word writes', async () => {
    const on = engine([company()]);
    const out = await mount(on);
    act(() => latest.layout.toggle('place'));
    await wait(20);
    on.rows[0]!.columns = ['amount', 'name'];
    await reload(on, out);
    const { user } = await gear();
    expect(keys()).toBe('name place amount');
    expect(alerts()).toEqual([expect.stringContaining(CHANGED)]);
    expect(on.rows[0]!.columns).toEqual(['amount', 'name']);
    // Theirs is one click away, and so is mine, now that it was said.
    await user.click(takeAll());
    await waitFor(() => expect(on.rows[0]!.columns).toEqual(['name', 'place', 'amount']));
    expect(saves(on)).toMatchObject([{ expected: { columns: ['amount', 'name'] } }]);
    await waitFor(() => expect(alerts()).toEqual([]));
  });

  it('H1a the other way: theirs', async () => {
    const on = engine([company()]);
    const out = await mount(on);
    act(() => latest.layout.toggle('place'));
    await wait(20);
    on.rows[0]!.columns = ['amount', 'name'];
    await reload(on, out);
    const { user } = await gear();
    await user.click(drop());
    await waitFor(() => expect(keys()).toBe('amount name'));
    expect([alerts(), saves(on)]).toEqual([[], []]);
  });

  it.each([true, false])('H1b I changed the sort, a colleague the filter: theirs is on my screen and stays (may publish: %s)', async (may) => {
    const on = engine([company()]);
    const out = await mount(on, may);
    act(() => latest.view.setSort('name', 'asc'));
    await wait(20);
    on.rows[0]!.filters = { amount: '>50' };
    out.unmount();
    await mount(on, may);
    await waitFor(() => expect(latest.view.state).toEqual({ filters: { amount: '>50' }, sort: { key: 'name', dir: 'asc' } }));
    if (!may) return;
    const { user } = await gear();
    await user.click(takeAll());
    await waitFor(() => expect(on.rows[0]!.sort).toEqual([{ key: 'name', dir: 'asc' }]));
    expect(on.rows[0]!.filters).toEqual({ amount: '>50' });
  });

  it('H1b after a reload too', async () => {
    const on = engine([company()]);
    const out = await mount(on);
    act(() => latest.view.setSort('name', 'asc'));
    await wait(20);
    on.rows[0]!.filters = { amount: '>50' };
    await reload(on, out);
    expect(latest.view.state.filters).toEqual({ amount: '>50' });
    const { user } = await gear();
    await user.click(takeAll());
    await waitFor(() => expect(on.rows[0]).toMatchObject({ sort: [{ key: 'name', dir: 'asc' }], filters: { amount: '>50' } }));
  });

  it('H1b a filter on another column of the same view is another change', async () => {
    const on = engine([company()]);
    const out = await mount(on);
    act(() => latest.view.setFilter('name', 'Berg'));
    await wait(20);
    on.rows[0]!.filters = { amount: '>50' };
    await reload(on, out);
    expect(latest.view.state.filters).toEqual({ amount: '>50', name: 'Berg' });
    // Changed once more since this window read it: the save finds out by itself, and mine still goes in beside theirs.
    on.rows[0]!.filters = { amount: '>70' };
    const { user } = await gear();
    await user.click(takeAll());
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '>70', name: 'Berg' }));
    await waitFor(() => expect(latest.view.state.filters).toEqual({ amount: '>70', name: 'Berg' }));
    expect(alerts()).toEqual([]);
  });

  it('H1b my own view, a save that failed, another window meanwhile: no click, nothing of the other window is lost', async () => {
    const on = engine([view({})], mine);
    const out = await mount(on);
    on.state.refuse = 'update_saved_view';
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(dotted('Kleine')).toBe(true), { timeout: 3000 });
    on.state.refuse = '';
    on.rows[0]!.filters = { amount: '>50' };
    await reload(on, out);
    await waitFor(() => expect(on.rows[0]!.sort).toEqual([{ key: 'name', dir: 'asc' }]), { timeout: 3000 });
    expect(on.rows[0]!.filters).toEqual({ amount: '>50' });
    expect(names()).toBe('ca');
  });

  it('H1b the window closed before the hand rested, the same filter changed in the other one: said, not written', async () => {
    const on = engine([view({})], mine);
    const out = await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await closeAndReopen(on, out, () => (on.rows[0]!.filters = { amount: '>50' }));
    await wait(900);
    expect([on.rows[0]!.filters, saves(on), latest.view.state.filters]).toEqual([{ amount: '>50' }, [], { amount: '<500' }]);
    expect(dotted('Kleine')).toBe(true);
    await gear();
    expect(alerts()).toEqual([expect.stringContaining(CHANGED)]);
  });

  it('H1c a rename does not move what my change was made from', async () => {
    const on = engine([company()]);
    await mount(on);
    act(() => latest.layout.toggle('place'));
    on.rows[0]!.columns = ['amount', 'name'];
    const { user } = await gear();
    await choose(user, 'Firma', 'Umbenennen');
    const field = screen.getByRole('textbox', { name: 'Neuer Name für Firma' });
    await user.clear(field);
    await user.type(field, 'Firma neu{Enter}');
    await waitFor(() => expect(on.rows[0]!.name).toBe('Firma neu'));
    expect(saves(on)[0]?.patch).toEqual({ name: 'Firma neu' });
    await user.click(takeAll());
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining(CHANGED)]));
    expect([on.rows[0]!.columns, keys()]).toEqual([['amount', 'name'], 'name place amount']);
  });

  it('a new name never goes over a new name a colleague gave meanwhile: it is said, and the next try is mine to make', async () => {
    const on = engine([company()]);
    await mount(on);
    const { user } = await gear();
    await choose(user, 'Firma', 'Umbenennen');
    const field = screen.getByRole('textbox', { name: 'Neuer Name für Firma' });
    await user.clear(field);
    await user.type(field, 'Meine');
    on.rows[0]!.name = 'Ihre';
    await user.type(field, '{Enter}');
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining(CHANGED)]));
    expect(on.rows[0]!.name).toBe('Ihre');
    const again = screen.getByRole('textbox', { name: 'Neuer Name für Ihre' });
    expect(again).toHaveValue('Meine');
    await user.type(again, '{Enter}');
    await waitFor(() => expect(on.rows[0]!.name).toBe('Meine'));
  });

  it('H1c nor does «öffnet zuerst» or sharing', async () => {
    const on = engine([company({ isDefault: false })], { 'tables.open_view': { 'ws_test/receipts': 'v2' } });
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    on.rows[0]!.filters = { amount: '>50' };
    const { user } = await gear();
    await choose(user, 'Firma', 'Für alle zuerst öffnen');
    await waitFor(() => expect(on.rows[0]!.isDefault).toBe(true));
    await user.click(takeAll());
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining(CHANGED)]));
    expect(on.rows[0]!.filters).toEqual({ amount: '>50' });
  });
});

describe('a save is on its way', () => {
  it('M1a a column I take off again before the answer stays off, and the view follows', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    const go = holdNext(on);
    act(() => latest.layout.toggle('place'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    act(() => latest.layout.toggle('place'));
    expect(keys()).toBe('name amount');
    go();
    await waitFor(() => expect(on.rows[0]!.columns).toEqual(['name', 'amount']), { timeout: 3000 });
    await wait(50);
    expect([keys(), saves(on).length, dotted('Kleine')]).toEqual(['name amount', 2, false]);
  });

  it('M1a a filter I put back before the answer stays back', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    const go = holdNext(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    act(() => latest.view.setFilter('amount', '<50'));
    go();
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<50' }), { timeout: 3000 });
    await wait(50);
    expect([names(), dotted('Kleine')]).toEqual(['b', false]);
  });

  it('M1a the answer is lost though the engine took the save: what I put back is a change like any other', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    // Nobody answers, the list neither: this window does not know what became of its save.
    [on.state.lose, on.state.refuse] = [true, 'list_saved_views'];
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(dotted('Kleine')).toBe(true), { timeout: 3000 });
    expect(on.rows[0]!.filters).toEqual({ amount: '<500' });
    on.state.lose = false;
    act(() => latest.view.setFilter('amount', '<50'));
    await wait(20);
    expect([names(), dotted('Kleine')]).toEqual(['b', true]);
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'In die Ansicht übernehmen' }));
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<50' }));
    await waitFor(() => expect([dotted('Kleine'), alerts()]).toEqual([false, []]));
  });

  it('M1a and where the list still answers, it says that the save arrived: nothing waits', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    on.state.lose = true;
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    on.state.lose = false;
    await waitFor(() => expect(dotted('Kleine')).toBe(false));
    act(() => latest.view.setFilter('amount', '<50'));
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<50' }), { timeout: 3000 });
    expect([names(), alerts()]).toEqual(['b', []]);
  });

  it('M2a its answer brings columns an agent changed: mine, changed meanwhile, do not go over them', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    on.rows[0]!.columns = ['amount', 'name'];
    const go = holdNext(on);
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    act(() => latest.layout.toggle('place'));
    go();
    await wait(1000);
    expect([on.rows[0]!.columns, keys(), dotted('Kleine')]).toEqual([['amount', 'name'], 'name place amount', true]);
    await gear();
    // Learned from an answer, not from a refusal: it is said all the same.
    expect([alerts(), saves(on).length]).toEqual([[expect.stringContaining(CHANGED)], 1]);
  });

  it('my own save is nobody else’s change: a further change of the same part goes in without a question', async () => {
    const on = engine([company()]);
    await mount(on);
    const go = holdNext(on);
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(takeAll());
    await waitFor(() => expect(saves(on)).toHaveLength(1));
    act(() => latest.view.setFilter('amount', '<2000'));
    go();
    await wait(50);
    expect(alerts()).toEqual([]);
    await user.click(takeAll());
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<2000' }));
  });
});

describe('removed, left, undone, named', () => {
  it('L1 a view I remove comes back as the engine held it', async () => {
    const on = engine([company()]);
    await mount(on);
    on.rows[0]!.columns = ['amount', 'name', 'place'];
    const { user } = await gear();
    await choose(user, 'Firma', 'Löschen');
    await user.click(await screen.findByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(on.rows).toMatchObject([{ name: 'Firma', shared: true, isDefault: true, columns: ['amount', 'name', 'place'] }]));
    await waitFor(() => expect(keys()).toBe('amount name place'));
  });

  it('L2 two changes, the view left, the second save refused: the second one is still there and says so', async () => {
    const on = engine([view({}), view({ viewId: 'v3', name: 'Alle', filters: {} })], mine);
    await mount(on);
    const go = holdNext(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(saves(on)).toHaveLength(1), { timeout: 3000 });
    act(() => latest.view.setFilter('amount', '<2000'));
    const { user } = await gear();
    await user.click(line('Alle'));
    on.state.refuse = 'update_saved_view';
    go();
    await wait(100);
    await user.click(line(/Kleine/));
    await wait(50);
    expect([on.rows[0]!.filters, latest.view.state.filters]).toEqual([{ amount: '<500' }, { amount: '<2000' }]);
    expect([dotted('Kleine'), alerts().length]).toEqual([true, 1]);
  });

  it('L3 removed by a colleague while the page was closed: what waits is offered, and can be put aside for good', async () => {
    const on = engine([company()]);
    const out = await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await wait(20);
    const gone = on.rows.splice(0, 1);
    const again = await reload(on, out);
    const first = await gear();
    await first.user.click(screen.getByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(on.rows).toMatchObject([{ name: 'Firma', shared: true, columns: gone[0]!.columns, filters: { amount: '<50' } }]));
    // The view is back, and mine lies over it as before.
    await waitFor(() => expect(names()).toBe('bc'));
    expect(dotted('Firma')).toBe(true);
    on.rows.splice(0, 1);
    const third = await reload(on, again);
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Änderung zurücknehmen' }));
    expect(screen.queryByRole('button', { name: 'Zurückholen' })).toBeNull();
    await reload(on, third);
    await gear();
    expect(screen.queryByRole('button', { name: 'Zurückholen' })).toBeNull();
  });

  it('L4 a new name over a view whose filtered column is off takes no filter nobody sees', async () => {
    const on = engine([company({ sort: [{ key: 'amount', dir: 'desc' }] })]);
    await mount(on);
    act(() => latest.layout.toggle('place'));
    act(() => latest.layout.toggle('amount'));
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Ohne Betrag{Enter}');
    await waitFor(() => expect(on.rows).toHaveLength(2));
    expect(on.rows[1]).toMatchObject({ name: 'Ohne Betrag', columns: ['name', 'place'], filters: {}, sort: [] });
    expect(screen.queryByRole('button', { name: /Filter wirkt nicht/ })).toBeNull();
    // The company's keeps its own.
    expect(on.rows[0]).toMatchObject({ filters: { amount: '<50' }, sort: [{ key: 'amount', dir: 'desc' }] });
  });

  it.each([['over a view', true], ['over «Standard»', false]])('a new name takes what it says, and leaves what I changed while it was made (%s)', async (_, over) => {
    const on = engine([company({ columns: ['name', 'place', 'amount'], filters: {} })], over ? {} : { 'tables.open_view': { 'ws_test/receipts': '' } });
    await mount(on);
    act(() => latest.view.setFilter('amount', '<50'));
    act(() => latest.view.setFilter('place', 'Chur'));
    const { user } = await gear();
    let go: () => void = () => undefined;
    on.state.slow.push(new Promise((r) => (go = r)));
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Kleine in Chur{Enter}');
    act(() => latest.view.setFilter('amount', '<500'));
    go();
    await waitFor(() => expect(on.rows).toHaveLength(2));
    await waitFor(() => expect(latest.view.state.filters).toEqual({ amount: '<50', place: 'Chur' }));
    await user.click(line(over ? /^Firma/ : 'Standard'));
    expect(latest.view.state.filters).toEqual({ amount: '<500' });
  });

  it('a filter cleared in one view does not come back in another', async () => {
    const on = engine([view({}), view({ viewId: 'v3', name: 'Alle', filters: {} })], mine);
    await mount(on);
    act(() => latest.view.clearAll());
    expect(latest.view.undoClear).not.toBeNull();
    const { user } = await gear();
    await user.click(line('Alle'));
    expect([latest.view.undoClear, names()]).toEqual([null, 'abc']);
  });

  it('L6 a view keeps its sort on a column that is off when I change something else', async () => {
    const on = engine([view({ columns: ['name', 'place'], filters: {}, sort: [{ key: 'amount', dir: 'desc' }] })], mine);
    await mount(on);
    act(() => latest.view.setFilter('place', 'Chur'));
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ place: 'Chur' }), { timeout: 3000 });
    expect(on.rows[0]!.sort).toEqual([{ key: 'amount', dir: 'desc' }]);
    expect(Object.keys(saves(on)[0]!.patch)).toEqual(['filters']);
  });

  it('L6 what an agent wrote and this screen does not draw stays word for word', async () => {
    const written = { sort: [{ key: 'name', dir: 'asc' }, { key: 'amount', dir: 'desc' }], widths: { amount: 160, 'field.alt': 90 } };
    const on = engine([view(written)], mine);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(on.rows[0]).toMatchObject({ filters: { amount: '<500' }, ...written }), { timeout: 3000 });
    expect(Object.keys(saves(on)[0]!.patch)).toEqual(['filters']);
  });

  it('a column made wider goes into the view it was made in, also when I leave that before the hand rests', async () => {
    const on = engine([view({ widths: { amount: 160 } }), view({ viewId: 'v3', name: 'Alle', widths: {}, filters: {} })], mine);
    await mount(on);
    const { user } = await gear();
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Spaltenbreite: Betrag' }), { key: 'ArrowRight' });
    await user.click(line('Alle'));
    await waitFor(() => expect((on.rows[0]!.widths as { amount: number }).amount).toBeGreaterThan(160), { timeout: 3000 });
    expect([on.rows[1]!.widths, latest.widths?.widths, on.values.get('tables.column_widths')]).toEqual([{}, {}, undefined]);
  });

  it('L6 undo after a colleague changed the same part writes nothing over theirs', async () => {
    const on = engine([company()]);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(takeAll());
    await waitFor(() => expect(on.rows[0]!.filters).toEqual({ amount: '<500' }));
    on.rows[0]!.filters = { amount: '>1' };
    await user.click(await screen.findByRole('button', { name: 'Letzte Änderung zurücknehmen' }));
    await waitFor(() => expect(alerts()).toEqual([expect.stringContaining(CHANGED)]));
    expect(on.rows[0]!.filters).toEqual({ amount: '>1' });
    await user.click(drop());
    await waitFor(() => expect(latest.view.state.filters).toEqual({ amount: '>1' }));
    expect([alerts(), screen.queryByRole('button', { name: 'Letzte Änderung zurücknehmen' })]).toEqual([[], null]);
  });

  it('a filter and a sort of mine that are left on a column I took off wait with the column, and are lost by no save', async () => {
    const on = engine([view({})], mine);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    act(() => latest.view.setSort('amount', 'desc'));
    act(() => latest.layout.toggle('place'));
    act(() => latest.layout.toggle('amount'));
    await waitFor(() => expect(on.rows[0]!.columns).toEqual(['name', 'place']), { timeout: 3000 });
    expect([on.rows[0]!.filters, on.rows[0]!.sort, dotted('Kleine')]).toEqual([{ amount: '<50' }, [], false]);
    act(() => latest.layout.toggle('amount'));
    expect(names()).toBe('cb');
    await waitFor(() => expect(on.rows[0]).toMatchObject({ filters: { amount: '<500' }, sort: [{ key: 'amount', dir: 'desc' }] }), { timeout: 3000 });
  });

  it('what a person waits with is not the next person’s at the same browser', async () => {
    const on = engine([company()]);
    const out = await mount(on, true, 'user:anna');
    act(() => latest.view.setFilter('amount', '<500'));
    await wait(20);
    out.unmount();
    const other = await mount(on, true, 'user:beat');
    expect(names()).toBe('b');
    other.unmount();
    await mount(on, true, 'user:anna');
    expect(names()).toBe('bc');
  });
});
