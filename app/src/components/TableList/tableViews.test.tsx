/**
 * US-G00.17, the named views of a table, through a real `DataTable`, the page's gear and the preferences.
 *
 * What is asserted: what is on screen is kept under a name and comes back after a reload; a change goes into a view of my own
 * once the hand rests, in one save, and can be taken back; over a shared view it stays mine until I take it over or drop it,
 * and without the right it cannot be taken over; a view I leave does not touch the table without one; a refused save loses
 * nothing; a removed view comes back; the company's first view opens for who chose none; a list with views never shows
 * itself without its own. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { withOpenView } from './tableViews';
import { engine, gear, keys, latest, line, mount, names, reload, view, waiting, type Row } from './tableViews.fixture';

describe('a name for what is on screen', () => {
  it('keeps columns, sort and filters, opens the view, and has it back after a reload', async () => {
    const on = engine();
    const out = await mount(on);
    const { user } = await gear();
    await user.click(screen.getByRole('checkbox', { name: /Ort/ }));
    act(() => {
      latest.view.setFilter('amount', '<500');
      latest.view.setSort('amount', 'desc');
    });
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Kleine Belege{Enter}');
    await waitFor(() => expect(line(/Kleine Belege/)).toBeChecked());
    expect(on.of('create_saved_view')[0]?.input).toMatchObject({ entityKind: 'vendor_bill', tableId: 'receipts', columns: ['name', 'amount'], sort: [{ key: 'amount', dir: 'desc' }], filters: { amount: '<500' }, shared: false });
    expect(screen.getByRole('button', { name: /Ansicht: Kleine Belege$/ })).toBeInTheDocument();
    expect([names(), keys()]).toEqual(['cb', 'name amount']);
    // Without the view the table is unfiltered again; the column taken off stays off.
    await user.click(line('Standard'));
    expect([names(), keys()]).toEqual(['abc', 'name amount']);
    await user.click(line(/Kleine Belege/));
    await reload(on, out);
    expect([names(), keys()]).toEqual(['cb', 'name amount']);
    expect(on.of('update_saved_view')).toHaveLength(0);
  });

  it('a filter and a sort on a column that is off reach no new view', async () => {
    const on = engine();
    await mount(on);
    act(() => {
      latest.view.setFilter('amount', '<500');
      latest.view.setSort('amount', 'desc');
    });
    await act(async () => latest.layout.toggle('amount'));
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Ohne Betrag{Enter}');
    await waitFor(() => expect(on.of('create_saved_view')).toHaveLength(1));
    expect(on.of('create_saved_view')[0]?.input).toMatchObject({ columns: ['name', 'place'], filters: {}, sort: [] });
  });

  it('a name somebody took since the list was read is said at the field, once, and stays there to be changed', async () => {
    const on = engine();
    await mount(on);
    on.state.taken = true;
    const { user } = await gear();
    const field = screen.getByRole('textbox', { name: 'Name der neuen Ansicht' });
    await user.type(field, 'Grosse{Enter}');
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(field).toHaveValue('Grosse');
    expect(field).toHaveFocus();
  });

  it('keeps no empty and no taken name, and says why', async () => {
    const on = engine([view({})]);
    await mount(on);
    const { user } = await gear();
    const field = screen.getByRole('textbox', { name: 'Name der neuen Ansicht' });
    expect(screen.getByRole('button', { name: 'Merken' })).toBeDisabled();
    for (const taken of ['kleine', 'Standard']) {
      await user.clear(field);
      await user.type(field, `${taken}{Enter}`);
      expect(await screen.findByRole('alert')).toHaveTextContent('Diesen Namen gibt es schon.');
    }
    expect(field).toHaveFocus();
    expect(on.of('create_saved_view')).toHaveLength(0);
  });

  it('has no violations with every line open', async () => {
    await mount(engine([view({}), view({ viewId: 'v2', name: 'Firma', shared: true, isDefault: true })]));
    const { group } = await gear();
    expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['Standard', 'Kleine', 'Firma, öffnet zuerst, geteilt']);
    expect((await axe(screen.getByRole('group', { name: 'Ansicht anpassen' }))).violations).toEqual([]);
  });
});

describe('a view of my own', () => {
  const open = { 'tables.open_view': { 'ws_test/receipts': 'v1' } };

  it('takes changes in once the hand rests, in one save, and gives the last one back', async () => {
    const on = engine([view({ widths: { amount: 160 } })], open);
    await mount(on);
    expect(names()).toBe('b');
    act(() => latest.view.setFilter('amount', '<500'));
    act(() => latest.view.setSort('name', 'asc'));
    act(() => latest.layout.toggle('place'));
    expect(screen.queryByText(/geändert/)).toBeNull();
    await waitFor(() => expect(on.of('update_saved_view')).toHaveLength(1), { timeout: 3000 });
    expect(on.of('update_saved_view')[0]?.input.patch).toEqual({ columns: ['name', 'place', 'amount'], sort: [{ key: 'name', dir: 'asc' }], filters: { amount: '<500' } });
    await waitFor(() => expect([waiting(), on.values.get('tables.columns')]).toEqual([null, undefined]));
    expect([names(), keys()]).toEqual(['bc', 'name place amount']);
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Letzte Änderung zurücknehmen' }));
    await waitFor(() => expect([names(), keys()]).toEqual(['b', 'name amount']));
    expect(screen.queryByRole('button', { name: 'Letzte Änderung zurücknehmen' })).toBeNull();
    // Nothing is left that would save again.
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(on.of('update_saved_view')).toHaveLength(2);
  });

  it('waits for the person where the setting says so', async () => {
    const on = engine([view({})], { ...open, 'tables.view_changes': 'on_top' });
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(on.of('update_saved_view')).toHaveLength(0);
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'In die Ansicht übernehmen' }));
    await waitFor(() => expect(on.rows[0]?.filters).toEqual({ amount: '<500' }));
    expect(screen.queryByRole('button', { name: 'Änderung zurücknehmen' })).toBeNull();
  });

  it('loses nothing when a save is refused, says so beside the gear, and waits for the person', async () => {
    const on = engine([view({})], open);
    const out = await mount(on);
    on.state.refuse = 'update_saved_view';
    act(() => latest.view.setFilter('amount', '<500'));
    // The gear is closed: the name says it.
    expect(await screen.findByRole('button', { name: 'Ansicht: Kleine, geändert' }, { timeout: 3000 })).toBeInTheDocument();
    expect(names()).toBe('bc');
    const again = await reload(on, out);
    expect(names()).toBe('bc');
    await screen.findByRole('button', { name: 'Ansicht: Kleine, geändert' }, { timeout: 3000 });
    const { user } = await gear();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    on.state.refuse = '';
    await user.click(screen.getByRole('button', { name: 'In die Ansicht übernehmen' }));
    await waitFor(() => expect(on.rows[0]?.filters).toEqual({ amount: '<500' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('button', { name: 'Ansicht: Kleine' })).toBeInTheDocument();
    again.unmount();
  });

  it('dropped after a refused save, the view is itself and the next change goes in at once again', async () => {
    const on = engine([view({})], open);
    await mount(on);
    on.state.refuse = 'update_saved_view';
    act(() => latest.view.setFilter('amount', '<500'));
    await screen.findByRole('button', { name: 'Ansicht: Kleine, geändert' }, { timeout: 3000 });
    on.state.refuse = '';
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Änderung zurücknehmen' }));
    await waitFor(() => expect(names()).toBe('b'));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => latest.view.setSort('name', 'asc'));
    await waitFor(() => expect(on.rows[0]?.sort).toEqual([{ key: 'name', dir: 'asc' }]), { timeout: 3000 });
  });

  it('takes the change in when the view or the page is left before the hand rested', async () => {
    const on = engine([view({}), view({ viewId: 'v3', name: 'Alle', filters: {} })], open);
    const out = await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(line('Alle'));
    await waitFor(() => expect(on.rows[0]?.filters).toEqual({ amount: '<500' }));
    expect(on.rows[1]?.filters).toEqual({});
    await waitFor(() => expect(names()).toBe('abc'));
    act(() => latest.layout.toggle('place'));
    out.unmount();
    await waitFor(() => expect(on.rows[1]?.columns).toEqual(['name', 'place', 'amount']));
    await waitFor(() => expect([waiting(), on.values.get('tables.columns')]).toEqual([null, undefined]));
  });

  it('a change made while a save is on its way stays, and goes in after it', async () => {
    const on = engine([view({})], open);
    await mount(on);
    let go: () => void = () => undefined;
    on.state.slow.push(new Promise((r) => (go = r)));
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(on.of('update_saved_view')).toHaveLength(1), { timeout: 3000 });
    act(() => latest.view.setFilter('amount', '<2000'));
    act(() => latest.layout.toggle('place'));
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(on.of('update_saved_view')).toHaveLength(1);
    go();
    await waitFor(() => expect(on.rows[0]).toMatchObject({ filters: { amount: '<2000' }, columns: ['name', 'place', 'amount'] }), { timeout: 3000 });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect([names(), keys()]).toEqual(['abc', 'name place amount']);
    expect(screen.queryByText(/geändert/)).toBeNull();
  });

  it('undo right after a further change takes that one back, and then the one before', async () => {
    const on = engine([view({})], open);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(on.rows[0]?.filters).toEqual({ amount: '<500' }), { timeout: 3000 });
    const { user } = await gear();
    const undo = () => screen.getByRole('button', { name: 'Letzte Änderung zurücknehmen' });
    await waitFor(() => expect(undo()).toBeInTheDocument());
    act(() => latest.view.setFilter('amount', '<2000'));
    await user.click(undo());
    await waitFor(() => expect(on.of('update_saved_view')).toHaveLength(3));
    await waitFor(() => expect(names()).toBe('bc'));
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(on.rows[0]?.filters).toEqual({ amount: '<500' });
    await user.click(undo());
    await waitFor(() => expect(names()).toBe('b'));
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(on.of('update_saved_view')).toHaveLength(4);
    expect(on.rows[0]?.filters).toEqual({ amount: '<50' });
  });

  it('removed somewhere else, the next save opens «Standard», and what stood on the screen can be had back', async () => {
    const on = engine([view({})], open);
    await mount(on);
    on.rows.splice(0, 1);
    act(() => latest.view.setFilter('amount', '<500'));
    await waitFor(() => expect(latest.views?.open).toBeNull(), { timeout: 3000 });
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(on.rows).toMatchObject([{ name: 'Kleine', filters: { amount: '<500' } }]));
  });

  it('is renamed, and Escape leaves the name and the gear', async () => {
    const on = engine([view({})], open);
    await mount(on);
    const { user } = await gear();
    const rename = async () => {
      await user.click(screen.getByRole('button', { name: 'Aktionen für Kleine' }));
      await user.click(screen.getByRole('menuitem', { name: 'Umbenennen' }));
      return screen.getByRole('textbox', { name: 'Neuer Name für Kleine' });
    };
    await user.type(await rename(), 'Neu{Escape}');
    expect(line(/Kleine/)).toBeInTheDocument();
    const field = await rename();
    await user.clear(field);
    await user.type(field, 'Winzige{Enter}');
    expect(await screen.findByRole('radio', { name: 'Winzige' })).toBeChecked();
  });

  it.each(['leaving the field', 'closing the gear'])('is renamed by %s too, an empty name keeps the old one', async (way) => {
    const on = engine([view({})], open);
    await mount(on);
    const { user } = await gear();
    const rename = async (said: string, words: string) => {
      await user.click(screen.getByRole('button', { name: `Aktionen für ${said}` }));
      await user.click(screen.getByRole('menuitem', { name: 'Umbenennen' }));
      const field = screen.getByRole('textbox', { name: `Neuer Name für ${said}` });
      await user.clear(field);
      if (words !== '') await user.type(field, words);
    };
    await rename('Kleine', '');
    await user.click(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }));
    expect(line(/Kleine/)).toBeInTheDocument();
    await rename('Kleine', 'Winzige');
    await user.click(way === 'closing the gear' ? document.body : screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }));
    await waitFor(() => expect(on.rows[0]!.name).toBe('Winzige'));
  });

  it('comes back after it was removed', async () => {
    const on = engine([view({ widths: { amount: 160 } })], open);
    await mount(on);
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Aktionen für Kleine' }));
    act(() => latest.layout.toggle('place'));
    await user.click(screen.getByRole('menuitem', { name: 'Löschen' }));
    await waitFor(() => expect(line('Standard')).toBeChecked());
    expect(names()).toBe('abc');
    await waitFor(() => expect([waiting(), on.values.get('tables.columns')]).toEqual([null, undefined]));
    // A way back that is refused stays there.
    on.state.refuse = 'create_saved_view';
    await user.click(screen.getByRole('button', { name: 'Zurückholen' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    on.state.refuse = '';
    await user.click(screen.getByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(line('Kleine')).toBeChecked());
    expect(on.rows).toMatchObject([{ name: 'Kleine', widths: { amount: 160 }, filters: { amount: '<50' } }]);
    expect(names()).toBe('b');
  });

  it('keeps a column this version does not know', async () => {
    const on = engine([view({ columns: ['name', 'field.alt', 'amount'] })], open);
    await mount(on);
    expect(keys()).toBe('name amount');
    act(() => latest.layout.toggle('place'));
    await waitFor(() => expect(on.rows[0]?.columns).toEqual(['name', 'field.alt', 'place', 'amount']), { timeout: 3000 });
  });
});

describe('a view of the company', () => {
  const shared = () => view({ viewId: 'v2', name: 'Firma', shared: true, isDefault: true });

  it('opens for who chose none, and my change stays mine until I drop it', async () => {
    const on = engine([shared()]);
    await mount(on, false);
    expect(names()).toBe('b');
    act(() => latest.view.setFilter('amount', ''));
    act(() => latest.layout.toggle('place'));
    await act(() => new Promise((r) => setTimeout(r, 900)));
    expect(on.of('update_saved_view')).toHaveLength(0);
    expect(names()).toBe('abc');
    expect(screen.getByRole('button', { name: 'Ansicht: Firma, geändert' })).toBeInTheDocument();
    const { user } = await gear();
    expect(screen.queryByRole('button', { name: 'Für alle übernehmen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Aktionen für Firma' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Änderung zurücknehmen' }));
    await waitFor(() => expect([names(), keys()]).toEqual(['b', 'name amount']));
    expect(screen.getByRole('button', { name: 'Ansicht: Firma' })).toBeInTheDocument();
  });

  it('without a view, moved columns are said at «Standard», and one click puts them back', async () => {
    const on = engine([]);
    await mount(on);
    const before = keys();
    act(() => latest.layout.toggle('place'));
    expect(keys()).not.toBe(before);
    const { user } = await gear();
    expect(screen.getByRole('radio', { name: 'Standard, geändert' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('button', { name: 'In die Ansicht übernehmen' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Änderung zurücknehmen' }));
    await waitFor(() => expect(keys()).toBe(before));
    expect(screen.getByRole('radio', { name: 'Standard' })).toBeInTheDocument();
  });

  it('is changed for everyone by a click, with the right', async () => {
    const on = engine([shared()]);
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Für alle übernehmen' }));
    await waitFor(() => expect(on.rows[0]?.filters).toEqual({ amount: '<500' }));
  });

  it('what a colleague changed in another part stays when I take mine over, and when I undo it', async () => {
    const on = engine([shared()]);
    await mount(on);
    const theirs = on.rows[0] as Row;
    Object.assign(theirs, { columns: ['name', 'place', 'amount'], widths: { place: 222 }, sort: [{ key: 'name', dir: 'asc' }, { key: 'place', dir: 'asc' }] });
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Für alle übernehmen' }));
    await waitFor(() => expect(theirs.filters).toEqual({ amount: '<500' }));
    expect(on.of('update_saved_view')[0]?.input).toMatchObject({ patch: { filters: { amount: '<500' } }, expected: { filters: { amount: '<50' } } });
    expect(Object.keys(on.of('update_saved_view')[0]?.input.patch as object)).toEqual(['filters']);
    await waitFor(() => expect([names(), keys(), latest.view.state.sort?.key]).toEqual(['bc', 'name place amount', 'name']));
    expect(screen.queryByRole('button', { name: 'Änderung zurücknehmen' })).toBeNull();
    theirs.columns = ['name', 'place'];
    await user.click(screen.getByRole('button', { name: 'Letzte Änderung zurücknehmen' }));
    await waitFor(() => expect(theirs.filters).toEqual({ amount: '<50' }));
    expect([theirs.columns, theirs.widths, (theirs.sort as unknown[]).length]).toEqual([['name', 'place'], { place: 222 }, 2]);
    await waitFor(() => expect(keys()).toBe('name place'));
    // The filter now sits on a column that is not here: the page says so instead of only showing every row.
    expect(names()).toBe('bca');
    expect(screen.getByRole('button', { name: /Filter wirkt nicht/ })).toBeInTheDocument();
  });

  it('where we both changed the same part, mine stays on top of theirs and I decide', async () => {
    const on = engine([shared()]);
    await mount(on);
    const theirs = on.rows[0] as Row;
    theirs.filters = { amount: '>50' };
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Für alle übernehmen' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese Ansicht wurde inzwischen geändert.');
    expect([names(), theirs.filters]).toEqual(['bc', { amount: '>50' }]);
    await user.click(screen.getByRole('button', { name: 'Änderung zurücknehmen' }));
    await waitFor(() => expect(names()).toBe('ac'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a list read before a save and answered after it changes nothing', async () => {
    const on = engine([shared()]);
    const out = await mount(on);
    out.unmount();
    let go: () => void = () => undefined;
    on.state.hold = new Promise((r) => (go = r));
    await mount(on);
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Für alle übernehmen' }));
    await waitFor(() => expect(on.rows[0]?.filters).toEqual({ amount: '<500' }));
    on.state.hold = null;
    go();
    await waitFor(() => expect(on.of('list_saved_views')).toHaveLength(3));
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(names()).toBe('bc');
  });

  it('my own first view opens before the company’s, and one view opens first for all', async () => {
    const on = engine([shared(), view({ viewId: 'v4', name: 'Neue', shared: true, filters: {} }), view({ viewId: 'v1', isDefault: true, filters: { amount: '<500' } })]);
    await mount(on);
    expect(names()).toBe('bc');
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Aktionen für Neue' }));
    await user.click(screen.getByRole('menuitem', { name: 'Für alle zuerst öffnen' }));
    expect(await screen.findByRole('radio', { name: 'Neue, öffnet zuerst, geteilt' })).toBeInTheDocument();
    expect(line('Firma, geteilt')).toBeInTheDocument();
  });

  it('shared or taken back it opens first for nobody, and removed it comes back shared', async () => {
    const on = engine([shared()]);
    await mount(on);
    const { user } = await gear();
    const choose = async (what: string) => {
      await user.click(screen.getByRole('button', { name: 'Aktionen für Firma' }));
      await user.click(screen.getByRole('menuitem', { name: what }));
    };
    await choose('Löschen');
    await user.click(await screen.findByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(on.rows).toMatchObject([{ name: 'Firma', shared: true, isDefault: true }]));
    await choose('Nur für mich');
    await waitFor(() => expect(on.rows).toMatchObject([{ name: 'Firma', shared: false, isDefault: false }]));
  });

  it('stays closed once the person chose the table as it comes', async () => {
    const on = engine([shared()]);
    const out = await mount(on);
    const { user } = await gear();
    await user.click(line('Standard'));
    await reload(on, out);
    expect(names()).toBe('abc');
  });

  it('with my changes becomes one of my own under a name, and is itself again', async () => {
    const on = engine([shared()]);
    await mount(on, false);
    act(() => latest.view.setFilter('amount', '<500'));
    const { user } = await gear();
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Meine{Enter}');
    await waitFor(() => expect(line('Meine')).toBeChecked());
    expect(names()).toBe('bc');
    await user.click(line(/Firma/));
    await waitFor(() => expect(names()).toBe('b'));
    expect(screen.queryByRole('button', { name: 'Änderung zurücknehmen' })).toBeNull();
  });
});

describe('the rest of the page', () => {
  it('waits for the views instead of flashing without them, and shows itself when they cannot be read', async () => {
    const on = engine([view({ isDefault: true })]);
    let go: () => void = () => undefined;
    on.state.hold = new Promise((r) => (go = r));
    const mounted = mount(on);
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(latest.waiting).toBe(true);
    go();
    await mounted;
    expect(names()).toBe('b');
  });

  it('shows the table as it comes when the views are refused', async () => {
    const on = engine();
    on.state.refuse = 'list_saved_views';
    await mount(on);
    expect(names()).toBe('abc');
  });

  it('a width taken off a view stays off, and the view has it until then', async () => {
    const on = engine([view({ viewId: 'v2', shared: true, widths: { amount: 160 } })], { 'tables.open_view': { 'ws_test/receipts': 'v2' } });
    const out = await mount(on);
    expect(latest.widths?.widths).toEqual({ amount: 160 });
    const { user } = await gear();
    await user.click(screen.getByRole('button', { name: 'Spaltenbreiten zurücksetzen' }));
    expect([latest.widths?.widths, on.rows[0]?.widths]).toEqual([{}, { amount: 160 }]);
    expect(screen.queryByRole('button', { name: 'Spaltenbreiten zurücksetzen' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Änderung zurücknehmen' })).toBeInTheDocument();
    await reload(on, out);
    expect([latest.widths?.widths, on.rows[0]?.widths]).toEqual([{}, { amount: 160 }]);
  });

  it('while a change waits over a shared view, one act puts it back, its widths too', async () => {
    const on = engine([view({ viewId: 'v2', shared: true, widths: { amount: 160 } })], { 'tables.open_view': { 'ws_test/receipts': 'v2' } });
    await mount(on);
    act(() => latest.widths?.set({ amount: 220 }));
    const { user } = await gear();
    expect(screen.queryByRole('button', { name: 'Spaltenbreiten zurücksetzen' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Änderung zurücknehmen' }));
    expect(latest.widths?.widths).toEqual({ amount: 160 });
    expect(screen.getByRole('button', { name: 'Spaltenbreiten zurücksetzen' })).toBeInTheDocument();
  });

  it('the map of open views drops the tables chosen longest ago when it is full', () => {
    let map: Record<string, string> = {};
    for (let i = 0; i < 400; i += 1) map = withOpenView(map, `ws_${i}/receipts`, 'v'.repeat(36));
    expect(new TextEncoder().encode(JSON.stringify(map)).length).toBeLessThanOrEqual(16384);
    expect([map['ws_399/receipts'] !== undefined, map['ws_0/receipts']]).toEqual([true, undefined]);
    expect(withOpenView(map, 'ws_399/receipts', null)['ws_399/receipts']).toBeUndefined();
  });
});
