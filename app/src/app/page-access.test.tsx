/**
 * EVERY PAGE OF THE CATALOGUE, REFUSED AND FAILED (start-1, ui87 A5). The list is `SURFACE_CATALOG`: a new page is in
 * it by itself, and is red here until it has a row in `src/core/access/pageReads.ts`, a padlock and a red state.
 *
 * REFUSED for a missing right (the engine's answer, with the right its own rule names): the standard padlock, and
 * nothing red. FAILED (a 500, or no answer at all): red, and never a padlock. The failed page asks for everything it
 * loads first, so the same mount holds that the page really asks a verb its row names; `test/access/page-reads.test.mjs`
 * proves the other half on the real engine: those verbs answer a seat with only the derived rights and refuse one without.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import { requiredCapabilitiesFor } from '../../../src/core/access/actionCapabilities.js';
import { PAGE_READS } from '../../../src/core/access/pageReads.js';
import { I18nProvider } from '../i18n';
import { CapabilitiesProvider } from '../lib/CapabilitiesProvider';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse } from '../lib/client';
import { PrefsProvider, resetPrefsModuleForTests } from '../lib/prefs';
import { resetSettingsCatalogForTests } from '../lib/settings-index';
import { FeedbackProvider } from '../components/FeedbackProvider';
import { SURFACE_CATALOG } from './nav';
import { fakePrefsEngine } from './rail-test-kit';
import { routes } from './router';
import { ThemeProvider } from './theme';
import { WorkspaceProvider } from './workspace';

/** The two pages that read nothing until the person asks: their first read is the first button's. */
const ASKED_BY_BUTTON: Readonly<Record<string, RegExp>> = { configuration: /^(Exportieren|Herunterladen)/, export: /^Herunterladen/ };
/** The page that reads nothing until the person types: its first read is the first word's. */
const ASKED_BY_ADDRESS: Readonly<Record<string, string>> = { search: '/search?q=muster' };

/**
 * Pages the engine refuses nobody: the read that needs no right (held below against its rule), and what a person
 * without rights sees. `null` reads nothing at all.
 */
const REFUSES_NOBODY: Readonly<Record<string, readonly [verb: string | null, sees: string]>> = {
  overview: ['dashboard_overview', 'each card its own padlock (Uebersicht.test.tsx)'],
  attention: ['attention_list', 'only the queues she may read, or that there is none (Attention.test.tsx)'],
  search: ['search_global', 'only what she may read'],
  agent: ['delivery_status', 'the tab Verbindung; the others are the padlock (landing-tab.test.tsx)'],
  'first-run': [null, 'the form for a new book'],
};
/** Pages without a red state when every read fails, each with the reason. */
const NO_RED: Readonly<Record<string, string>> = {
  'first-run': 'reads nothing: there is no read that could fail',
};

/** What a page used to say instead of its state, and cannot know when its read was refused or failed. */
const UNTRUE: Readonly<Record<string, readonly string[]>> = {
  konzern: ['gehört zu keiner Gruppe'],
  'konzern-settings': ['gehört zu keiner Gruppe'],
  kasse: ['Nicht gebucht'],
  // The three ways to start, offered to somebody who may set up nothing. Failed, they stay under the red banner.
  onboarding: ['Neu einrichten'],
};

/**
 * The tabs each page draws, outer row first (read from the mounted pages). A tab a page gains or loses is red here: name
 * its first read in `PAGE_PARTS` (test/access/page-reads.test.mjs), and in `PAGE_TABS` (src/core/access/pageReads.ts)
 * when it stands under another right than its neighbours. Pages that draw their tabs only over loaded data (Artikel,
 * Personen und Rollen, Automatisierung, Lager, Konzern, Bank, Berichte) are not seen by this, nor are the tabs of the
 * ledger of Offene Posten, whose first page is the work page without tabs.
 */
