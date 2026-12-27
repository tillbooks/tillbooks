/**
 * ui87 A5: A PAGE WITH TABS OPENS ON THE FIRST TAB THE PERSON MAY READ. The tabs and their rights come from `PAGE_TABS`
 * (src/core/access/pageReads.ts); `test/access/page-reads.test.mjs` proves them on the real engine. Here each page is
 * mounted with the rights of one tab, and the engine answers by the same rule as the real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import { requiredCapabilitiesFor } from '../../../src/core/access/actionCapabilities.js';
import { CAPABILITY_IDS } from '../../../src/core/access/capabilities.js';
import { PAGE_TABS, waysOf } from '../../../src/core/access/pageReads.js';
import { I18nProvider } from '../i18n';
import { CapabilitiesProvider } from '../lib/CapabilitiesProvider';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse } from '../lib/client';
import { useLandingTab } from '../lib/page-access';
import { PrefsProvider, resetPrefsModuleForTests } from '../lib/prefs';
import { resetSettingsCatalogForTests } from '../lib/settings-index';
import { FeedbackProvider } from '../components/FeedbackProvider';
import { fakePrefsEngine } from './rail-test-kit';
import { routes } from './router';
import { ThemeProvider } from './theme';
import { WorkspaceProvider } from './workspace';

const children = routes.find((r) => r.path === '/')!.children!;

function mount(rights: readonly string[] | null, ui: React.ReactNode) {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
  localStorage.clear();
  const engine = fakePrefsEngine();
  if (rights !== null) engine.setCapabilities(rights);
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    if (action.startsWith('prefs_') || action === 'whoami') return engine.transport(action, input);
    const missing = requiredCapabilitiesFor(action, input).find((right) => rights !== null && !rights.includes(right));
    if (missing !== undefined) return { status: 422, body: { ok: false, error: 'permission_denied', capability: missing } };
    // Allowed: which tab is open is asked here, not what stands in it.
    return { status: 500, body: { ok: false, error: 'unexpected_error' } };
  });
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_a">
          <PrefsProvider>
            <CapabilitiesProvider>
              <ThemeProvider>
                <FeedbackProvider>{ui}</FeedbackProvider>
              </ThemeProvider>
            </CapabilitiesProvider>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}
const open = (path: string, rights: readonly string[]) => mount(rights, <RouterProvider router={createMemoryRouter([{ path: '/', children }], { initialEntries: [path] })} />);

/** What stands open: the selected tabs and the chosen segments, outer first. */
const openTabs = (container: HTMLElement) =>
  [...container.querySelectorAll('[role="tab"][aria-selected="true"], [role="radio"][aria-checked="true"]')].map((el) => (el.textContent ?? '').trim());

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function Probe({ page, chosen }: { page: string; chosen: string | null }) {
  return <output>{useLandingTab(page, Object.keys(PAGE_TABS[page]!), chosen)}</output>;
}

describe('the rule, for every page of PAGE_TABS', () => {
  it.each(Object.keys(PAGE_TABS))('%s', async (page) => {
    const tabs = Object.keys(PAGE_TABS[page]!);
    const first = tabs[0]!;
    const landing = async (rights: readonly string[] | null, want: string, chosen: string | null = null) => {
      const { container, unmount } = mount(rights, <Probe page={page} chosen={chosen} />);
      await waitFor(() => expect(container.querySelector('output')!.textContent, JSON.stringify(rights)).toBe(want));
      unmount();
    };
    await landing(CAPABILITY_IDS, first);
    await landing(null, first);
    for (const tab of tabs) {
      const rights = waysOf(PAGE_TABS[page]![tab]!)?.[0] ?? [];
      const opens = (name: string) => waysOf(PAGE_TABS[page]![name]!)?.some((needs) => needs.every((right) => rights.includes(right))) ?? true;
      await landing(rights, tabs.find(opens)!);
      // The tab the person chose stays, whatever she may read.
      await landing([], tab, tab);
    }
    if (tabs.every((tab) => waysOf(PAGE_TABS[page]![tab]!) !== null)) await landing([], first);
  });
});

