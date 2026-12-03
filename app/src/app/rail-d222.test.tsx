/**
 * D222 (owner, 22.11.2026, round 2 of the menu run): the side bar with sections. An open group indents its pages
 * (`nav.group_cue`), each page shows the engine's count of what waits for it and a folded group the counts of its
 * pages (`nav.counts`, `nav.folded_count`), a favourite's count shows once, the Favoriten fold to a row of icons
 * (`nav.favourites_view`), the folded rail carries each icon's word, and a phone gets the bar at the bottom
 * (`nav.phone`). One case per value where it changes what shows, the default first. Every name here is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../lib/client';
import { PrefsProvider, resetPrefsModuleForTests, type PrefValue } from '../lib/prefs';
import { ThemeProvider } from './theme';
import { DensityProvider } from './density';
import { WorkspaceProvider } from './workspace';
import { resetNavPrefsForTests } from './nav-prefs';
import { Shell } from './Shell';
import { Placeholder } from './Placeholder';
import { ROUTE_REGISTRY } from './nav';
import { fakePrefsEngine } from './rail-test-kit';
import workspacesFixture from '../surfaces/Setup/workspaces.fixture.json';

/** What waits, per owning page, as `attention_summary.routes[]` answers it (the engine sums, never the Studio). */
const ROUTES = [
  { route: '/bank', count: 134 },
  { route: '/dunning', count: 4 },
];

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

async function renderShell(path: string, prefs: Record<string, PrefValue> = {}) {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries(prefs)) engine.put('ws_1', key, value);
  const prefsTransport = engine.transport;
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    if (action === 'list_workspaces') return { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };
    if (action === 'attention_summary') {
      return { status: 200, body: { ok: true, computedAt: '2026-11-22T10:00:00.000Z', visibleQueues: 3, total: 138, incomplete: false, queues: [], routes: ROUTES, top: [], failed: [] } };
    }
    if (action.startsWith('prefs_')) return prefsTransport(action, input);
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const view = render(
    <ThemeProvider initialTheme="light">
      <DensityProvider initialDensity="komfortabel">
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_1">
              <PrefsProvider>
                <MemoryRouter initialEntries={[path]}>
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
  return view;
}

const leaf = (root: ParentNode, navId: string) => root.querySelector(`.rail-tree [data-tree-navid="${navId}"]`) as HTMLElement | null;
const group = (root: ParentNode, navId: string) => root.querySelector(`.rail-tree .rail-group-row[data-tree-navid="${navId}"]`) as HTMLElement | null;

describe('D222: nav.group_cue, the pages of an open group show they belong to it', () => {
  it('indents them by default, and every shown version stays a value', async () => {
    const view = await renderShell('/bank');
    expect(view.container.querySelector('.rail-tree')?.getAttribute('data-group-cue')).toBe('indent');
    view.unmount();
    resetPrefsModuleForTests();
    resetNavPrefsForTests();
    for (const cue of ['line', 'tint', 'flush']) {
      const v = await renderShell('/bank', { 'nav.group_cue': cue });
      expect(v.container.querySelector('.rail-tree')?.getAttribute('data-group-cue')).toBe(cue);
      v.unmount();
      resetPrefsModuleForTests();
      resetNavPrefsForTests();
    }
  });
});

describe('D222: nav.counts, what waits for a page stands beside it', () => {
  it('by default (all) a page shows the engine count of its route, a folded group the counts of its pages', async () => {
    const view = await renderShell('/bank');
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count')?.textContent).toBe('134');
    // Verkauf is folded on the Bank page: Mahnwesen's 4 shows on the group's row, beside the chevron.
    const sales = group(view.container, 'sales');
    expect(sales?.getAttribute('aria-expanded')).toBe('false');
    expect(sales?.querySelector('.rail-count')?.textContent).toBe('4');
    // A page with nothing waiting shows nothing, never a zero.
    expect(leaf(view.container, 'umsatz')?.querySelector('.rail-count')).toBeNull();
  });

  it('pending_only and none leave every page row without a count', async () => {
    for (const counts of ['pending_only', 'none']) {
      const v = await renderShell('/bank', { 'nav.counts': counts });
      expect(v.container.querySelectorAll('.rail-tree .rail-count')).toHaveLength(0);
      v.unmount();
      resetPrefsModuleForTests();
      resetNavPrefsForTests();
    }
  });

  it('nav.folded_count = none keeps the page counts and drops the group sum', async () => {
    const view = await renderShell('/bank', { 'nav.folded_count': 'none' });
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count')?.textContent).toBe('134');
    expect(group(view.container, 'sales')?.querySelector('.rail-count')).toBeNull();
  });

  it('a favourite shows its count once: in the open Favoriten list, not again on its menu row', async () => {
    const view = await renderShell('/bank', { 'nav.favourites': [{ navId: 'bank-inbox' }] });
    const favRow = view.container.querySelector('.rail-fav-list [data-fav-navid="bank-inbox"]') as HTMLElement;
    expect(favRow.querySelector('.rail-count')?.textContent).toBe('134');
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count')).toBeNull();
  });
});

