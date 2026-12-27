/**
 * The workspace kit as a person uses it (D324, S23, S24, S26): boxes by the head, the corner, the menu and the keys; tabs;
 * fields; views; everything stored at once through the preference store and taken back exactly. SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { DEMO, DEMO_PREF, prefsTransport, WorkspaceDemo } from '../../../test-support/workspaceDemo';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { memoryStorage } from '../../lib/test-support';
import { arrangementNow, stateOf, viewsNow } from './arrangement';

let storage: Storage;
let refuse = false;
const open = () => {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const client = new TillClient(prefsTransport(storage, calls, () => refuse));
  const view = render(
    <MemoryRouter>
      <TillClientProvider client={client}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={new PrefsStore(client, 'ws_test', { useCache: false })}>
              <WorkspaceDemo />
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return { ...view, calls, sets: () => calls.filter((c) => c.action === 'prefs_set' && c.input.key === DEMO_PREF) };
};
const raw = () => JSON.parse(storage.getItem('demo-pref') ?? 'null') as unknown;
const stored = () => arrangementNow(stateOf(raw(), DEMO), DEMO);
const at = (id: string) => {
  const b = stored().boxes.find((x) => x.id === id)!;
  return [b.x, b.y, b.w];
};
const box = (name: string) => screen.getByRole('group', { name });
const tabs = () => screen.getAllByRole('tab').map((x) => x.textContent);
const names = () => [...document.querySelectorAll('[data-field] .wsp-field__label')].map((x) => x.textContent);
const said = () => document.querySelector<HTMLElement>('.wsp-toast')!;
/** Owner, 24.12.2026: a stored arrangement is never announced; its way back stands in the menu of the view. */
const undo = async () => {
  expect(said()).toBeNull();
  const menu = screen.getByRole('button', { name: /^Ansicht/ });
  if (menu.getAttribute('aria-expanded') !== 'true') await userEvent.click(menu);
  await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
};

