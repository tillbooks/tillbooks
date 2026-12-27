/**
 * start-1: THE MENU SHOWS ONLY WHAT A PERSON CAN OPEN. The rail, the folded rail, the Favoriten, the editor and the
 * area page, inside the one CapabilitiesProvider the Shell mounts, against a fake engine that answers `whoami` as the
 * real one does (`test/access/whoami-menu.test.mjs`) and refuses `settings_list` to a clerk.
 * SYNTHETIC BY CONSTRUCTION.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';

import { CATALOG, type Messages } from '../i18n';
import { ALLOW_ALL, useCapabilities } from '../lib/capabilities';
import { GATED_PAGES, lockedPagesOf, pageOpensWith } from '../lib/page-access';
import { resetPrefsModuleForTests, type PrefValue } from '../lib/prefs';
import { reloadSettingsCatalog } from '../lib/settings-index';
import { GroupOverview } from '../surfaces/GroupOverview';
import { FavouritesRail } from './FavouritesRail';
import { IconRail } from './IconRail';
import { MenuEditHeadButton, MenuSection } from './NavTree';
import { readSeenMenu, rememberMenu } from './menu-access';
import { SURFACE_CATALOG, surfaceByNavId } from './nav';
import { resetNavPrefsForTests } from './nav-prefs';
import { fakePrefsEngine, renderWithRail, showEveryArea, type FakePrefsEngine } from './rail-test-kit';
import { useWorkspace } from './workspace';

const WS = 'ws_a';
/** The clerk of the brief: her hours and her expenses. */
const CLERK = ['time.read', 'time.write', 'hr.read', 'spesen.submit'];
const CLERK_BOOK = { areas: ['projekte', 'personal'] };
/** Every right some page needs: an owner. */
const OWNER = [...new Set(['read_books', 'read_master_data', 'read_sales', 'post', 'read_vat', 'read_members', 'export', 'manage_settings', 'manage_agent_dial', 'manage_import', 'manage_data_export', 'read_automations', 'mail.read', 'deals.read', 'landscape.read', 'cash.read', 'egress.read', 'diagnostics.read', 'hr.read', 'reports.read', 'tasks.read', 'time.read', 'voice.read', 'review'])];

/** What a second person changes elsewhere: the test reaches the provider's refresh and the workspace through it. */
let caps: ReturnType<typeof useCapabilities> = ALLOW_ALL;
let setWorkspaceId: (id: string | null) => void = () => undefined;
function Reach() {
  caps = useCapabilities();
  setWorkspaceId = useWorkspace().setWorkspaceId;
  return null;
}

const RAIL = (
  <>
    <Reach />
    <nav aria-label="Hauptnavigation">
      <MenuEditHeadButton />
      <FavouritesRail />
      <MenuSection />
    </nav>
  </>
);

function label(navId: string): string {
  let node: unknown = CATALOG['de-CH'] as Messages;
  for (const part of surfaceByNavId(navId)!.labelKey.split('.')) node = (node as Record<string, unknown>)[part];
  return node as string;
}

const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const rowsNow = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-tree-key]')].map((el) => el.dataset.treeKey!);
const favsNow = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-fav-navid]')].map((el) => el.dataset.favNavid!);
const everyGroupOpen = async (): Promise<void> => {
  for (const row of [...document.querySelectorAll<HTMLElement>('[role="treeitem"][aria-expanded="false"]')]) await userEvent.click(row);
  await settle();
};