describe('the pages', () => {
  it.each([
    ['personal', '/personal', ['read_books'], ['Lohn', 'Abrechnungen']],
    ['personal', '/personal', ['hr.read'], ['Mitarbeitende']],
    ['asset-reports', '/asset-reports', ['read_books'], ['Anlagespiegel']],
    ['recurring', '/recurring', ['billing.read'], ['Mandate']],
    ['time', '/time', ['billing.read'], ['Nicht verrechnet']],
    ['time', '/time', ['time.read'], ['Zeit']],
    ['assets', '/assets', ['read_master_data'], ['Register']],
    ['assets', '/assets?run=neu', ['read_books'], ['Register']],
    ['export', '/export', ['export', 'read_vat'], ['MWST-Zahlen']],
    ['agent', '/agent', ['spesen.submit'], ['Verbindung']],
  ] as const)('%s (%s) with %j opens on %j', async (_page, path, rights, want) => {
    const { container } = open(path, rights);
    await waitFor(() => {
      const shown = openTabs(container);
      for (const [i, name] of want.entries()) expect(shown[i] ?? '', shown.join(' | ')).toContain(name);
    });
  });

  it.each(['/personal', '/asset-reports', '/recurring', '/export', '/agent', '/time'])('%s with every right opens on its first tab, as before', async (path) => {
    const { container } = open(path, CAPABILITY_IDS);
    const first: Record<string, string> = { '/personal': 'Mitarbeitende', '/asset-reports': 'Register', '/recurring': 'Serien', '/export': 'Journal', '/agent': 'Gespräche', '/time': 'Zeit' };
    await waitFor(() => expect(openTabs(container)[0] ?? '').toContain(first[path]));
  });

  it.each([
    ['/recurring', ['billing.read'], 'Serien'],
    ['/personal?tab=lohn', ['read_books'], 'Lohnmonate'],
  ])('%s: a refused list names no figure on its tab', async (path, rights, name) => {
    const { container } = open(path, rights);
    await waitFor(() => expect(openTabs(container).length).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.getAllByRole('tab').map((el) => el.textContent)).toContain(name);
  });

  it('a refused tab chosen by address keeps its padlock', async () => {
    const { container } = open('/asset-reports?tab=register', ['read_books']);
    expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Stammdaten lesen».');
    expect(openTabs(container)[0]).toBe('Register');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Zeit under the billing right alone: the refused tab is a padlock with its neighbours beside it, without the sheet\'s tools', async () => {
    const { container } = open('/time', ['billing.read']);
    await waitFor(() => expect(openTabs(container)[0]).toBe('Nicht verrechnet'));
    await userEvent.click(screen.getByRole('tab', { name: 'Zeit' }));
    expect(await screen.findByRole('note')).toBeInTheDocument();
    expect(openTabs(container)[0]).toBe('Zeit');
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: 'Nicht verrechnet' }));
    await waitFor(() => expect(openTabs(container)[0]).toBe('Nicht verrechnet'));
  });

  it('Anlagen under the books right alone opens on Läufe; Register asked for is a padlock beside its neighbour', async () => {
    const { container } = open('/assets', ['read_books']);
    await waitFor(() => expect(openTabs(container)[0]).toBe('Läufe'));
    await userEvent.click(screen.getByRole('radio', { name: 'Register' }));
    expect(await screen.findByRole('note')).toBeInTheDocument();
    expect(openTabs(container)[0]).toBe('Register');
    await userEvent.click(screen.getByRole('radio', { name: 'Läufe' }));
    await waitFor(() => expect(openTabs(container)[0]).toBe('Läufe'));
  });

  it('a refused tab chosen by click keeps its padlock', async () => {
    const { container } = open('/personal', ['read_books']);
    await waitFor(() => expect(openTabs(container)[0] ?? '').toContain('Lohn'));
    await userEvent.click(screen.getByRole('tab', { name: 'Lohnjahr' }));
    expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Personal, Abwesenheiten und Spesen lesen».');
    await userEvent.click(screen.getByRole('tab', { name: 'Mitarbeitende' }));
    await waitFor(() => expect(openTabs(container)[0]).toBe('Mitarbeitende'));
    expect(await screen.findByRole('note')).toBeInTheDocument();
  });
});
