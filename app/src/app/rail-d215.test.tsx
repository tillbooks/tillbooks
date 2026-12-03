/**
 * D215 point 12 (owner, 20.11.2026, decided by the rules): the collapsed menu opened under a resting pointer.
 * Its footer folds into the pinned menu's one row (`nav.peek_footer`), a favourite never repeats a row the menu
 * already shows (`nav.favourite_repeats`), and a group opens in place, never as a flyout (`nav.peek_groups`).
 * One case per value, the default first. Every name here is invented.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../lib/client';
import { PrefsProvider, PrefsStore, resetPrefsModuleForTests, type PrefValue } from '../lib/prefs';
import { ThemeProvider } from './theme';
import { DensityProvider } from './density';
import { WorkspaceProvider } from './workspace';
import { IconRail } from './IconRail';
import { RailStateProvider, resetNavPrefsForTests } from './nav-prefs';
import { Shell } from './Shell';
import { Placeholder } from './Placeholder';
import { ROUTE_REGISTRY } from './nav';
import { fakePrefsEngine } from './rail-test-kit';
import workspacesFixture from '../surfaces/Setup/workspaces.fixture.json';

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

async function renderStrip(labels: boolean, prefs: Record<string, PrefValue> = {}) {
  const engine = fakePrefsEngine();
  // The Übersicht is the menu's own top row; the journal is not a row of its own (it sits in a group).
  engine.put('ws_a', 'nav.favourites', [{ navId: 'overview' }, { navId: 'journal' }]);
  for (const [key, value] of Object.entries(prefs)) engine.put('ws_a', key, value);
  const view = render(
    <I18nProvider>
      <TillClientProvider client={new TillClient(engine.transport)}>
        <WorkspaceProvider initialId="ws_a">
          <PrefsProvider>
            <MemoryRouter initialEntries={['/overview']}>
              <nav aria-label="Hauptnavigation">
                <RailStateProvider>
                  <IconRail labels={labels} />
                </RailStateProvider>
              </nav>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </TillClientProvider>
    </I18nProvider>,
  );
  await settle();
  await settle();
  return view;
}

const names = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map((el) => (el.getAttribute('aria-label') ?? '').split(',')[0]);

describe('D215: nav.favourite_repeats, a favourite never repeats a row the menu shows', () => {
  it('by default (hide) the Übersicht shows once, the other favourite stays, in both strip states alike', async () => {
    const open = await renderStrip(true);
    const favourites = open.container.querySelector('.rail-icons-group') as HTMLElement;
    expect(names(favourites, '.rail-icon-btn')).toEqual(['Journal']);
    expect(names(open.container, '.rail-icons .rail-icon-btn').filter((n) => n === 'Übersicht')).toHaveLength(1);
    // The row that stays is lit: the open page is still marked once.
    expect(open.container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    const rowsOpen = names(open.container, '.rail-icons .rail-icon-btn');
    open.unmount();
    resetPrefsModuleForTests();
    resetNavPrefsForTests();
    const closed = await renderStrip(false);
    expect(names(closed.container, '.rail-icons .rail-icon-btn')).toEqual(rowsOpen);
  });

  it('with show every favourite is listed, the repeat included', async () => {
    const view = await renderStrip(true, { 'nav.favourite_repeats': 'show' });
    const favourites = view.container.querySelector('.rail-icons-group') as HTMLElement;
    expect(names(favourites, '.rail-icon-btn')).toEqual(['Übersicht', 'Journal']);
  });
});

describe('D215: nav.peek_groups, a group of the opened menu opens in place', () => {
  const firstGroup = (root: ParentNode) => root.querySelector('.rail-icons > .rail-icon-entry .rail-icon-btn[aria-haspopup="true"]') as HTMLElement;

  it('by default (in_place) a click opens the group under its row and never a flyout; hovering does not open it', async () => {
    const view = await renderStrip(true);
    const group = firstGroup(view.container);
    const entry = group.closest('.rail-icon-entry') as HTMLElement;
    fireEvent.mouseEnter(entry);
    fireEvent.mouseMove(entry);
    expect(group).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(group);
    expect(group).toHaveAttribute('aria-expanded', 'true');
    const placed = entry.querySelector('.rail-inplace') as HTMLElement;
    expect(placed).not.toBeNull();
    expect(placed).toHaveAttribute('role', 'group');
    expect(within(placed).getAllByRole('button').length).toBeGreaterThan(1);
    expect(document.querySelector('.rail-flyout')).toBeNull();
    // A pointer passing another row leaves the opened group as it is.
    const link = view.container.querySelector('.rail-icons > .rail-icon-entry .rail-icon-btn:not([aria-haspopup])')?.closest('.rail-icon-entry') as HTMLElement;
    fireEvent.mouseMove(link);
    expect(group).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(group);
    expect(group).toHaveAttribute('aria-expanded', 'false');
  });

  it('with flyout the group keeps its list beside the menu', async () => {
    const view = await renderStrip(true, { 'nav.peek_groups': 'flyout' });
    const group = firstGroup(view.container);
    fireEvent.click(group);
    expect(document.querySelector('.rail-flyout')).not.toBeNull();
    expect(view.container.querySelector('.rail-inplace')).toBeNull();
  });

  it('the strip that is not opened keeps its flyouts', async () => {
    const view = await renderStrip(false);
    fireEvent.click(firstGroup(view.container));
    expect(document.querySelector('.rail-flyout')).not.toBeNull();
  });
});

describe('D215: nav.peek_footer, the opened menu folds its footer into one row', () => {
  const LIST: RestResponse = { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };

  async function renderShell(prefs: Record<string, PrefValue>) {
    const transport: Transport = async (action) => (action === 'list_workspaces' ? LIST : { status: 404, body: { ok: false, error: 'unknown_action' } });
    const store = new PrefsStore(null, null, { useCache: false });
    for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
    store.seed('nav.rail', { width: 240, collapsed: true });
    // D216 M1: these are the strip's own footer choices (`nav.peek_style = strip`); the default opens the pinned menu.
    if (prefs['nav.peek_style'] === undefined) store.seed('nav.peek_style', 'strip');
    render(
      <ThemeProvider initialTheme="light">
        <DensityProvider initialDensity="komfortabel">
          <TillClientProvider client={new TillClient(transport)}>
            <I18nProvider>
              <WorkspaceProvider initialId="ws_1">
                <PrefsProvider store={store}>
                  <MemoryRouter initialEntries={['/overview']}>
                    <Routes>
                      <Route path="/" element={<Shell />}>
                        {ROUTE_REGISTRY.map((item) => (
                          <Route key={item.path} path={item.path.replace(/^\//, '')} element={<Placeholder titleKey={item.labelKey} />} />
                        ))}
                      </Route>
                    </Routes>
                  </MemoryRouter>
                </PrefsProvider>
              </WorkspaceProvider>
            </I18nProvider>
          </TillClientProvider>
        </DensityProvider>
      </ThemeProvider>,
    );
    await settle();
    await settle();
  }

  /** A mouse resting on the collapsed strip: the Shell's peek after its delay. */
  async function peek() {
    const nav = document.getElementById('studio-rail') as HTMLElement;
    fireEvent.pointerEnter(nav, { pointerType: 'mouse' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(nav).toHaveClass('rail--peek');
    return nav;
  }

  it('by default (row) the opened strip shows the pinned menu\'s one-row footer with the gear', async () => {
    await renderShell({});
    const nav = document.getElementById('studio-rail') as HTMLElement;
    expect(nav.querySelector('.rail-footer')).toHaveClass('rail-footer--icon');
    await peek();
    const footer = nav.querySelector('.rail-footer') as HTMLElement;
    expect(footer).not.toHaveClass('rail-footer--icon');
    expect(within(footer).getByRole('button', { name: 'Einstellungen' })).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: 'Design wechseln' })).toBeInTheDocument();
  });

  it('with column the opened strip keeps its stacked icons', async () => {
    await renderShell({ 'nav.peek_footer': 'column' });
    const nav = await peek();
    expect(nav.querySelector('.rail-footer')).toHaveClass('rail-footer--icon');
  });
});