function clerkEngine(book: Parameters<FakePrefsEngine['setCapabilities']>[1] = CLERK_BOOK): FakePrefsEngine {
  const engine = fakePrefsEngine();
  engine.setCapabilities(CLERK, book);
  engine.refuseSettings();
  return engine;
}

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('the page table', () => {
  it('names every page of the catalogue, and only them', () => {
    for (const surface of SURFACE_CATALOG) {
      expect(GATED_PAGES.has(surface.navId) || pageOpensWith(surface.navId, new Set()), surface.navId).toBe(true);
    }
    for (const navId of GATED_PAGES) expect(surfaceByNavId(navId), navId).toBeDefined();
  });

  it('a way needs each of its rights, and any one way is enough', () => {
    expect(pageOpensWith('bank-inbox', new Set(['read_master_data']))).toBe(false);
    expect(pageOpensWith('bank-inbox', new Set(['read_sales']))).toBe(false);
    expect(pageOpensWith('bank-inbox', new Set(['read_master_data', 'read_sales']))).toBe(true);
    expect(pageOpensWith('export', new Set(['export']))).toBe(false);
    expect(pageOpensWith('export', new Set(['read_books', 'read_vat']))).toBe(false);
    expect(pageOpensWith('export', new Set(['export', 'read_vat']))).toBe(true);
    expect(pageOpensWith('export', new Set(['export', 'read_books']))).toBe(true);
  });

  it('an owner is locked out of nothing', () => {
    expect([...lockedPagesOf(OWNER)]).toEqual([]);
  });
});

describe('the menu of a clerk with time and expenses', () => {
  it('shows her pages and the book areas she cannot read from the settings, and no group without a page', async () => {
    renderWithRail(RAIL, { engine: clerkEngine() });
    await waitFor(() => expect(rowsNow()).toContain('group:projects'));
    await everyGroupOpen();
    const rows = rowsNow();
    expect(rows).toEqual(expect.arrayContaining(['overview', 'attention', 'time', 'personal']));
    for (const gone of ['group:bank', 'group:sales', 'group:purchasing', 'group:accounting', 'group:master-data', 'projects', 'bank-inbox', 'contacts']) {
      expect(rows, gone).not.toContain(gone);
    }
    expect(document.querySelector('[data-locked]')).toBeNull();
  });

  it('the folded rail holds the same pages', async () => {
    renderWithRail(<><Reach /><IconRail /></>, { engine: clerkEngine() });
    await screen.findByRole('button', { name: /^Projekte/ });
    for (const gone of [/^Bank/, /^Verkauf/, /^Einkauf/, /^Buchhaltung/, /^Stammdaten/]) expect(screen.queryByRole('button', { name: gone })).toBeNull();
  });

  it('a pinned page she cannot open is not shown, stays stored, and a move steps over it', async () => {
    const engine = clerkEngine();
    engine.put(WS, 'nav.favourites', [{ navId: 'time' }, { navId: 'journal', alias: 'Buch' }, { navId: 'personal' }] as unknown as PrefValue);
    renderWithRail(RAIL, { engine });
    await waitFor(() => expect(favsNow()).toEqual(['time', 'personal']));
    const row = document.querySelector<HTMLElement>('[data-fav-navid="personal"] a')!;
    row.focus();
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await settle();
    expect(favsNow()).toEqual(['personal', 'time']);
    expect((engine.get(WS, 'nav.favourites') as unknown as { navId: string; alias?: string }[]).map((f) => [f.navId, f.alias])).toEqual([
      ['personal', undefined],
      ['journal', 'Buch'],
      ['time', undefined],
    ]);
    engine.setCapabilities([...CLERK, 'read_books'], CLERK_BOOK);
    act(() => caps.refresh());
    await waitFor(() => expect(favsNow()).toEqual(['personal', 'journal', 'time']));
    expect(within(document.querySelector<HTMLElement>('[data-fav-navid="journal"]')!).getByText('Buch')).toBeInTheDocument();
  });

  it('Menü anpassen never offers a page she cannot open, in either mode', async () => {
    for (const lockedPages of [undefined, 'show'] as const) {
      const engine = clerkEngine({ ...CLERK_BOOK, ...(lockedPages === undefined ? {} : { lockedPages }) });
      const view = renderWithRail(RAIL, { engine });
      await waitFor(() => expect(rowsNow()).toContain('group:projects'));
      await userEvent.click(screen.getByRole('button', { name: 'Menü bearbeiten' }));
      await settle();
      const region = screen.getByRole('region', { name: 'Menü anpassen' });
      expect(within(region).getByRole('checkbox', { name: `${label('time')} im Menü zeigen` })).toBeInTheDocument();
      for (const navId of ['journal', 'bank-inbox', 'contacts', 'documents']) {
        expect(within(region).queryByRole('checkbox', { name: `${label(navId)} im Menü zeigen` }), navId).toBeNull();
      }
      for (const add of within(region).queryAllByRole('button', { name: /hinzufügen/ })) {
        await userEvent.click(add);
        const card = document.querySelector<HTMLElement>('.rail-edit-add-pop');
        if (card !== null) {
          for (const navId of ['journal', 'bank-inbox', 'contacts', 'documents']) expect(within(card).queryByText(label(navId)), navId).toBeNull();
          await userEvent.keyboard('{Escape}');
        }
      }
      view.unmount();
      resetNavPrefsForTests();
      resetPrefsModuleForTests();
    }
  });
});

