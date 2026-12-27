/**
 * D276 (owner's pick A «Gleiche Zahl, gleiche Worte», 16.12.2026): every menu figure says what it counts in words on
 * hover and focus and as its accessible name; a folded group's number is the sum of exactly the numbers its opened
 * rows show (one source, `pageCountOf`), its words name the parts; a favourite's figure also stands on its row in the
 * opened group (`nav.favourite_count_twice`, on by default; off is D222's once). Every name here is invented.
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
import { pageCountOf } from './chrome';
import { fakePrefsEngine } from './rail-test-kit';
import workspacesFixture from '../surfaces/Setup/workspaces.fixture.json';

/** What waits, per owning page, as `attention_summary.routes[]` answers it (the engine sums, never the Studio). */
const ROUTES = [
  { route: '/bank', count: 4 },
  { route: '/bank-accounts', count: 2 },
  { route: '/dunning', count: 1 },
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
  { queueId: 'bank_lines_waiting', labelKey: 'attention.queue.bankLinesWaiting', area: 'bank', route: '/bank', count: 4 },
  { queueId: 'bank_statement_gap', labelKey: 'attention.queue.bankStatementGap', area: 'bank', route: '/bank-accounts', count: 2 },
  { queueId: 'dunning_run', labelKey: 'attention.queue.dunningRun', area: 'sales', route: '/dunning', count: 1 },
];

