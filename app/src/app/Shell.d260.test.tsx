/**
 * D260 point 1 (owner's pick, Aufbau A): on a settings page the settings list takes the menu's place in the side
 * column (`settings.screen_model = replace`, the default), never a second column beside it. "‹ <last page>" goes back
 * with the page's name; « folds the list to its icons and the fold is the person's (`settings.nav_folded`); `docked`
 * keeps D220. SYNTHETIC BY CONSTRUCTION.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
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

type Call = { action: string; input: Record<string, unknown> };

function client(opts: { model?: string } = {}): { c: TillClient; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'list_workspaces') return { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };
    if (action === 'prefs_list') {
      const prefs =
        opts.model === undefined
          ? []
          : [
              {
                key: 'settings.screen_model',
                value: opts.model,
                default: 'replace',
                isDefault: opts.model === 'replace',
                stale: false,
                scope: 'person',
                schema: { type: 'enum', values: ['replace', 'docked', 'areas_left'] },
                area: { id: 'settings', label: { en: 'Settings pages', 'de-CH': 'Einstellungsseiten' } },
                label: { en: 'Layout', 'de-CH': 'Aufbau' },
                description: { en: 'x', 'de-CH': 'x' },
                valueLabels: null,
                updatedAt: null,
              },
            ];
      return { status: 200, body: { ok: true, prefs, areas: [] } };
    }
    if (action === 'prefs_set') return { status: 200, body: { ok: true, key: input.key, value: input.value, isDefault: false } };
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { c: new TillClient(transport), calls };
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
                      <Route path="settings/*" element={<Placeholder titleKey="nav.settingsRow" />} />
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

const rail = () => document.querySelector('#studio-rail') as HTMLElement;

afterEach(() => resetPrefsModuleForTests());

describe('D260: the settings list in the menu\'s place', () => {
  it('on a settings page the side column holds the settings list instead of the menu, and only one column', async () => {
    await renderShell('/settings', client().c);
    expect(rail()).toHaveClass('rail--settings');
    const list = within(rail()).getByRole('navigation', { name: 'Einstellungen' });
    expect(within(list).getByRole('searchbox', { name: 'Einstellung suchen' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Geändert' })).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'Allgemein' })).toBeInTheDocument();
    // The menu's tree is gone from the column; the footer stays.
    expect(rail().querySelector('.rail-nav')).toBeNull();
    expect(rail().querySelector('.rail-footer')).not.toBeNull();
    expect(document.querySelectorAll('.settings-nav')).toHaveLength(1);
    // No splitter while the list stands there.
    expect(document.querySelector('[role="separator"]')).toBeNull();
  });

  it('«‹ <last page>» names the page the person came from and goes back to it, the menu returning', async () => {
    const user = userEvent.setup();
    await renderShell('/overview', client().c);
    expect(rail()).not.toHaveClass('rail--settings');
    await user.click(document.querySelector('.rail-settings-row a') as HTMLAnchorElement);
    await waitFor(() => expect(rail()).toHaveClass('rail--settings'));
    const back = within(rail()).getByRole('button', { name: 'Zurück zu Übersicht' });
    expect(back).toHaveTextContent('Übersicht');
    await user.click(back);
    await waitFor(() => expect(rail()).not.toHaveClass('rail--settings'));
    expect(rail().querySelector('.rail-nav')).not.toBeNull();
  });

  it('opened by link, reload or history, «‹ Übersicht» names the start page, never a bare chevron (fix round)', async () => {
    const user = userEvent.setup();
    await renderShell('/settings', client().c);
    const back = within(rail()).getByRole('button', { name: 'Zurück zu Übersicht' });
    expect(back).toHaveTextContent('Übersicht');
    await user.click(back);
    await waitFor(() => expect(rail()).not.toHaveClass('rail--settings'));
  });

  it('« folds the list to its icons, their words on hover, and the fold is saved as the person\'s', async () => {
    const user = userEvent.setup();
    const { c, calls } = client();
    await renderShell('/settings', c);
    await user.click(within(rail()).getByRole('button', { name: 'Liste zuklappen' }));
    await waitFor(() => expect(rail()).toHaveClass('rail--icon'));
    expect(within(rail()).queryByRole('searchbox')).toBeNull();
    expect(within(rail()).getByRole('link', { name: 'Allgemein' })).toBeInTheDocument();
    // Fix round: the fold is the menu's own « toggle, and the folded strip keeps a "‹" back, its name on hover.
    expect(within(rail()).getByRole('button', { name: 'Liste aufklappen' })).toHaveClass('rail-toggle');
    expect(within(rail()).getByRole('link', { name: 'Zurück zu Übersicht' })).toBeInTheDocument();
    expect(calls.some((x) => x.action === 'prefs_set' && x.input.key === 'settings.nav_folded' && x.input.value === true)).toBe(true);
    await user.click(within(rail()).getByRole('button', { name: 'Liste aufklappen' }));
    await waitFor(() => expect(rail()).not.toHaveClass('rail--icon'));
  });

  it('on «Menü und Bereiche» the side column shows the real menu, headed by «‹ Einstellungen» (fix round)', async () => {
    const user = userEvent.setup();
    await renderShell('/settings/menue', client().c);
    expect(rail().querySelector('.rail-nav')).not.toBeNull();
    expect(within(rail()).queryByRole('navigation', { name: 'Einstellungen' })).toBeNull();
    const back = within(rail()).getByRole('link', { name: 'Zurück zu Einstellungen' });
    expect(back).toHaveAttribute('href', '/settings');
    await user.click(back);
    await waitFor(() => expect(within(rail()).getByRole('navigation', { name: 'Einstellungen' })).toBeInTheDocument());
    expect(rail().querySelector('.rail-nav')).toBeNull();
  });

  it('`settings.screen_model = docked` keeps the menu in the side column (D220)', async () => {
    await renderShell('/settings', client({ model: 'docked' }).c);
    await waitFor(() => expect(rail()).not.toHaveClass('rail--settings'));
    expect(within(rail()).queryByRole('navigation', { name: 'Einstellungen' })).toBeNull();
  });

  it('D260 point 5: the menu head carries the pencil «Menü bearbeiten», which opens the editor in place', async () => {
    const user = userEvent.setup();
    await renderShell('/overview', client().c);
    const pencil = rail().querySelector('.rail-head-row .rail-edit-entry') as HTMLButtonElement;
    expect(pencil).not.toBeNull();
    expect(pencil).toHaveAttribute('aria-pressed', 'false');
    await user.click(pencil);
    await waitFor(() => expect(pencil).toHaveAttribute('aria-pressed', 'true'));
  });

  it('elsewhere the menu stays', async () => {
    await renderShell('/overview', client().c);
    expect(rail()).not.toHaveClass('rail--settings');
    expect(screen.queryByRole('navigation', { name: 'Einstellungen' })).toBeNull();
  });
});