describe('access.menu_by_role = padlock', () => {
  it('keeps the pages with a padlock a reader hears', async () => {
    renderWithRail(RAIL, { engine: clerkEngine({ ...CLERK_BOOK, lockedPages: 'show' }) });
    await waitFor(() => expect(rowsNow()).toContain('group:bank'));
    await everyGroupOpen();
    const journal = document.querySelector<HTMLElement>('[data-tree-key="journal"]')!;
    expect(journal.querySelector('[data-locked]')).not.toBeNull();
    expect(journal).toHaveAttribute('aria-description', 'Kein Zugriff');
    expect(journal).toHaveAttribute('href', '/journal');
    expect(document.querySelector('[data-tree-key="time"] [data-locked]')).toBeNull();
  });
});

describe('the menu follows the setting while the Studio is open', () => {
  it('a switch in Zugriff changes the menu with the settings, whatever the older answer about the person says', async () => {
    const engine = fakePrefsEngine();
    engine.setCapabilities(CLERK, CLERK_BOOK);
    showEveryArea(engine, WS);
    engine.putSetting(WS, 'access.menu_by_role', 'hide');
    renderWithRail(RAIL, { engine });
    await waitFor(() => expect(rowsNow()).toContain('group:projects'));
    await settle();
    expect(rowsNow()).not.toContain('group:bank');
    engine.putSetting(WS, 'access.menu_by_role', 'padlock');
    act(() => reloadSettingsCatalog());
    await waitFor(() => expect(rowsNow()).toContain('group:bank'));
    expect(document.querySelector('[data-locked]')).not.toBeNull();
    engine.putSetting(WS, 'access.menu_by_role', 'hide');
    act(() => reloadSettingsCatalog());
    await waitFor(() => expect(rowsNow()).not.toContain('group:bank'));
  });
});

describe('a folded group counts only pages the person finds in it', () => {
  it('what waits on a page she cannot open is left out', async () => {
    const engine = clerkEngine();
    engine.putRoutes([{ route: '/projects', count: 5 }, { route: '/time', count: 2 }]);
    renderWithRail(RAIL, { engine });
    await waitFor(() => expect(document.querySelector('[data-tree-key="group:projects"] .rail-count__figure')).not.toBeNull());
    await settle();
    expect(document.querySelector('[data-tree-key="group:projects"] .rail-count__figure')!.textContent).toBe('2');
  });
});

describe('the menu follows the rights', () => {
  it('an owner sees exactly the menu a tree without rights shows', async () => {
    const plain = fakePrefsEngine();
    showEveryArea(plain, WS);
    const first = renderWithRail(RAIL, { engine: plain });
    await waitFor(() => expect(rowsNow().length).toBeGreaterThan(5));
    await everyGroupOpen();
    const today = rowsNow();
    first.unmount();
    resetNavPrefsForTests();
    const owner = fakePrefsEngine();
    showEveryArea(owner, WS);
    owner.setCapabilities(OWNER);
    renderWithRail(RAIL, { engine: owner });
    await waitFor(() => expect(rowsNow().length).toBeGreaterThan(5));
    await everyGroupOpen();
    expect(rowsNow()).toEqual(today);
  });

  it('a role given and a company switched arrive without a reload', async () => {
    const engine = clerkEngine();
    const byBook: Record<string, readonly string[]> = { ws_a: CLERK, ws_b: [...CLERK, 'read_books'] };
    const transport: FakePrefsEngine['transport'] = async (action, input) => {
      if (action === 'whoami') engine.setCapabilities(byBook[String(input.workspaceId)]!, CLERK_BOOK);
      return engine.transport(action, input);
    };
    renderWithRail(RAIL, { engine: { ...engine, transport } });
    await waitFor(() => expect(rowsNow()).toContain('group:projects'));
    expect(rowsNow()).not.toContain('group:accounting');
    act(() => setWorkspaceId('ws_b'));
    await waitFor(() => expect(rowsNow()).toContain('group:accounting'));
    act(() => setWorkspaceId('ws_a'));
    await waitFor(() => expect(rowsNow()).not.toContain('group:accounting'));
    byBook.ws_a = [...CLERK, 'read_sales'];
    act(() => caps.refresh());
    await waitFor(() => expect(rowsNow()).toContain('group:sales'));
  });
});

