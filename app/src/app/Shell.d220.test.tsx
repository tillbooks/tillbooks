/**
 * D220 (owner's pick B of «Einstellungen-Optionen», 22.11.2026): Einstellungen is the last menu row below Stammdaten
 * as well as the footer gear (`settings.menu_entry`), and on a settings page the menu folds to its icons below 1920px
 * while the settings dock beside it (`settings.screen_model = docked`).
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../lib/client';
import { PrefsProvider, resetPrefsModuleForTests } from '../lib/prefs';
import { ThemeProvider } from './theme';
import { DensityProvider } from './density';
import { WorkspaceProvider } from './workspace';
import { Shell } from './Shell';
import { Placeholder } from './Placeholder';
import { ROUTE_REGISTRY } from './nav';
import workspacesFixture from '../surfaces/Setup/workspaces.fixture.json';

function pref(key: string, value: string, values: string[], fallback: string) {
  return {
    key,
    value,
    default: fallback,
    isDefault: value === fallback,
    stale: false,
    scope: 'person',
    schema: { type: 'enum', values },
    area: { id: 'settings', label: { en: 'Settings pages', 'de-CH': 'Einstellungsseiten' } },
    label: { en: key, 'de-CH': key },
    description: { en: 'x', 'de-CH': 'x' },
    valueLabels: null,
    updatedAt: null,
  };
}

function client(prefs: { menu?: string; model?: string } = {}): TillClient {
  const transport: Transport = async (action): Promise<RestResponse> => {
    if (action === 'list_workspaces') return { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };
    if (action === 'prefs_list') {
      return {
        status: 200,
        body: {
          ok: true,
          prefs: [
            pref('settings.menu_entry', prefs.menu ?? 'row', ['row', 'gear'], 'row'),
            pref('settings.screen_model', prefs.model ?? 'docked', ['docked', 'areas_left'], 'docked'),
          ],
          areas: [],
        },
      };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return new TillClient(transport);
}

async function renderShell(path: string, c: TillClient) {
  render(
    <ThemeProvider initialTheme="light">
      <DensityProvider initialDensity="komfortabel">
        <TillClientProvider client={c}>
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
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** A window narrower than 1920px (jsdom has no matchMedia; without it the shell keeps the wide layout). */
function belowWide() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 1919px'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetPrefsModuleForTests();
});

describe('D220: Einstellungen in the menu and docked beside it', () => {
  it('the last menu row after Stammdaten opens the settings and wears the mark there', async () => {
    await renderShell('/overview', client());
    const row = document.querySelector('.rail-settings-row a') as HTMLAnchorElement;
    expect(row).not.toBeNull();
    expect(row).toHaveTextContent('Einstellungen');
    expect(row).toHaveAttribute('href', '/settings');
    expect(row).not.toHaveAttribute('aria-current');
    // After the menu tree: nothing of the tree follows it.
    const nav = row.closest('.rail-nav') as HTMLElement;
    expect(nav.lastElementChild).toBe(row.parentElement);
    // The footer gear stays.
    expect(within(document.querySelector('.rail-footer') as HTMLElement).getByRole('button', { name: 'Einstellungen' })).toBeInTheDocument();
    await userEvent.click(row);
    expect(document.querySelector('.rail-settings-row a')).toHaveAttribute('aria-current', 'page');
  });

  it('`settings.menu_entry = gear` keeps the gear-only menu', async () => {
    await renderShell('/overview', client({ menu: 'gear' }));
    expect(document.querySelector('.rail-settings-row')).toBeNull();
    expect(within(document.querySelector('.rail-footer') as HTMLElement).getByRole('button', { name: 'Einstellungen' })).toBeInTheDocument();
  });

  it('on a settings page below 1920px the menu folds to its icons, the row a lit gear on the strip', async () => {
    belowWide();
    await renderShell('/settings', client());
    expect(document.querySelector('.rail')).toHaveClass('rail--icon');
    const strip = document.querySelector('.rail-settings-strip') as HTMLElement;
    expect(within(strip).getByRole('button', { name: 'Einstellungen' })).toHaveAttribute('aria-current', 'page');
    // The strip's toggle unfolds it for this visit.
    await userEvent.click(screen.getByRole('button', { name: 'Navigation ausklappen' }));
    expect(document.querySelector('.rail')).not.toHaveClass('rail--icon');
  });

  it('elsewhere, on a wide screen, or with the areas on the page, the menu keeps its words', async () => {
    belowWide();
    await renderShell('/overview', client());
    expect(document.querySelector('.rail')).not.toHaveClass('rail--icon');
  });

  it('`settings.screen_model = areas_left` never folds the menu', async () => {
    belowWide();
    await renderShell('/my-settings', client({ model: 'areas_left' }));
    expect(document.querySelector('.rail')).not.toHaveClass('rail--icon');
  });
});
