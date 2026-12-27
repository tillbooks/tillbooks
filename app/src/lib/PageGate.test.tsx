/**
 * The frame around a routed page (ui87 A5): no first tab before the rights are known, and no padlock that stays after
 * the right was given. The real routes, the real `CapabilitiesProvider`; the engine refuses by the same rule as the real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import { requiredCapabilitiesFor } from '../../../src/core/access/actionCapabilities.js';
import { routes } from '../app/router';
import { ThemeProvider } from '../app/theme';
import { WorkspaceProvider } from '../app/workspace';
import { FeedbackProvider } from '../components/FeedbackProvider';
import { PermissionDenied } from '../components/states';
import { I18nProvider } from '../i18n';
import { CapabilitiesProvider } from './CapabilitiesProvider';
import { TillClient, type RestResponse } from './client';
import { TillClientProvider } from './client-context';
import { PageGate } from './PageGate';
import { PrefsProvider, resetPrefsModuleForTests } from './prefs';
import { resetSettingsCatalogForTests } from './settings-index';
import { fakePrefsEngine } from '../app/rail-test-kit';

const children = routes.find((r) => r.path === '/')!.children!;
const FAILED: RestResponse = { status: 500, body: { ok: false, error: 'unexpected_error' } };

/** One person whose rights the test changes; `whoami` answers when the test says so. */
function world(first: readonly string[]) {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
  localStorage.clear();
  const engine = fakePrefsEngine();
  const state = { rights: first, hold: null as Promise<void> | null, fail: false, asked: [] as string[] };
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    state.asked.push(action);
    if (action === 'whoami') {
      if (state.hold !== null) await state.hold;
      if (state.fail) return FAILED;
      engine.setCapabilities(state.rights);
      return engine.transport(action, input);
    }
    if (action.startsWith('prefs_')) return engine.transport(action, input);
    const missing = requiredCapabilitiesFor(action, input).find((right) => !state.rights.includes(right));
    return missing === undefined ? FAILED : { status: 422, body: { ok: false, error: 'permission_denied', capability: missing } };
  });
  const wrap = (ui: React.ReactNode) => (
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
    </TillClientProvider>
  );
  const open = (path: string) => render(wrap(<RouterProvider router={createMemoryRouter([{ path: '/', children }], { initialEntries: [path] })} />));
  /** The person comes back to the window, later than the shortest time between two reads. */
  const comeBack = () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 5_000);
    act(() => void window.dispatchEvent(new Event('focus')));
  };
  /** The request went out: what stands on the page then is the wait for its answer. */
  const started = (action: string) => waitFor(() => expect(state.asked).toContain(action));
  return { state, open, wrap, comeBack, started };
}
const openTab = (container: HTMLElement) => container.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? null;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('before the rights are known', () => {
  it('a page with a landing tab shows no tab and no padlock, then opens on the readable one', async () => {
    const w = world(['read_books']);
    let answer = () => undefined as void;
    w.state.hold = new Promise((done) => { answer = done; });
    const { container } = w.open('/asset-reports');
    const seen: (string | null)[] = [];
    const watch = new MutationObserver(() => seen.push(openTab(container)));
    watch.observe(container, { childList: true, subtree: true, attributes: true });
    await w.started('whoami');
    await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    answer();
    await waitFor(() => expect(openTab(container)).toBe('Anlagespiegel'));
    watch.disconnect();
    expect(new Set(seen.filter((name) => name !== null))).toEqual(new Set(['Anlagespiegel']));
  });

  it('a whoami that fails ends the wait: the page stands on its first tab', async () => {
    const w = world(['read_books']);
    w.state.fail = true;
    const { container } = w.open('/asset-reports');
    await waitFor(() => expect(openTab(container)).toBe('Register'));
  });

  it('a page without such tabs does not wait', async () => {
    const w = world([]);
    w.state.hold = new Promise(() => undefined);
    w.open('/contacts');
    await w.started('list_contacts');
  });
});

describe('after a right was given', () => {
  it('the page reads again when the person comes back to the window, and the padlock is gone', async () => {
    const w = world([]);
    w.open('/contacts');
    expect(await screen.findByRole('note')).toBeInTheDocument();
    w.state.rights = ['read_master_data'];
    w.comeBack();
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
  });

  it('the refused tab she had chosen is the one that opens', async () => {
    const w = world(['read_master_data']);
    const { container } = w.open('/asset-reports');
    await userEvent.click(await screen.findByRole('tab', { name: 'Anlagespiegel' }));
    expect(await screen.findByRole('note')).toBeInTheDocument();
    w.state.rights = ['read_master_data', 'read_books'];
    w.comeBack();
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
    expect(openTab(container)).toBe('Anlagespiegel');
  });

  it('a right to an earlier tab moves nobody off the tab she works on', async () => {
    const w = world(['read_books']);
    const { container } = w.open('/asset-reports');
    await waitFor(() => expect(openTab(container)).toBe('Anlagespiegel'));
    w.state.rights = ['read_books', 'read_master_data'];
    w.comeBack();
    await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
    expect(openTab(container)).toBe('Anlagespiegel');
  });

  function Page({ right }: { right: string | null }) {
    return (
      <>
        <input aria-label="Notiz" />
        <PermissionDenied {...(right === null ? {} : { refusal: { ok: false, error: 'permission_denied', capability: right } })} />
      </>
    );
  }
  const card = async (right: string | null, given: string, type = '') => {
    const w = world([]);
    render(w.wrap(<PageGate navId="contacts"><Page right={right} /></PageGate>));
    const field = await screen.findByRole('textbox', { name: 'Notiz' });
    await act(async () => { await new Promise((done) => setTimeout(done, 30)); });
    if (type !== '') fireEvent.input(field, { target: { value: type } });
    w.state.rights = [given];
    w.comeBack();
    await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
    return screen.getByRole('textbox', { name: 'Notiz' }) !== field;
  };

  it('only the right the padlock names, or any where it names none, reads the page again; typed words are never lost', async () => {
    expect(await card('read_books', 'read_books')).toBe(true);
    cleanup();
    expect(await card('read_books', 'time.read')).toBe(false);
    cleanup();
    expect(await card(null, 'time.read')).toBe(true);
    cleanup();
    expect(await card('read_books', 'read_books', 'Offerte Muster')).toBe(false);
  });
});