describe('no page flashes', () => {
  /** A `whoami` that never answers. */
  const waiting = (engine: FakePrefsEngine): FakePrefsEngine => ({
    ...engine,
    transport: (action, input) => (action === 'whoami' ? new Promise(() => undefined) : engine.transport(action, input)),
  });

  it('with nothing remembered only the pages open to everyone stand', async () => {
    renderWithRail(RAIL, { engine: waiting(clerkEngine()) });
    await settle();
    expect(rowsNow()).toEqual(expect.arrayContaining(['overview', 'attention']));
    expect(rowsNow().filter((key) => key.startsWith('group:'))).toEqual([]);
  });

  it('what this company showed last stands at once; another company does not borrow it', async () => {
    rememberMenu(WS, { rights: CLERK, areas: CLERK_BOOK.areas });
    renderWithRail(RAIL, { engine: waiting(clerkEngine()) });
    expect(rowsNow()).toContain('group:projects');
    expect(rowsNow()).not.toContain('group:bank');
    act(() => setWorkspaceId('ws_b'));
    await settle();
    expect(rowsNow()).not.toContain('group:projects');
  });

  it('an answer is remembered, and a malformed memory reads as none', async () => {
    renderWithRail(RAIL, { engine: clerkEngine() });
    await waitFor(() => expect(readSeenMenu(WS)).toEqual({ who: 'person_a', rights: CLERK, areas: ['personal', 'projekte'] }));
    window.localStorage.setItem('till-menu-seen', '{"ws_a":{"rights":"all"}}');
    expect(readSeenMenu(WS)).toBeNull();
    window.localStorage.setItem('till-menu-seen', 'x');
    expect(readSeenMenu(WS)).toBeNull();
  });
});

