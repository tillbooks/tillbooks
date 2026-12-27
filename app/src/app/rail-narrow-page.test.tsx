/**
 * `nav.narrow_page` in the frame (D360): a list that lacks room folds the menu, the person opens it again, and «Bleibt offen»
 * keeps it. The reckoning itself is in `lib/pageRoom.test.tsx`; jsdom lays nothing out, so the menu's width is given here.
 */
import { useLayoutEffect } from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { TillClient, type RestResponse, type Transport } from '../lib/client';
import { TillClientProvider } from '../lib/client-context';
import { useListRoom } from '../lib/pageRoom';
import { PrefsProvider, resetPrefsModuleForTests, type PrefValue } from '../lib/prefs';
import workspacesFixture from '../surfaces/Setup/workspaces.fixture.json';
import { DensityProvider } from './density';
import { resetNavPrefsForTests } from './nav-prefs';
import { fakePrefsEngine } from './rail-test-kit';
import { Shell } from './Shell';
import { ThemeProvider } from './theme';
import { WorkspaceProvider } from './workspace';

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
  // The menu is as wide as the frame says; the page is 1000 px.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { width: this.id === 'studio-rail' ? parseFloat(this.style.width) : 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
});
afterEach(() => vi.restoreAllMocks());

const menu = () => document.getElementById('studio-rail') as HTMLElement;

function List({ asks }: { asks: number }) {
  const { report, turn } = useListRoom();
  useLayoutEffect(() => report({ asks, has: () => 1000 - parseFloat(menu().style.width) - 66 }), [report, asks, turn]);
  return <p>Liste</p>;
}

async function show(asks: number, prefs: Record<string, PrefValue> = {}) {
  const engine = fakePrefsEngine();
  for (const [key, value] of Object.entries(prefs)) engine.put('ws_1', key, value);
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    if (action === 'list_workspaces') return { status: 200, body: workspacesFixture as unknown as RestResponse['body'] };
    if (action.startsWith('prefs_')) return engine.transport(action, input);
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  const view = render(
    <ThemeProvider initialTheme="light">
      <DensityProvider initialDensity="komfortabel">
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_1">
              <PrefsProvider>
                <MemoryRouter initialEntries={['/items']}>
                  <Routes>
                    <Route path="/" element={<Shell />}>
                      <Route path="items" element={<List asks={asks} />} />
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
  await view.findByText('Liste');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  return { ...view, engine };
}

it('the menu is its icons while a list lacks room, and nothing of it is stored', async () => {
  const { engine } = await show(800);
  await waitFor(() => expect(menu().className).toContain('rail--icon'));
  expect(menu().style.width).toBe('80px');
  expect(JSON.stringify(engine)).not.toContain('"collapsed":true');
});

it('a list that has room, or would lack it all the same, leaves the menu open', async () => {
  const { unmount } = await show(650);
  expect(menu().className).not.toContain('rail--icon');
  unmount();
  await show(900);
  expect(menu().className).not.toContain('rail--icon');
});

it('opened again it stays open on that page', async () => {
  await show(800);
  await waitFor(() => expect(menu().className).toContain('rail--icon'));
  fireEvent.click(menu().querySelector('.rail-toggle') as HTMLElement);
  expect(menu().className).not.toContain('rail--icon');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(menu().style.width).toBe('278px');
});

it('«Bleibt offen» keeps it open', async () => {
  await show(800, { 'nav.narrow_page': 'stay' });
  expect(menu().style.width).toBe('278px');
});
