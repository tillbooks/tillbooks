/**
 * D222 (owner, 22.11.2026, round 2 of the menu run): the side bar with sections. An open group indents its pages
 * (`nav.group_cue`), each page shows the engine's count of what waits for it and a folded group the counts of its
 * pages (`nav.counts`, `nav.folded_count`), a favourite's count shows once, the Favoriten fold to a row of icons
 * (`nav.favourites_view`), the folded rail carries each icon's word, and a phone gets the bar at the bottom
 * (`nav.phone`). One case per value where it changes what shows, the default first. Every name here is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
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

/** D271: the engine's per-queue counts; the Bankzeilen count is the `bank_lines_waiting` queue's. */
const QUEUES = [
  { queueId: 'bank_lines_waiting', labelKey: 'attention.queue.bankLinesWaiting', area: 'bank', count: 134 },
  { queueId: 'dunning_due', labelKey: 'attention.queue.dunning', area: 'sales', count: 4 },
];

async function renderShell(path: string, prefs: Record<string, PrefValue> = {}, summary: { routes?: unknown[]; queues?: unknown[]; openTotal?: number; rights?: readonly string[]; asked?: string[] } = {}) {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries(prefs)) engine.put('ws_1', key, value);
  const prefsTransport = engine.transport;
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    summary.asked?.push(action);
    if (action === 'list_workspaces') return { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };
    if (action === 'attention_summary') {
      return { status: 200, body: { ok: true, computedAt: '2026-11-22T10:00:00.000Z', visibleQueues: 3, total: 138, incomplete: false, queues: summary.queues ?? QUEUES, routes: summary.routes ?? ROUTES, top: [], failed: [] } };
    }
    if (action === 'whoami' && summary.rights !== undefined) {
      return { status: 200, body: { ok: true, actor: 'person_a', provisioned: true, isMember: true, role: 'custom', capabilities: summary.rights, areas: ['projekte', 'personal'] } as unknown as RestResponse['body'] };
    }
    if (action === 'list_bank_inbox') {
      return { status: 200, body: { ok: true, lines: [], nextCursor: null, total: summary.openTotal ?? 0, summary: [] } as unknown as RestResponse['body'] };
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
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count__figure')?.textContent).toBe('134');
    // Verkauf is folded on the Bank page: Mahnwesen's 4 shows on the group's row, beside the chevron.
    const sales = group(view.container, 'sales');
    expect(sales?.getAttribute('aria-expanded')).toBe('false');
    // D276: the figure itself (its words ride along as its description; no tooltip in the menu since 21.12.2026).
    expect(sales?.querySelector('.rail-count__figure')?.textContent).toBe('4');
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
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count__figure')?.textContent).toBe('134');
    expect(group(view.container, 'sales')?.querySelector('.rail-count')).toBeNull();
  });

  it('nav.favourite_count_twice = off: a favourite shows its count once, in the open Favoriten list (D276 keeps D222 as a value)', async () => {
    const view = await renderShell('/bank', { 'nav.favourites': [{ navId: 'bank-inbox' }], 'nav.favourite_count_twice': 'off' });
    const favRow = view.container.querySelector('.rail-fav-list [data-fav-navid="bank-inbox"]') as HTMLElement;
    expect(favRow.querySelector('.rail-count__figure')?.textContent).toBe('134');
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
    expect(bar.querySelector('a[href="/bank"] .rail-count__figure')?.textContent).toBe('134');
    expect(view.container.querySelector('.frame')?.classList.contains('frame--phone-bar')).toBe(true);
  });

  it('start-1: a page this person cannot open gives its place to the next page of her menu', async () => {
    phone();
    const view = await renderShell('/overview', {}, { rights: ['time.read', 'hr.read'] });
    const words = () => [...view.container.querySelectorAll('.phone-bar-word')].map((w) => w.textContent);
    await waitFor(() => expect(words()).toEqual(['Übersicht', 'Pendenzen', 'Zeit', 'Suchen', 'Menü']));
    expect(view.container.querySelector('.phone-bar a[href="/bank"]')).toBeNull();
  });

  it('drawer keeps D89: no bar, the menu icon opens the drawer', async () => {
    phone();
    const view = await renderShell('/overview', { 'nav.phone': 'drawer' });
    expect(view.container.querySelector('.phone-bar')).toBeNull();
    expect(view.container.querySelector('.frame')?.classList.contains('frame--phone-bar')).toBe(false);
  });
});

describe('start-1: opening a page asks for the rights again when the answer is old', () => {
  it('after half a minute, not on every page', async () => {
    const asked: string[] = [];
    const view = await renderShell('/overview', {}, { rights: ['time.read', 'hr.read', 'read_books'], asked });
    const reads = () => asked.filter((a) => a === 'whoami').length;
    await waitFor(() => expect(leaf(view.container, 'attention')).not.toBeNull());
    expect(reads()).toBe(1);
    const open = async (navId: string) => {
      act(() => leaf(view.container, navId)!.click());
      await settle();
    };
    await open('attention');
    expect(reads()).toBe(1);
    const later = Date.now() + 31_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later);
    await open('overview');
    expect(reads()).toBe(2);
    await open('attention');
    expect(reads()).toBe(2);
    clock.mockRestore();
  });
});

describe('D271: the Bankzeilen count is the Bank page\'s first group, its words on hover', () => {
  it('needs_you (the default): the engine\'s waiting-lines queue, not the page\'s notes added, named on hover', async () => {
    // The page's route also carries 3 notes (a QR match, the autopilot's digest): they are not lines without an account.
    const view = await renderShell('/bank', {}, { routes: [{ route: '/bank', count: 137 }], queues: [{ queueId: 'bank_lines_waiting', count: 134 }, { queueId: 'qr_match', count: 3 }] });
    const count = leaf(view.container, 'bank-inbox')?.querySelector('.rail-count');
    expect(count?.querySelector('.rail-count__figure')?.textContent).toBe('134');
    expect(count?.getAttribute('aria-label')).toBe('134 Bankzeilen brauchen dich: ohne Konto, ohne Vorschlag');
  });

  it('needs_you with no waiting line shows no count, never a zero', async () => {
    const view = await renderShell('/bank', {}, { routes: [{ route: '/bank', count: 3 }], queues: [{ queueId: 'qr_match', count: 3 }] });
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count')).toBeNull();
  });

  it('open: every open bank line (the engine\'s open total), named on hover', async () => {
    const view = await renderShell('/bank', { 'nav.bank_count': 'open' }, { openTotal: 171 });
    const count = leaf(view.container, 'bank-inbox')?.querySelector('.rail-count');
    expect(count?.querySelector('.rail-count__figure')?.textContent).toBe('171');
    expect(count?.getAttribute('aria-label')).toBe('171 Bankzeilen offen');
  });

  it('another page keeps its plain count and words', async () => {
    const view = await renderShell('/bank', { 'nav.favourites': [{ navId: 'dunning' }] });
    const fav = view.container.querySelector('.rail-fav-list [data-fav-navid="dunning"] .rail-count');
    // D276: the figure names its page in words (this fixture's queues name no route, like an older engine).
    expect(fav?.getAttribute('aria-label')).toBe('4 warten bei Mahnwesen');
  });
});