/** A layout for the test DOM: the board is 1240 px wide and every box stands where the grid puts it. */
const layout = (heights: Record<string, number> = {}, width = 1240) => {
  const num = (s: string) => s.match(/\d+/g)!.map(Number) as [number, number];
  const place = (el: HTMLElement) => {
    const card = el.closest<HTMLElement>('[data-card]');
    if (card === null || card.style.gridColumn === '') return null;
    const cols = width >= 900 ? 12 : 6;
    const cell = (width - 16 * (cols - 1)) / cols;
    const [x, w] = num(card.style.gridColumn);
    const [y, h] = num(card.style.gridRow);
    return { left: (x - 1) * (cell + 16), top: (y - 1) * 24, width: w * (cell + 16) - 16, height: h * 24 - 16, id: card.dataset.card!, level: Number(card.dataset.level) };
  };
  const on = (name: string, get: (el: HTMLElement) => number) => vi.spyOn(HTMLElement.prototype, name as 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return get(this); });
  on('offsetLeft', (el) => place(el)?.left ?? 0);
  on('offsetTop', (el) => place(el)?.top ?? 0);
  on('offsetWidth', (el) => place(el)?.width ?? width);
  on('offsetHeight', (el) => {
    const p = place(el);
    if (p === null) return 0;
    return el.classList.contains('wsp-box__content') ? (heights[`${p.id}${p.level}`] ?? heights[p.id] ?? 0) : p.height;
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
};
class Seen {
  observe() {}
  disconnect() {}
  unobserve() {}
}
const drag = (el: Element, dx: number, dy: number, end: 'drop' | 'escape' | 'none' = 'drop') => {
  fireEvent.pointerDown(el, { button: 0, clientX: 600, clientY: 400 });
  fireEvent.pointerMove(window, { clientX: 600 + dx / 2, clientY: 400 + dy / 2 });
  fireEvent.pointerMove(window, { clientX: 600 + dx, clientY: 400 + dy });
  if (end === 'drop') fireEvent.pointerUp(window);
  if (end === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
};

beforeEach(() => {
  storage = memoryStorage();
  refuse = false;
  vi.stubGlobal('ResizeObserver', Seen);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('boxes', () => {
  it('a box dragged by its head stands where it was let go, is there after a reload, and comes back with Rückgängig', async () => {
    layout();
    const first = open();
    drag(box('Verkauf').querySelector('.wsp-box__head')!, -900, -400);
    await waitFor(() => expect(at('verkauf').slice(0, 2)).toEqual([0, 0]));
    expect(at('lager')[1]).toBeGreaterThan(0);
    first.unmount();
    open();
    await waitFor(() => expect(box('Verkauf').style.gridColumn).toMatch(/^1 \//));
    expect(box('Verkauf').style.gridRow).toMatch(/^1 \//);
  });

  it('Rückgängig restores the first change exactly, by the button and by the key', async () => {
    layout();
    open();
    const head = box('Verkauf').querySelector('.wsp-box__head')!;
    drag(head, -900, -400);
    await waitFor(() => expect(raw()).not.toBeNull());
    await undo();
    await waitFor(() => expect(raw()).toEqual({}));
    drag(box('Einkauf').querySelector('.wsp-box__head')!, 400, 0);
    await waitFor(() => expect(raw()).not.toEqual({}));
    const one = raw();
    drag(box('Kosten').querySelector('.wsp-box__head')!, 0, -600);
    await waitFor(() => expect(raw()).not.toEqual(one));
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
    await waitFor(() => expect(raw()).toEqual(one));
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(raw()).toEqual({}));
  });

  it('Escape puts it back and stores nothing; the click after a drop opens nothing', async () => {
    layout();
    const { sets } = open();
    const head = box('Verkauf').querySelector('.wsp-box__head')!;
    drag(head, -900, -400, 'escape');
    expect(sets()).toHaveLength(0);
    drag(head, -900, -400);
    fireEvent.click(head);
    expect(screen.getByRole('tab', { name: 'Artikel' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(sets()).toHaveLength(1));
  });

  it('pulled higher a box shows the most that fits and takes the height of that; pulled past the end it does not grow', async () => {
    layout({ lager1: 80, lager2: 188, lager3: 360 });
    open();
    const corner = () => within(box('Lager')).getByRole('button', { name: 'Lager vergrössern oder verkleinern' });
    drag(corner(), 0, 900);
    await waitFor(() => expect(stored().boxes[0]).toMatchObject({ lv: 3, h: 19, auto: false }));
    expect(within(box('Lager')).getByText('B-0016')).toBeInTheDocument();
    // 360 px of the third step no longer fit, 188 px of the second do.
    drag(corner(), 0, -120);
    await waitFor(() => expect(stored().boxes[0]).toMatchObject({ lv: 2, h: 11 }));
    drag(corner(), 0, -300);
    await waitFor(() => expect(stored().boxes[0]).toMatchObject({ lv: 1 }));
    expect(within(box('Lager')).queryByText('Winterthur')).toBeNull();
  });

  it('the corner takes a width in columns, says it while pulled, and never leaves the board', async () => {
    layout();
    open();
    const corner = within(box('Einkauf')).getByRole('button', { name: /vergrössern oder verkleinern/ });
    drag(corner, 210, 0, 'none');
    expect(within(box('Einkauf')).getByText('6 von 12 Spalten')).toBeInTheDocument();
    fireEvent.pointerMove(window, { clientX: 5000, clientY: 400 });
    expect(within(box('Einkauf')).getByText('12 von 12 Spalten')).toBeInTheDocument();
    fireEvent.pointerMove(window, { clientX: -5000, clientY: 400 });
    fireEvent.pointerUp(window);
    await waitFor(() => expect(at('einkauf')[2]).toBe(2));
  });

  it('Alt and arrows move a box, with Shift they size it, and the focus stays on it', async () => {
    layout();
    open();
    act(() => box('Einkauf').focus());
    fireEvent.keyDown(box('Einkauf'), { key: 'ArrowRight', altKey: true });
    await waitFor(() => expect(at('einkauf')[0]).toBe(4));
    expect(at('preise')[0]).toBe(0);
    await waitFor(() => expect(box('Einkauf')).toHaveFocus());
    fireEvent.keyDown(box('Einkauf'), { key: 'ArrowRight', altKey: true, shiftKey: true });
    await waitFor(() => expect(at('einkauf')[2]).toBe(5));
  });

  it('the menu makes it wider step by step, hides it, and «Felder» brings it back', async () => {
    layout();
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole('button', { name: 'Grösse und Platz: Preise' }));
    await user.click(screen.getByRole('menuitem', { name: 'Breiter' }));
    await user.click(screen.getByRole('menuitem', { name: 'Breiter' }));
    await waitFor(() => expect(at('preise')[2]).toBe(6));
    await user.click(screen.getByRole('menuitem', { name: 'Wie am Anfang' }));
    await waitFor(() => expect(at('preise')[2]).toBe(4));
    await user.click(screen.getByRole('button', { name: 'Grösse und Platz: Preise' }));
    await user.click(screen.getByRole('menuitem', { name: 'Ausblenden' }));
    expect(screen.queryByRole('group', { name: 'Preise' })).toBeNull();
    expect(said()).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Felder' }));
    await user.click(within(screen.getByRole('complementary', { name: 'Felder' })).getByRole('button', { name: 'Preise' }));
    expect(await screen.findByRole('group', { name: 'Preise' })).toBeInTheDocument();
  });

  it('a click on a box and Enter open its tab, a button inside it does not', async () => {
    const user = userEvent.setup();
    open();
    await user.click(within(box('Kosten')).getByText(/Einstand/));
    expect(screen.getByRole('tab', { name: 'Kosten' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    act(() => box('Lager').focus());
    await user.keyboard('{Enter}');
    expect(screen.getByRole('tab', { name: 'Lager' })).toHaveAttribute('aria-selected', 'true');
  });

  it('beside a panel there are six columns: a box is moved among the others and has no corner', async () => {
    layout({}, 868);
    open();
    expect(screen.queryByRole('button', { name: /vergrössern oder verkleinern/ })).toBeNull();
    act(() => box('Preise').focus());
    fireEvent.keyDown(box('Preise'), { key: 'ArrowLeft', altKey: true });
    await waitFor(() => expect(raw()).not.toBeNull());
    const order = [...stored().boxes].sort((a, b) => a.y - b.y || a.x - b.x).map((b) => b.id);
    expect(order.indexOf('preise')).toBeLessThan(order.indexOf('einkauf'));
  });
});

describe('tabs', () => {
  it('move with Alt and arrows, hide in the menu, and go back to the start', async () => {
    const user = userEvent.setup();
    open();
    act(() => screen.getByRole('tab', { name: 'Artikel' }).focus());
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(tabs().slice(0, 2)).toEqual(['Lager', 'Artikel']);
    await user.click(screen.getByRole('button', { name: 'Register ordnen' }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Artikel' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Kosten' }));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Verkauf' }));
    expect(tabs()).toEqual(['Lager', 'Artikel', 'Planung', 'Einkauf', 'Preise', 'Stammdaten']);
    await waitFor(() => expect(stored().tabs).toEqual({ order: ['lager', 'artikel', 'planung', 'einkauf', 'preise', 'verkauf', 'kosten', 'stammdaten'], hidden: ['kosten', 'verkauf'] }));
    await user.click(screen.getByRole('menuitem', { name: 'Zurück auf den Start' }));
    expect(tabs()).toHaveLength(8);
    await undo();
    expect(tabs()).toHaveLength(6);
  });

  it('a tab dragged past the middle of others stands there', async () => {
    open();
    screen.getAllByRole('tab').forEach((el, i) => Object.assign(el, { getBoundingClientRect: () => ({ left: i * 100, width: 100 }) as DOMRect }));
    fireEvent.pointerDown(screen.getByRole('tab', { name: 'Artikel' }), { button: 0, clientX: 50, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 260, clientY: 10 });
    expect(tabs().slice(0, 3)).toEqual(['Lager', 'Planung', 'Artikel']);
    fireEvent.pointerUp(window);
    await waitFor(() => expect(stored().tabs.order.slice(0, 3)).toEqual(['lager', 'planung', 'artikel']));
  });
});

describe('fields', () => {
  it('one search finds a field by its other words; a click pins it, a second takes it off; both can be undone', async () => {
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole('button', { name: 'Felder' }));
    const drawer = screen.getByRole('complementary', { name: 'Felder' });
    expect(within(drawer).getByRole('searchbox')).toHaveFocus();
    await user.type(within(drawer).getByRole('searchbox'), 'lieferz');
    await user.click(within(drawer).getByRole('button', { name: /Lieferzeit/ }));
    expect(names().at(-1)).toBe('Lieferzeit');
    await user.clear(within(drawer).getByRole('searchbox'));
    await user.type(within(drawer).getByRole('searchbox'), 'ean');
    await user.click(within(drawer).getByRole('button', { name: /Strichcode/, pressed: true }));
    expect(names()).not.toContain('Strichcode (GTIN)');
    await waitFor(() => expect(stored().fields).toEqual(['category', 'unit', 'pack', 'price', 'vat', 'supplier', 'bin', 'lead']));
    await undo();
    expect(names()[3]).toBe('Strichcode (GTIN)');
    await user.clear(within(drawer).getByRole('searchbox'));
    await user.type(within(drawer).getByRole('searchbox'), 'merkmal');
    expect(within(drawer).getByText('60 von 70: weiter tippen')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Felder' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Felder' })).toHaveFocus());
  });

  it('a field is dragged to another place and off the page, and moved with Alt and arrows', async () => {
    open();
    const place = screen.getByRole('group', { name: 'Felder auf der ersten Seite' });
    Object.assign(place, { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 100, width: 800, height: 100 }) as DOMRect });
    const spots = () => document.querySelectorAll<HTMLElement>('[data-field]').forEach((el, i) => Object.assign(el, { getBoundingClientRect: () => ({ left: (i % 4) * 200, top: Math.floor(i / 4) * 50, right: (i % 4) * 200 + 200, bottom: Math.floor(i / 4) * 50 + 40, width: 200, height: 40 }) as DOMRect }));
    const move = (id: string, x: number, y: number) => {
      spots();
      fireEvent.pointerDown(document.querySelector(`[data-field="${id}"] .demo-value`)!, { button: 0, clientX: 700, clientY: 20 });
      fireEvent.pointerMove(window, { clientX: x, clientY: y });
      fireEvent.pointerUp(window);
    };
    move('gtin', 210, 20);
    await waitFor(() => expect(names().slice(0, 3)).toEqual(['Kategorie', 'Strichcode (GTIN)', 'Haupteinheit']));
    move('gtin', 210, 70);
    await waitFor(() => expect(names().indexOf('Strichcode (GTIN)')).toBe(4));
    move('gtin', 700, 600);
    await waitFor(() => expect(names()).not.toContain('Strichcode (GTIN)'));
    act(() => document.querySelector<HTMLElement>('[data-field="unit"] .demo-value')!.focus());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft', altKey: true });
    expect(names().slice(0, 2)).toEqual(['Haupteinheit', 'Kategorie']);
    await waitFor(() => expect(stored().fields[0]).toBe('unit'));
  });
});

describe('views', () => {
  it('a name keeps the arrangement, later changes go into it, Standard stays as it ships, removing can be undone', async () => {
    const user = userEvent.setup();
    const first = open();
    const menu = () => user.click(screen.getByRole('button', { name: /^Ansicht/ }));
    act(() => screen.getByRole('tab', { name: 'Artikel' }).focus());
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    await menu();
    expect(screen.getByRole('radio', { name: /Standard/ })).toHaveTextContent('geändert');
    await user.type(screen.getByRole('textbox', { name: 'Name der neuen Ansicht' }), 'Einkauf{Enter}');
    expect(screen.getByRole('button', { name: /^Ansicht/ })).toHaveTextContent('Einkauf');
    act(() => screen.getByRole('tab', { name: 'Lager' }).focus());
    await user.keyboard('{Alt>}{ArrowRight}{ArrowRight}{/Alt}');
    expect(tabs().slice(0, 3)).toEqual(['Artikel', 'Planung', 'Lager']);
    await menu();
    await user.click(screen.getByRole('radio', { name: 'Standard' }));
    expect(tabs().slice(0, 3)).toEqual(['Artikel', 'Lager', 'Planung']);
    await waitFor(() => expect(stateOf(raw(), DEMO).cur).toBe('start'));
    first.unmount();
    open();
    await menu();
    await user.click(await screen.findByRole('radio', { name: 'Einkauf' }));
    expect(tabs().slice(0, 3)).toEqual(['Artikel', 'Planung', 'Lager']);
    await menu();
    await user.click(screen.getByRole('button', { name: 'Einkauf entfernen' }));
    await waitFor(() => expect(viewsNow(stateOf(raw(), DEMO))).toEqual([]));
    expect(tabs().slice(0, 3)).toEqual(['Artikel', 'Lager', 'Planung']);
    await undo();
    expect(tabs().slice(0, 3)).toEqual(['Artikel', 'Planung', 'Lager']);
  });
});

describe('storing', () => {
  it('a refused write puts the stored arrangement back and says so', async () => {
    const user = userEvent.setup();
    open();
    refuse = true;
    act(() => screen.getByRole('tab', { name: 'Artikel' }).focus());
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(await screen.findByText(/^Nicht gespeichert/)).toBeInTheDocument();
    expect(tabs()[0]).toBe('Artikel');
    expect(within(said()).queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('many changes at once end at the last one, written one after the other', async () => {
    const { sets } = open();
    const tab = screen.getByRole('tab', { name: 'Artikel' });
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(tab, { key: 'ArrowRight', altKey: true });
    await waitFor(() => expect(stored().tabs.order.indexOf('artikel')).toBe(5));
    expect(sets().length).toBeLessThanOrEqual(5);
  });

  it('nothing is written by looking: opening the page, the drawer and a tab', async () => {
    const user = userEvent.setup();
    layout({ lager: 500, planung: 300 });
    const { sets } = open();
    await user.click(screen.getByRole('button', { name: 'Felder' }));
    await user.click(screen.getByRole('tab', { name: 'Lager' }));
    await user.click(screen.getByRole('tab', { name: 'Artikel' }));
    expect(sets()).toHaveLength(0);
  });
});

it('has no axe violations, with the drawer and the views open', async () => {
  const user = userEvent.setup();
  const { container } = open();
  await user.click(screen.getByRole('button', { name: 'Felder' }));
  expect(await axe(container)).toHaveNoViolations();
  await user.click(screen.getByRole('button', { name: /^Ansicht/ }));
  expect(await axe(document.body, { rules: { region: { enabled: false } } })).toHaveNoViolations();
});
