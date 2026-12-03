/**
 * D214 M1 and M2 (owner, 20.11.2026): the collapsed menu opens IN PLACE (the strip's own rows, order and
 * divider, only the labels slide in), and the light/dark glyph sits in the footer of both menu states
 * (`nav.theme_toggle`, `footer` by default, `status_menu` keeps D210 point 8).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, within } from '@testing-library/react';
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

/** The strip as the person sees it: every row's name, top to bottom, with the divider where it falls. */
function stripRows(root: ParentNode): string[] {
  const strip = root.querySelector('.rail-icons') as HTMLElement;
  const out: string[] = [];
  strip.querySelectorAll('.rail-icon-btn, .rail-icons-sep').forEach((el) => out.push(el.classList.contains('rail-icons-sep') ? '|' : (el.getAttribute('aria-label') ?? '')));
  return out;
}

describe('D214 M1: the collapsed menu opens in place', () => {
  async function renderStrip(labels: boolean) {
    const engine = fakePrefsEngine();
    // One favourite, so the divider after the favourites is part of the comparison.
    engine.put('ws_a', 'nav.favourites', [{ navId: 'journal' }]);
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

  it('the open strip renders the same items in the same order as the collapsed strip, the divider included', async () => {
    const closed = await renderStrip(false);
    const rowsClosed = stripRows(closed.container);
    expect(rowsClosed).toContain('|');
    expect(closed.container.querySelectorAll('.rail-icon-label')).toHaveLength(0);
    closed.unmount();
    resetPrefsModuleForTests();
    resetNavPrefsForTests();

    const open = await renderStrip(true);
    expect(stripRows(open.container)).toEqual(rowsClosed);
    // Only the labels are new: one beside every icon, in the same rows, each icon still in its fixed cell.
    const buttons = [...open.container.querySelectorAll('.rail-icons .rail-icon-btn')];
    expect(buttons.every((b) => b.firstElementChild?.classList.contains('rail-icon-cell'))).toBe(true);
    expect(buttons.map((b) => b.querySelector('.rail-icon-label')?.textContent ?? '')).toEqual(buttons.map((b) => (b.getAttribute('aria-label') ?? '').split(',')[0]));
  });
});

describe('D214 M2: nav.theme_toggle, light and dark in the menu footer', () => {
  const LIST: RestResponse = { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };

  async function renderShell(prefs: Record<string, PrefValue>, collapsed: boolean) {
    const transport: Transport = async (action) => (action === 'list_workspaces' ? LIST : { status: 404, body: { ok: false, error: 'unknown_action' } });
    const store = new PrefsStore(null, null, { useCache: false });
    for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
    if (collapsed) store.seed('nav.rail', { width: 240, collapsed: true });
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

  const footer = () => document.querySelector('.rail-footer') as HTMLElement;

  it('by default (footer) the glyph sits in the expanded footer beside feedback and the gear', async () => {
    await renderShell({}, false);
    expect(footer()).not.toHaveClass('rail-footer--icon');
    const toggle = within(footer()).getByRole('button', { name: 'Design wechseln' });
    const gear = within(footer()).getByRole('button', { name: 'Einstellungen' });
    // The gear still closes the row; the theme comes before it.
    expect(toggle.compareDocumentPosition(gear) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('by default the collapsed strip carries the same glyph', async () => {
    await renderShell({}, true);
    expect(footer()).toHaveClass('rail-footer--icon');
    expect(within(footer()).getByRole('button', { name: 'Design wechseln' })).toBeInTheDocument();
  });

  it('with status_menu, D210: no glyph in the expanded footer, the status menu keeps the checkbox', async () => {
    await renderShell({ 'nav.theme_toggle': 'status_menu' }, false);
    expect(within(footer()).queryByRole('button', { name: 'Design wechseln' })).toBeNull();
  });
});