describe('what is remembered', () => {
  const waiting = (engine: FakePrefsEngine, held: string): FakePrefsEngine => ({
    ...engine,
    transport: (action, input) => (action === held ? new Promise(() => undefined) : engine.transport(action, input)),
  });

  it('the padlocks too: a book that shows them shows them at once on the next load', async () => {
    const first = renderWithRail(RAIL, { engine: clerkEngine({ ...CLERK_BOOK, lockedPages: 'show' }) });
    await waitFor(() => expect(readSeenMenu(WS)?.lockedPages).toBe('show'));
    first.unmount();
    resetNavPrefsForTests();
    renderWithRail(RAIL, { engine: waiting(clerkEngine(), 'whoami') });
    expect(rowsNow()).toContain('group:bank');
    await settle();
  });

  it('an answer without areas keeps the remembered ones only until the settings answer or refuse', async () => {
    const rights = [...CLERK, 'read_books'];
    // The settings refuse: nobody names an area, so the menu is the default one, not the one of last time.
    rememberMenu(WS, { who: 'person_a', rights, areas: ['projekte'] });
    const refused = fakePrefsEngine();
    refused.setCapabilities(rights);
    refused.refuseSettings();
    const first = renderWithRail(RAIL, { engine: refused });
    await waitFor(() => expect(rowsNow()).not.toContain('group:projects'));
    first.unmount();
    resetNavPrefsForTests();
    // The settings are still on their way: the menu of last time stands, and theirs replaces it.
    rememberMenu(WS, { who: 'person_a', rights, areas: ['projekte'] });
    const engine = fakePrefsEngine();
    engine.setCapabilities(rights);
    engine.putSetting(WS, 'areas.projekte', false);
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    renderWithRail(RAIL, { engine: { ...engine, transport: async (a, i) => { if (a === 'settings_list') await gate; return engine.transport(a, i); } } });
    await waitFor(() => expect(caps.status).toBe('ready'));
    await settle();
    expect(rowsNow()).toContain('group:projects');
    await act(async () => { answer(); await gate; });
    await waitFor(() => expect(rowsNow()).not.toContain('group:projects'));
  });

  it('a person who really has no area does not keep an old menu', async () => {
    rememberMenu(WS, { who: 'person_a', rights: CLERK, areas: ['projekte'] });
    renderWithRail(RAIL, { engine: waiting(clerkEngine({ areas: [] }), 'settings_list') });
    await waitFor(() => expect(caps.status).toBe('ready'));
    await settle();
    expect(rowsNow()).not.toContain('group:projects');
  });

  it('another person at this computer: the menus of the one before are forgotten in every company', async () => {
    rememberMenu(WS, { who: 'person_b', rights: OWNER, areas: ['projekte'] });
    rememberMenu('ws_b', { who: 'person_b', rights: OWNER, areas: ['kasse'] });
    renderWithRail(RAIL, { engine: clerkEngine() });
    await waitFor(() => expect(readSeenMenu(WS)?.who).toBe('person_a'));
    expect(readSeenMenu('ws_b')).toBeNull();
  });

  it('the areas of the person before do not fill in for an answer that names none', async () => {
    rememberMenu(WS, { who: 'person_b', rights: OWNER, areas: ['projekte'] });
    const engine = fakePrefsEngine();
    engine.setCapabilities([...CLERK, 'read_books']);
    renderWithRail(RAIL, { engine: waiting(engine, 'settings_list') });
    await waitFor(() => expect(caps.status).toBe('ready'));
    await settle();
    expect(rowsNow()).not.toContain('group:projects');
  });

  it('signed out (401) forgets it, a read that fails otherwise keeps it', async () => {
    const answering = (status: number): FakePrefsEngine => {
      const engine = clerkEngine();
      return { ...engine, transport: async (a, i) => (a === 'whoami' ? { status, body: { ok: false, error: 'invalid_input' } } : engine.transport(a, i)) };
    };
    rememberMenu(WS, { who: 'person_a', rights: CLERK, areas: ['projekte'] });
    const first = renderWithRail(RAIL, { engine: answering(500) });
    await waitFor(() => expect(caps.status).toBe('failed'));
    expect(readSeenMenu(WS)).not.toBeNull();
    first.unmount();
    resetNavPrefsForTests();
    renderWithRail(RAIL, { engine: answering(401) });
    await waitFor(() => expect(caps.status).toBe('failed'));
    expect(readSeenMenu(WS)).toBeNull();
  });
});

describe('the area page', () => {
  const AREA = (
    <Routes>
      <Route path="area/:groupId" element={<><Reach /><GroupOverview /></>} />
    </Routes>
  );
  const tiles = (): string[] => [...document.querySelectorAll<HTMLAnchorElement>('a.group-tile')].map((a) => a.getAttribute('href')!);

  it('has no tile for a page she cannot open', async () => {
    renderWithRail(AREA, { path: '/area/projects', engine: clerkEngine() });
    await waitFor(() => expect(tiles()).toEqual(['/time', '/personal']));
  });

  it('while the rights are on their way it shows quiet rows, never the padlock', async () => {
    const engine = clerkEngine();
    renderWithRail(AREA, { path: '/area/accounting', engine: { ...engine, transport: (a, i) => (a === 'whoami' ? new Promise(() => undefined) : engine.transport(a, i)) } });
    await settle();
    expect(document.querySelectorAll('.skeleton').length).toBeGreaterThan(0);
    expect(screen.queryByText('Dir fehlt das nötige Recht für diese Ansicht.')).toBeNull();
  });

  it('a direct link to an area without one of her pages shows the padlock page', async () => {
    renderWithRail(AREA, { path: '/area/accounting', engine: clerkEngine() });
    expect(await screen.findByText('Dir fehlt das nötige Recht für diese Ansicht.')).toBeInTheDocument();
    expect(tiles()).toEqual([]);
  });
});
