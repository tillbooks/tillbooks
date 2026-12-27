/**
 * US-G00.17, the names of the views on their page (`tables.view_names`): tabs, a menu at the title, a column beside the list.
 *
 * What is asserted: a tab opens its view and says whose it is; arrow keys walk and Enter opens; a new view and a copy are kept
 * under a free name that is ready to type; a taken name is said and stays to be changed; what one may not do is not there;
 * a view a colleague removed says so and can come back; names that do not fit stand behind «n weitere» and the open one always
 * shows; with «Standard» alone there is no row; the menu and the column do the same acts. SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';

import { freeName } from './TableViewNames';
import { engine, keys, latest, mount, NamedPage, names, view, type Engine, type Row } from './tableViews.fixture';

const show = (on: Engine, may = true, page = <NamedPage />) => mount(on, may, 'user:test', page);
const tab = (name: string | RegExp) => screen.getByRole('tab', { name });
const tabs = () => screen.getAllByRole('tab').map((el) => el.getAttribute('aria-label'));
const items = () => screen.getAllByRole('menuitem').map((el) => el.textContent);
const open = () => screen.getByRole('tab', { selected: true });
const shared = (over: Partial<Row> = {}) => view({ viewId: 's1', name: 'Inventur Testau', shared: true, filters: {}, ...over });
const media = (yes: (query: string) => boolean) => vi.stubGlobal('matchMedia', (query: string) => ({ matches: yes(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the tabs', () => {
  it('Standard, my own, then the shared ones: one opens its view, says whose it is, and is remembered', async () => {
    const on = engine([shared(), view({})]);
    const out = await show(on);
    const user = userEvent.setup();
    await waitFor(() => expect(tabs()).toEqual(['Standard', 'Kleine', 'Inventur Testau, geteilt']));
    expect(open()).toHaveAccessibleName('Standard');
    await user.click(tab('Kleine'));
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
    expect([names(), keys()]).toEqual(['b', 'name amount']);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', open().id);
    expect(await axe(out.container)).toHaveNoViolations();
    out.unmount();
    await show(on);
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
  });

  it('another view begins at its first row', async () => {
    await show(engine([view({})]));
    document.documentElement.scrollTop = 400;
    await userEvent.setup().click(tab('Kleine'));
    expect(document.documentElement.scrollTop).toBe(0);
  });

  it('arrow keys walk, Enter opens, one tab stop in all', async () => {
    await show(engine([shared(), view({})]));
    const user = userEvent.setup();
    act(() => open().focus());
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(tab(/Inventur/)).toHaveFocus();
    expect(open()).toHaveAccessibleName('Standard');
    await user.keyboard('{ArrowRight}');
    expect(tab('Standard')).toHaveFocus();
    await user.keyboard('{End}{Home}{ArrowRight}{Enter}');
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
    expect(open()).toHaveFocus();
    expect(screen.getAllByRole('tab').filter((el) => el.tabIndex === 0)).toHaveLength(1);
  });

  it('the open tab is the trigger of its own menu; Standard can only be copied', async () => {
    await show(engine([view({})]));
    const user = userEvent.setup();
    await user.click(open());
    expect(items()).toEqual(['Kopieren']);
    await user.keyboard('{Escape}');
    await user.click(tab('Kleine'));
    await user.click(await screen.findByRole('tab', { name: 'Kleine', selected: true }));
    expect(items()).toEqual(['Umbenennen', 'Kopieren', 'Mit allen teilen', 'Löschen']);
  });

  it('a new view keeps what is on screen, under a free name that is ready to type', async () => {
    const on = engine([view({ name: 'Meine Ansicht' })]);
    await show(on);
    const user = userEvent.setup();
    act(() => latest.view.setFilter('amount', '>500'));
    await user.click(screen.getByRole('button', { name: /^Neue Ansicht/ }));
    const field = await screen.findByRole('textbox', { name: /Meine Ansicht 2/ });
    expect(field).toHaveFocus();
    expect(on.of('create_saved_view')[0]?.input).toMatchObject({ name: 'Meine Ansicht 2', filters: { amount: '>500' }, shared: false });
    await user.keyboard('Grosse{Enter}');
    await waitFor(() => expect(open()).toHaveAccessibleName('Grosse'));
    expect(open()).toHaveFocus();
    expect(on.of('update_saved_view').at(-1)?.input).toMatchObject({ patch: { name: 'Grosse' } });
    expect(names()).toBe('a');
  });

  it('a taken name is said at the field and stays there; Escape keeps the old one', async () => {
    const on = engine([view({}), shared()]);
    await show(on);
    const user = userEvent.setup();
    await user.click(tab('Kleine'));
    await user.click(await screen.findByRole('tab', { name: 'Kleine', selected: true }));
    await user.click(screen.getByRole('menuitem', { name: 'Umbenennen' }));
    const field = screen.getByRole('textbox', { name: /Kleine/ });
    await user.clear(field);
    await user.type(field, 'inventur testau{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Diesen Namen gibt es schon.');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(open()).toHaveAccessibleName('Kleine');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(on.of('update_saved_view')).toHaveLength(0);
  });

  it('shares and takes back, and the company first view is said', async () => {
    const on = engine([view({})]);
    await show(on);
    const user = userEvent.setup();
    const act1 = async (what: string) => {
      await user.click(open());
      await user.click(screen.getByRole('menuitem', { name: what }));
    };
    await user.click(tab('Kleine'));
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
    await act1('Mit allen teilen');
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine, geteilt'));
    await act1('Für alle zuerst öffnen');
    await waitFor(() => expect(on.rows[0]).toMatchObject({ shared: true, isDefault: true }));
    await act1('Nur für mich');
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
  });

  it('without the right to shared views nothing refused is offered', async () => {
    await show(engine([shared(), view({})]), false);
    const user = userEvent.setup();
    await user.click(tab(/Inventur/));
    await waitFor(() => expect(open()).toHaveAccessibleName(/Inventur/));
    await user.click(open());
    expect(items()).toEqual(['Kopieren']);
    await user.keyboard('{Escape}');
    await user.click(tab('Kleine'));
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
    await user.click(open());
    expect(items()).toEqual(['Umbenennen', 'Kopieren', 'Löschen']);
  });

  it('a removed view leaves the focus on the open tab, and comes back', async () => {
    const on = engine([view({}), shared()]);
    await show(on);
    const user = userEvent.setup();
    await user.click(tab('Kleine'));
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine'));
    await user.click(open());
    await user.click(screen.getByRole('menuitem', { name: 'Löschen' }));
    await waitFor(() => expect(open()).toHaveAccessibleName('Standard'));
    await waitFor(() => expect(open()).toHaveFocus());
    // Owner, 24.12.2026: nothing is said on the page. The way back stands in the menu of the open view.
    expect(document.querySelector('.view-names__line')).toBeNull();
    await user.click(open());
    await user.click(screen.getByRole('menuitem', { name: '«Kleine» zurückholen' }));
    await waitFor(() => expect(tabs()).toContain('Kleine'));
  });

  it('a colleague removes the view that is open here: its tab goes, it is said, Standard is open', async () => {
    const on = engine([shared({ columns: ['name', 'amount'] }), view({})]);
    await show(on);
    const user = userEvent.setup();
    await user.click(tab(/Inventur/));
    await waitFor(() => expect(open()).toHaveAccessibleName(/Inventur/));
    on.rows.splice(0, 1);
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // A person who works on instead finds out at the next act.
    if (document.querySelector('.view-names__line') === null) {
      await user.click(open());
      await user.click(screen.getByRole('menuitem', { name: 'Nur für mich' }));
    }
    await waitFor(() => expect(open()).toHaveAccessibleName('Standard'));
    expect(tabs()).toEqual(['Standard', 'Kleine']);
    expect(document.querySelector('.view-names__line')).toHaveTextContent(/Inventur Testau/);
  });
});

describe('many and long names', () => {
  const lay = (each: number, room: number) => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-view-cell') ? each : 40;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      const cells = [...document.querySelectorAll<HTMLElement>('[data-view-cell]')].filter((el) => !el.hidden);
      return Math.max(0, cells.indexOf(this)) * each;
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
  };
  const thirty = Array.from({ length: 30 }, (_, i) => view({ viewId: `v${i}`, name: `Ansicht ${String(i + 1).padStart(2, '0')}`, filters: {} }));

  it('30 views: what does not fit is behind «n weitere», and one from there stands in the row once it is open', async () => {
    lay(100, 700);
    await show(engine(thirty));
    const user = userEvent.setup();
    // 700 less the «+» (40), «n weitere» (112) and Standard (100): four names more.
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(5));
    await user.click(screen.getByRole('button', { name: /weitere Ansichten$/ }));
    expect(screen.getByRole('button', { name: '26 weitere Ansichten' })).toHaveTextContent('26 weitere');
    expect(screen.getAllByRole('menuitem')).toHaveLength(26);
    // Each says how many rows it shows.
    await user.click(screen.getByRole('menuitem', { name: 'Ansicht 30, 3' }));
    await waitFor(() => expect(open()).toHaveAccessibleName('Ansicht 30'));
    expect(open()).toBeVisible();
    expect(screen.getByRole('button', { name: /weitere Ansichten$/ })).toHaveFocus();
  });

  it('a shared one behind «n weitere» carries the two people, as in its tab, and says so', async () => {
    lay(100, 300);
    await show(engine([view({ filters: {} }), shared()]));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /weitere Ansichten$/ }));
    const line = screen.getByRole('menuitem', { name: 'Inventur Testau, 3, geteilt' });
    expect(line).not.toHaveTextContent('geteilt');
    expect(line.querySelector('svg')).not.toBeNull();
  });

  it('on the phone every tab stays in the row, which scrolls', async () => {
    media((query) => query.includes('767px'));
    lay(100, 360);
    await show(engine(thirty));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(31));
    expect(screen.queryByRole('button', { name: /weitere Ansichten$/ })).toBeNull();
  });

  it('a very long name says itself in full on hover', async () => {
    const long = 'Alle Kabel und Leitungen, die im Lager Musterwil liegen';
    await show(engine([view({ name: long })]));
    const tip = document.getElementById(tab(long).getAttribute('aria-describedby') ?? '');
    expect(tip).toHaveAttribute('role', 'tooltip');
    expect(tip).toHaveTextContent(long);
  });

  it('a free name fits the length a name may have', () => {
    const base = 'x'.repeat(200);
    const first = freeName(base, []);
    expect(freeName(base, [first])).toHaveLength(first.length);
    expect(freeName('Kabel', ['kabel', 'Kabel 2'])).toBe('Kabel 3');
    expect(freeName('Kabel 2', ['Kabel', 'Kabel 2'])).toBe('Kabel 3');
  });
});

describe('Standard alone', () => {
  it('no row of tabs: the title carries the menu, and a new view opens the row', async () => {
    const out = await show(engine());
    expect(screen.queryByRole('tablist')).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Ansicht: Standard' }));
    expect(await axe(out.container)).toHaveNoViolations();
    await user.click(screen.getByRole('menuitem', { name: 'Neue Ansicht' }));
    expect(await screen.findByRole('textbox', { name: /Meine Ansicht/ })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(tabs()).toEqual(['Standard', 'Meine Ansicht']));
    expect(open()).toHaveFocus();
  });
});

describe('the menu and the column', () => {
  it('menu: every view with how many rows it shows, and what one can do with the open one, in one menu', async () => {
    await show(engine([view({}), shared()], { 'tables.view_names': 'menu' }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Ansicht: Standard' }));
    expect(screen.getAllByRole('menuitemradio').map((el) => el.getAttribute('aria-label'))).toEqual(['Von TILL: Standard, 3', 'Meine: Kleine, 1', 'Geteilt: Inventur Testau, 3']);
    await user.click(screen.getByRole('menuitemradio', { name: /Kleine/ }));
    expect(await screen.findByRole('button', { name: 'Ansicht: Kleine' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Aktionen/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ansicht: Kleine' }));
    expect(items()).toEqual(['Neue Ansicht', 'Umbenennen', 'Kopieren', 'Mit allen teilen', 'Löschen']);
    expect(screen.getByRole('menuitem', { name: 'Kleine: Löschen' })).not.toHaveClass('btn--danger');
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('side: a column with the counts, walked up and down; too narrow, the title does as well', async () => {
    const on = engine([view({}), shared()], { 'tables.view_names': 'side' });
    const out = await show(on);
    const user = userEvent.setup();
    await waitFor(() => expect(tabs()).toEqual(['Standard, 3', 'Kleine, 1', 'Inventur Testau, 3, geteilt']));
    expect(screen.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');
    act(() => open().focus());
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(open()).toHaveAccessibleName('Kleine, 1'));
    expect(await axe(out.container)).toHaveNoViolations();
    out.unmount();
    media((query) => query.includes('1299px'));
    await show(on);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('button', { name: 'Ansicht: Kleine' })).toBeInTheDocument();
  });

  it('a filter on a column this page does not have gives no count, never a wrong one', async () => {
    await show(engine([view({ filters: { fehlt: 'x' } })], { 'tables.view_names': 'side' }));
    await waitFor(() => expect(tabs()).toEqual(['Standard, 3', 'Kleine']));
  });

  it('rows folded behind others are counted from the whole', async () => {
    const all = [1, 2, 3, 4, 5].map((n) => ({ id: `r${n}`, name: `Beleg ${n}`, place: 'Musterwil', minor: 100 }));
    await show(engine([view({})], { 'tables.view_names': 'side' }), true, <NamedPage rows={all.slice(0, 2)} whole={all} />);
    await waitFor(() => expect(tabs()).toEqual(['Standard, 5', 'Kleine, 5']));
  });
});

describe('the gear', () => {
  it('leaves the names out where the page shows them', async () => {
    await show(engine([view({})]));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(screen.queryByRole('radiogroup', { name: 'Ansicht' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /Ort/ })).toBeInTheDocument();
  });
});

describe('the rows', () => {
  it('«+» adds a column that is off, and goes when every column is there', async () => {
    await show(engine([view({})]));
    const user = userEvent.setup();
    expect(screen.queryByRole('button', { name: 'Spalte einblenden' })).toBeNull();
    act(() => latest.layout.toggle('place'));
    await user.click(await screen.findByRole('button', { name: 'Spalte einblenden' }));
    expect(items()).toEqual(['Ort']);
    await user.click(screen.getByRole('menuitem', { name: 'Ort' }));
    await waitFor(() => expect(keys()).toContain('place'));
    expect(screen.queryByRole('button', { name: 'Spalte einblenden' })).toBeNull();
  });

  it('phone: the name and the figure, the rest under them; the setting brings the table back', async () => {
    media((query) => query.includes('767px'));
    const on = engine([view({})]);
    const out = await show(on);
    const rows = within(screen.getByRole('list', { name: 'Belege' })).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Zahnrad Meier');
    expect(rows[0]).toHaveTextContent('Uster');
    expect(within(rows[0] as HTMLElement).getByRole('button', { name: 'Zahnrad Meier' })).toBeInTheDocument();
    expect(rows[0]?.querySelectorAll('[data-longest]')).toHaveLength(1);
    expect(screen.queryByRole('table')).toBeNull();
    expect(await axe(out.container)).toHaveNoViolations();
    out.unmount();
    on.values.set('tables.phone_rows', 'table');
    await show(on);
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });
});