const TABS_ON_PAGE: Readonly<Record<string, readonly string[]>> = {
  agent: ['gespraeche', 'vorschlaege', 'berechtigungen', 'verbindung'],
  setup: ['profile', 'companies', 'changes'],
  customization: ['contact', 'item', 'document', 'project', 'views'],
  extensions: ['installed', 'browse'],
  'document-templates': ['invoice', 'credit_note', 'quote', 'dunning_run'],
  dispatch: ['texts', 'log'],
  time: ['time', 'bill', 'ret'],
  personal: ['employees', 'absences', 'claims', 'lohn'],
  'inventory-valuation-runs': ['runs', 'report', 'reconciliation'],
  'inventory-alerts': ['alerts', 'stockPosition', 'lowStock', 'reorderCandidates', 'slowMovers', 'anomalies', 'valuationStatus', 'cycleCounts'],
  'asset-reports': ['register', 'schedule', 'forecast', 'disposals', 'acquisitions', 'nbv', 'endOfLife', 'import'],
  deals: ['orders', 'notes', 'pipeline', 'forecast'],
  forecast: ['orders', 'notes', 'pipeline', 'forecast'],
  'sales-orders': ['orders', 'notes', 'pipeline', 'forecast'],
  recurring: ['serien', 'mandate'],
  containers: ['customers', 'containers'],
  requisitions: ['req', 'po', 'gr', 'lc', 'match', 'list', 'inbox', 'reorder'],
  purchasing: ['req', 'po', 'gr', 'lc', 'match', 'orders', 'open', 'prices', 'scorecard'],
  'goods-receipts': ['req', 'po', 'gr', 'lc', 'match'],
  'landed-costs': ['req', 'po', 'gr', 'lc', 'match'],
  'three-way-match': ['req', 'po', 'gr', 'lc', 'match'],
  'procurement-analytics': ['openCommitments', 'matchStatus', 'spendSummary', 'supplierScorecard', 'requisitionPipeline', 'grirClearing', 'landedCostVariance', 'poCycle', 'anomalies', 'poHistory', 'priceTrend'],
  'creditor-payments': ['run', 'plan'],
  umsatz: ['zahlen', 'regeln'],
  kasse: ['kassenbuch', 'kassensturz', 'tagesumsatz', 'verkauf', 'kassen'],
};

const children = routes.find((r) => r.path === '/')!.children!;
const PAGES = SURFACE_CATALOG.map((s) => [s.navId, ASKED_BY_ADDRESS[s.navId] ?? s.path] as const);
const verbsOf = (navId: string): string[] | null => {
  const row = PAGE_READS[navId];
  expect(row, `${navId} has no row in src/core/access/pageReads.ts`).toBeDefined();
  return row === 'everyone' ? null : row!.flatMap((way) => way.map((read) => read.verb));
};

/** The engine's own refusal: the right its rule names for this act and input. */
const refusal = (action: string, input: Record<string, unknown>): RestResponse => ({
  status: 422,
  body: { ok: false, error: 'permission_denied', capability: requiredCapabilitiesFor(action, input)[0] ?? 'read_books' },
});