async function renderShell(path: string, prefs: Record<string, PrefValue> = {}, summary: { routes?: unknown[]; queues?: unknown[]; openTotal?: number } = {}) {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries(prefs)) engine.put('ws_1', key, value);
  const prefsTransport = engine.transport;
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    if (action === 'list_workspaces') return { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };
    if (action === 'attention_summary') {
      return { status: 200, body: { ok: true, computedAt: '2026-11-22T10:00:00.000Z', visibleQueues: 3, total: 7, incomplete: false, queues: summary.queues ?? QUEUES, routes: summary.routes ?? ROUTES, top: [], failed: [] } };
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


const figureOf = (el: Element | null | undefined) => el?.querySelector('.rail-count__figure')?.textContent ?? null;

describe('D276: a folded group adds exactly the figures its open rows show, and says the parts', () => {
  it('folded «Bank 6» names its parts: 4 Bankzeilen brauchen dich, 2 Lücken in Bankkonten', async () => {
    const view = await renderShell('/overview');
    const bank = group(view.container, 'bank');
    expect(bank?.getAttribute('aria-expanded')).toBe('false');
    const count = bank?.querySelector('.rail-count');
    expect(figureOf(bank)).toBe('6');
    expect(count?.getAttribute('aria-label')).toBe('6 warten in Bank: 4 Bankzeilen brauchen dich, 2 Lücken in Bankkonten');
  });

  it('opened, the rows show 4 and 2, each with its words, and they add up to the folded 6', async () => {
    const view = await renderShell('/bank');
    expect(group(view.container, 'bank')?.getAttribute('aria-expanded')).toBe('true');
    const lines = leaf(view.container, 'bank-inbox')?.querySelector('.rail-count');
    const accounts = leaf(view.container, 'bank-accounts')?.querySelector('.rail-count');
    expect(figureOf(leaf(view.container, 'bank-inbox'))).toBe('4');
    expect(lines?.getAttribute('aria-label')).toBe('4 Bankzeilen brauchen dich: ohne Konto, ohne Vorschlag');
    expect(figureOf(leaf(view.container, 'bank-accounts'))).toBe('2');
    expect(accounts?.getAttribute('aria-label')).toBe('2 Lücken in Bankkonten: Kontoauszug fehlt');
    // An open group shows no sum of its own (D260: only what hidden pages lend it).
    expect(group(view.container, 'bank')?.querySelector('.rail-count')).toBeNull();
  });

  it('under nav.bank_count = open the folded sum takes the row\'s 17, never the engine route count', async () => {
    const view = await renderShell('/overview', { 'nav.bank_count': 'open' }, { openTotal: 17 });
    const bank = group(view.container, 'bank');
    expect(figureOf(bank)).toBe('19');
    expect(bank?.querySelector('.rail-count')?.getAttribute('aria-label')).toBe('19 warten in Bank: 17 Bankzeilen offen, 2 Lücken in Bankkonten');
  });

  it('the folded figure\'s words name the group, then one part a line, as its description and never a tooltip', async () => {
    const view = await renderShell('/overview');
    const count = group(view.container, 'bank')?.querySelector('.rail-count') as HTMLElement;
    // The calm menu (owner, 21.12.2026: "no tooltips in the menu"): no bubble in the rail, the words stay a hidden description.
    expect(count.querySelector('[role="tooltip"]')).toBeNull();
    const figure = count.querySelector('.rail-count__figure') as HTMLElement;
    const described = view.container.ownerDocument.getElementById(figure.getAttribute('aria-describedby') ?? '');
    expect(described?.hidden).toBe(true);
    const lines = [...(described?.querySelectorAll('.rail-count__line') ?? [])].map((l) => l.textContent);
    expect(lines).toEqual(['6 warten in Bank:', '4 Bankzeilen brauchen dich', '2 Lücken in Bankkonten']);
  });

  it('an older engine without a route per queue still names the page in words', async () => {
    const view = await renderShell('/bank', {}, { queues: [{ queueId: 'bank_lines_waiting', count: 4 }, { queueId: 'bank_statement_gap', count: 2 }] });
    expect(leaf(view.container, 'bank-accounts')?.querySelector('.rail-count')?.getAttribute('aria-label')).toBe('2 warten bei Bankkonten');
  });
});

describe('D276: nav.favourite_count_twice, a favourite\'s figure also on its row in the opened group', () => {
  it('on (the default): the 4 stands in Favoriten AND on Bankzeilen in the opened group', async () => {
    const view = await renderShell('/bank', { 'nav.favourites': [{ navId: 'bank-inbox' }] });
    const fav = view.container.querySelector('.rail-fav-list [data-fav-navid="bank-inbox"]');
    expect(figureOf(fav)).toBe('4');
    expect(figureOf(leaf(view.container, 'bank-inbox'))).toBe('4');
  });

  it('off: once, in Favoriten only (D222)', async () => {
    const view = await renderShell('/bank', { 'nav.favourites': [{ navId: 'bank-inbox' }], 'nav.favourite_count_twice': 'off' });
    const fav = view.container.querySelector('.rail-fav-list [data-fav-navid="bank-inbox"]');
    expect(figureOf(fav)).toBe('4');
    expect(leaf(view.container, 'bank-inbox')?.querySelector('.rail-count')).toBeNull();
  });
});

/** The figures inside a group's opened body, plus the open header's own (D260: what hidden pages lend it). */
function openedFigures(root: ParentNode, navId: string): number[] {
  const header = group(root, navId);
  const labelId = header?.getAttribute('aria-labelledby');
  const body = labelId ? root.querySelector(`.rail-tree [role="group"][aria-labelledby="${labelId}"]`) : null;
  const own = figureOf(header);
  return [...(body?.querySelectorAll('.rail-count__figure') ?? [])].map((f) => Number(f.textContent)).concat(own === null ? [] : [Number(own)]);
}

describe('D276 critic S3: under every setting the folded figure is the sum of exactly the figures the opened group shows', () => {
  const cases = (['on', 'off'] as const).flatMap((twice) =>
    (['all', 'pending_only'] as const).flatMap((counts) => (['needs_you', 'open'] as const).map((bankCount) => ({ twice, counts, bankCount }))),
  );
  it.each(cases)('nav.favourite_count_twice=$twice, nav.counts=$counts, nav.bank_count=$bankCount, Bankzeilen pinned', async ({ twice, counts, bankCount }) => {
    const prefs: Record<string, PrefValue> = {
      'nav.favourites': [{ navId: 'bank-inbox' }],
      'nav.favourite_count_twice': twice,
      'nav.counts': counts,
      'nav.bank_count': bankCount,
    };
    const folded = await renderShell('/overview', prefs, { openTotal: 17 });
    const bankFolded = group(folded.container, 'bank');
    expect(bankFolded?.getAttribute('aria-expanded')).toBe('false');
    const foldedFigure = Number(figureOf(bankFolded) ?? 0);
    const foldedParts = [...(bankFolded?.querySelectorAll('.rail-count__line') ?? [])].slice(1).length;
    folded.unmount();

    const opened = await renderShell('/bank-accounts', prefs, { openTotal: 17 });
    expect(group(opened.container, 'bank')?.getAttribute('aria-expanded')).toBe('true');
    const rows = openedFigures(opened.container, 'bank');
    expect(foldedFigure).toBe(rows.reduce((sum, n) => sum + n, 0));
    // The hover words name exactly the parts it adds: one line a figured row.
    expect(foldedParts).toBe(rows.length);
    opened.unmount();
  });

  it('off: folded «Bank 2» says only «2 Lücken in Bankkonten»; the 4 stands in Favoriten', async () => {
    const view = await renderShell('/overview', { 'nav.favourites': [{ navId: 'bank-inbox' }], 'nav.favourite_count_twice': 'off' });
    const bank = group(view.container, 'bank');
    expect(figureOf(bank)).toBe('2');
    expect(bank?.querySelector('.rail-count')?.getAttribute('aria-label')).toBe('2 warten in Bank: 2 Lücken in Bankkonten');
    expect(figureOf(view.container.querySelector('.rail-fav-list [data-fav-navid="bank-inbox"]'))).toBe('4');
  });
});

it('assets-3: what waits on a page without a menu row counts on the row it opens from', () => {
  const data = {
    routes: [{ route: '/depreciation-runs', count: 1 }],
    queues: [{ queueId: 'asset_run_prepared', labelKey: 'x', area: 'accounting', route: '/depreciation-runs', count: 1 }],
  } as unknown as Parameters<typeof pageCountOf>[2];
  const t = ((key: string) => key) as Parameters<typeof pageCountOf>[0];
  expect(pageCountOf(t, '/assets', data, null)?.count).toBe(1);
  expect(pageCountOf(t, '/journal', data, null)).toBeNull();
});
