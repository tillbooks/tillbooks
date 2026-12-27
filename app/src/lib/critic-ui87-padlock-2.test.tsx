/**
 * Critic probes on PageGate (ui87 A5, second reading, head 681414ef9c). Data invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import { requiredCapabilitiesFor } from '../../../src/core/access/actionCapabilities.js';
import { CAPABILITY_IDS } from '../../../src/core/access/capabilities.js';
import { SURFACE_CATALOG } from '../app/nav';
import { routes } from '../app/router';
import { ThemeProvider } from '../app/theme';
import { WorkspaceProvider } from '../app/workspace';
import { FeedbackProvider } from '../components/FeedbackProvider';
import { I18nProvider } from '../i18n';
import { CapabilitiesProvider } from './CapabilitiesProvider';
import { TillClient, type RestResponse } from './client';
import { TillClientProvider } from './client-context';
import { PageGate } from './PageGate';
import { PermissionDenied } from '../components/states';
import { Select } from '../components/Select';
import { PrefsProvider, resetPrefsModuleForTests } from './prefs';
import { resetSettingsCatalogForTests } from './settings-index';
import { fakePrefsEngine } from '../app/rail-test-kit';
import source from './page-access.generated.json';

const children = routes.find((r) => r.path === '/')!.children!;
const FAILED: RestResponse = { status: 500, body: { ok: false, error: 'unexpected_error' } };

function world(first: readonly string[], company: string | null = 'ws_a') {
  resetSettingsCatalogForTests();
  resetPrefsModuleForTests();
  localStorage.clear();
  const engine = fakePrefsEngine();
  const state = { rights: first, fail: false, asked: [] as string[] };
  const client = new TillClient(async (action, input): Promise<RestResponse> => {
    state.asked.push(action);
    if (action === 'whoami') {
      if (state.fail) return FAILED;
      engine.setCapabilities(state.rights);
      return engine.transport(action, input);
    }
    if (action.startsWith('prefs_')) return engine.transport(action, input);
    const missing = requiredCapabilitiesFor(action, input).find((right) => !state.rights.includes(right));
    return missing === undefined ? FAILED : { status: 422, body: { ok: false, error: 'permission_denied', capability: missing } };
  });
  const wrap = (ui: React.ReactNode) => (
    <TillClientProvider client={client}><I18nProvider><WorkspaceProvider {...(company === null ? {} : { initialId: company })}><PrefsProvider><CapabilitiesProvider><ThemeProvider>
      <FeedbackProvider>{ui}</FeedbackProvider>
    </ThemeProvider></CapabilitiesProvider></PrefsProvider></WorkspaceProvider></I18nProvider></TillClientProvider>
  );
  const router = (path: string) => createMemoryRouter([{ path: '/', children }], { initialEntries: [path] });
  const open = (path: string) => {
    const r = router(path);
    const view = render(wrap(<RouterProvider router={r} />));
    return { ...view, router: r };
  };
  const comeBack = () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 5_000);
    act(() => void window.dispatchEvent(new Event('focus')));
  };
  return { state, open, wrap, comeBack };
}
const rest = (ms = 80) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
const openTabs = (c: HTMLElement) => [...c.querySelectorAll('[role="tab"][aria-selected="true"]')].map((x) => x.textContent);

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** Pages that word their refusal themselves and so never tell the frame (finding 2). */
const OWN_WORDS = ['mwst'];

describe('what holds', () => {
  it('every page some right opens: the padlock is gone once the person holds every right, no reload', async () => {
    const stays: string[] = [];
    for (const page of SURFACE_CATALOG) {
      if (((source.pages as unknown as Record<string, unknown>)[page.navId] ?? null) === null) continue;
      const w = world([]);
      const { container } = w.open(page.path);
      await rest(60);
      expect(container.querySelector('[role="note"]'), page.navId).not.toBeNull();
      w.state.rights = CAPABILITY_IDS;
      w.comeBack();
      await rest(60);
      if ([...container.querySelectorAll('[role="note"]')].some((n) => n.querySelector('.state-title') !== null)) stays.push(page.navId);
      cleanup();
      vi.restoreAllMocks();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    }
    expect(stays).toEqual(OWN_WORDS);
  }, 120_000);

  it('a later whoami that fails leaves a page with tabs as it stands', async () => {
    const w = world(['read_master_data']);
    const { container } = w.open('/customization');
    await rest();
    const heading = container.querySelector('h1');
    expect(heading).not.toBeNull();
    w.state.fail = true;
    w.comeBack();
    await rest();
    expect(container.querySelector('h1')).toBe(heading);
  });

  it('without a company a page with tabs is no endless skeleton', async () => {
    // LOADING-PROOF-EXEMPT: workspaceId is null, so no read starts; the assertion is that the page
    // says so and shows NO skeleton, and there is nothing in flight to prove.
    const w = world([], null);
    const { container } = w.open('/personal');
    await rest();
    expect(container.textContent).toContain('Kein Arbeitsbereich vorhanden');
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('the tab chosen on a page before is not carried to a later visit', async () => {
    const w = world(['read_master_data']);
    const { container, router } = w.open('/asset-reports?tab=schedule');
    await rest();
    w.state.rights = ['read_master_data', 'read_books'];
    w.comeBack();
    await rest();
    expect(openTabs(container)).toEqual(['Anlagespiegel']);
    await act(async () => { await router.navigate('/contacts'); });
    await act(async () => { await router.navigate('/asset-reports'); });
    await rest();
    expect(openTabs(container)).toEqual(['Register']);
  });
});

function Form() {
  const [value, setValue] = useState('a');
  return (
    <>
      <Select ariaLabel="Konto" value={value} onChange={setValue} options={[{ value: 'a', label: 'Bank Muster' }, { value: 'b', label: 'Kasse Muster' }]} />
      <PermissionDenied refusal={{ ok: false, error: 'permission_denied', capability: 'read_books' }} />
    </>
  );
}

/** `it.fails`: each says what should be and is not. Red once repaired: then it becomes a plain `it`. */
describe('open findings', () => {
  it.fails('finding 1: Personal stays on Lohn, where she chose Lohnstammdaten, when that right is given', async () => {
    const w = world(['read_books']);
    const { container } = w.open('/personal');
    await rest();
    const inner = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((x) => x.textContent === 'Lohnstammdaten');
    act(() => inner?.click());
    await rest();
    const before = openTabs(container);
    if (before.join() !== 'Lohn,Lohnstammdaten') return; // not the case this is about: `it.fails` turns red
    w.state.rights = ['read_books', 'hr.read'];
    w.comeBack();
    await rest();
    expect(openTabs(container)).toEqual(before);
  });

  it.fails('finding 3: a value chosen in the shared Select is work like a typed one', async () => {
    const w = world([]);
    render(w.wrap(<PageGate navId="contacts"><Form /></PageGate>));
    await rest(40);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'Kasse Muster' }));
    if (!(screen.getByRole('combobox').textContent ?? '').includes('Kasse Muster')) return;
    w.state.rights = ['read_books'];
    w.comeBack();
    await rest(60);
    expect(screen.getByRole('combobox')).toHaveTextContent('Kasse Muster');
  });

  it.fails('finding 4: a first whoami that failed does not leave the padlock standing for good', async () => {
    const w = world([]);
    w.state.fail = true;
    w.open('/contacts');
    await rest();
    if (screen.queryByRole('note') === null) return;
    w.state.fail = false;
    w.state.rights = ['read_master_data'];
    w.comeBack();
    await rest();
    expect(screen.queryByRole('note')).toBeNull();
  });
});