function open(path: string, answer: (action: string, input: Record<string, unknown>) => RestResponse, rights: readonly string[] | null) {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
  localStorage.clear();
  const engine = fakePrefsEngine();
  if (rights !== null) engine.setCapabilities(rights);
  const calls = new Set<string>();
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    if (action.startsWith('prefs_') || action === 'whoami') return engine.transport(action, input);
    calls.add(action);
    return answer(action, input);
  });
  const { container } = render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_a">
          <PrefsProvider>
            <CapabilitiesProvider>
              <ThemeProvider>
                <FeedbackProvider>
                  <RouterProvider router={createMemoryRouter([{ path: '/', children }], { initialEntries: [path] })} />
                </FeedbackProvider>
              </ThemeProvider>
            </CapabilitiesProvider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const textsOf = (selector: string) => [...container.querySelectorAll(selector)].filter((el) => el.closest('[hidden]') === null).map((el) => (el.textContent ?? '').trim());
  return {
    calls,
    padlocks: () => textsOf('.state-panel[role="note"]'),
    red: () => textsOf('[role="alert"]'),
    /** «Noch nichts vorhanden»: untrue beside a padlock, nobody knows what is there. */
    empty: () => textsOf('.state-panel:not([role="note"])'),
    tabs: () => [...container.querySelectorAll('[role="tab"]')].map((el) => el.id.split('-tab-')[1]),
    text: () => container.textContent ?? '',
    /** The answers that are still on their way have arrived and drawn. */
    settled: () => act(async () => { await new Promise((done) => setTimeout(done, 20)); }),
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('refused for a missing right, a page is the padlock and nothing red', () => {
  it.each(PAGES)('%s', async (navId, path) => {
    const verbs = verbsOf(navId);
    const nobody = REFUSES_NOBODY[navId];
    if (nobody !== undefined) {
      expect(verbs, `${navId} is refused to somebody: take it out of REFUSES_NOBODY`).toBeNull();
      if (nobody[0] !== null) expect(requiredCapabilitiesFor(nobody[0], {})).toEqual([]);
      return;
    }
    const page = open(path, refusal, []);
    await waitFor(() => expect(page.padlocks(), navId).not.toEqual([]), { timeout: 8_000 });
    await page.settled();
    expect(page.red(), `${navId} shows a missing right in red`).toEqual([]);
    expect(page.empty(), `${navId} says it is empty`).toEqual([]);
    expect(page.text(), `${navId} prints the code`).not.toContain('permission_denied');
    for (const words of UNTRUE[navId] ?? []) expect(page.text(), `${navId} says something it cannot know`).not.toContain(words);
  }, 20_000);
});

it.each(['/settings', '/my-settings', '/settings/menue'])('%s: the company\'s settings refused are one padlock, and her own settings stay hers to change', async (path) => {
  const page = open(path, refusal, ['time.read', 'hr.read', 'spesen.submit']);
  await waitFor(() => expect(page.padlocks()).toEqual([expect.stringContaining('Dafür brauchst du das Recht «Stammdaten lesen».')]));
  await page.settled();
  expect(page.red()).toEqual([]);
  expect(document.querySelectorAll('.setting-row').length).toBeGreaterThan(0);
});

it('Wechselkurse: a refused list names no figure beside the title', async () => {
  const page = open('/wechselkurse', refusal, ['time.read']);
  await waitFor(() => expect(page.padlocks().length).toBe(1));
  await page.settled();
  expect(document.querySelector('.surface-header-count')).toBeNull();
});

it('Insights answers everyone with her board; who may read no figure on it gets the padlock, never the empty board', async () => {
  const page = open('/insights', (action, input) => (action === 'insights_board_get' ? { status: 200, body: { ok: true, charts: [], marks: { new: 0, changed: 0 }, settings: {}, grid: { columns: 12, maxRows: 3, maxCharts: 40 } } } : refusal(action, input)), []);
  await waitFor(() => expect(page.padlocks()).toHaveLength(1));
  await page.settled();
  expect(screen.queryByRole('textbox', { name: 'Was willst du sehen?' })).toBeNull();
  expect(page.red()).toEqual([]);
});

describe('failed, a page is red and never a padlock, and it asked the verb its row names', () => {
  it.each(PAGES.map(([navId, path], i) => [navId, path, i % 2 === 0 ? 'a 500' : 'no answer'] as const))('%s (%s, %s)', async (navId, path, how) => {
    const verbs = verbsOf(navId);
    const failure: RestResponse = how === 'a 500' ? { status: 500, body: { ok: false, error: 'unexpected_error' } } : { status: 0, body: { ok: false, error: 'transport_error' } };
    const page = open(path, () => failure, null);
    const button = ASKED_BY_BUTTON[navId];
    if (button !== undefined) await userEvent.click((await screen.findAllByRole('button', { name: button }))[0]!);
    if (navId in NO_RED) {
      await page.settled();
      expect(page.red(), `${navId} has a red state: take it out of NO_RED`).toEqual([]);
    } else {
      await waitFor(() => expect(page.red(), navId).not.toEqual([]), { timeout: 8_000 });
      await page.settled();
    }
    expect(page.padlocks(), `${navId} shows a failure as a padlock`).toEqual([]);
    if (navId !== 'onboarding') for (const words of UNTRUE[navId] ?? []) expect(page.text(), `${navId} says something it cannot know`).not.toContain(words);
    expect(page.tabs(), `${navId}: a tab came or went, see TABS_ON_PAGE`).toEqual(TABS_ON_PAGE[navId] ?? []);
    if (verbs !== null) expect(verbs.filter((v) => page.calls.has(v)), `${navId} asks ${[...page.calls].join(', ')}`).not.toEqual([]);
  }, 20_000);
});