describe('D222: nav.favourites_view, the Favoriten section on top', () => {
  it('shows its title by default, and folded it becomes one row of icons named on hover', async () => {
    const pins = [{ navId: 'bank-inbox' }, { navId: 'journal' }];
    const open = await renderShell('/overview', { 'nav.favourites': pins });
    expect(open.container.querySelector('.rail-favourites .rail-section-toggle')?.textContent).toContain('Favoriten');
    expect(open.container.querySelector('.rail-fav-list')).not.toBeNull();
    expect(open.container.querySelector('.rail-fav-icons')).toBeNull();
    open.unmount();
    resetPrefsModuleForTests();
    resetNavPrefsForTests();
    const folded = await renderShell('/overview', { 'nav.favourites': pins, 'nav.sections': { favourites: true } });
    expect(folded.container.querySelector('.rail-fav-list')).toBeNull();
    const icons = [...folded.container.querySelectorAll('.rail-fav-icons .rail-fav-icon')].map((a) => a.getAttribute('aria-label'));
    expect(icons).toEqual(['Bankzeilen', 'Journal']);
  });

  it('list folds to its title only; icons shows the row while open', async () => {
    const pins = [{ navId: 'bank-inbox' }];
    const list = await renderShell('/overview', { 'nav.favourites': pins, 'nav.sections': { favourites: true }, 'nav.favourites_view': 'list' });
    expect(list.container.querySelector('.rail-fav-icons')).toBeNull();
    expect(list.container.querySelector('.rail-fav-list')).toBeNull();
    list.unmount();
    resetPrefsModuleForTests();
    resetNavPrefsForTests();
    const icons = await renderShell('/overview', { 'nav.favourites': pins, 'nav.favourites_view': 'icons' });
    expect(icons.container.querySelector('.rail-fav-icons .rail-fav-icon')).not.toBeNull();
    expect(icons.container.querySelector('.rail-fav-list')).toBeNull();
  });

  it('nav.section_headers = hidden keeps D210: no title, the list above a hairline', async () => {
    const view = await renderShell('/overview', { 'nav.favourites': [{ navId: 'bank-inbox' }], 'nav.section_headers': 'hidden' });
    expect(view.container.querySelector('.rail-favourites .rail-section-toggle')).toBeNull();
    expect(view.container.querySelector('.rail-fav-list')).not.toBeNull();
  });
});

describe('D222: the menu head carries its own view menu', () => {
  it('the icon in the head opens the menu settings and the way to change the order', async () => {
    const view = await renderShell('/overview');
    const trigger = view.container.querySelector('.rail-head .page-view__trigger') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute('aria-label')).toBe('Menü einstellen');
    // «Menü anpassen» left the footer for this menu.
    expect(view.container.querySelector('.rail-footer .rail-customise-entry')).toBeNull();
  });
});

describe('D222: nav.icon_words, the folded rail names its icons', () => {
  it('carries each menu icon\'s word under it by default, and none with off', async () => {
    const on = await renderShell('/overview', { 'nav.rail': { width: 240, collapsed: true } });
    expect(on.container.querySelector('.rail--words')).not.toBeNull();
    expect([...on.container.querySelectorAll('.rail-icon-word')].map((w) => w.textContent)).toContain('Pendenzen');
    on.unmount();
    resetPrefsModuleForTests();
    resetNavPrefsForTests();
    const off = await renderShell('/overview', { 'nav.rail': { width: 240, collapsed: true }, 'nav.icon_words': 'off' });
    expect(off.container.querySelector('.rail-icon-word')).toBeNull();
  });
});

/** A phone: below the 768px collapse width (jsdom has no matchMedia of its own). */
function phone() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 767px'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe('D222: nav.phone, the bar at the bottom of the phone', () => {
  it('by default shows Übersicht, Pendenzen and Bankzeilen with their counts, Suchen and Menü', async () => {
    phone();
    const view = await renderShell('/overview');
    const bar = view.container.querySelector('.phone-bar') as HTMLElement;
    expect(bar).not.toBeNull();
    expect([...bar.querySelectorAll('.phone-bar-word')].map((w) => w.textContent)).toEqual(['Übersicht', 'Pendenzen', 'Bankzeilen', 'Suchen', 'Menü']);
    expect(bar.querySelector('a[href="/bank"] .rail-count')?.textContent).toBe('134');
    expect(view.container.querySelector('.frame')?.classList.contains('frame--phone-bar')).toBe(true);
  });

  it('drawer keeps D89: no bar, the menu icon opens the drawer', async () => {
    phone();
    const view = await renderShell('/overview', { 'nav.phone': 'drawer' });
    expect(view.container.querySelector('.phone-bar')).toBeNull();
    expect(view.container.querySelector('.frame')?.classList.contains('frame--phone-bar')).toBe(false);
  });
});
