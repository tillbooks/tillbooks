/**
 * Critic probes for start-1 in the Studio (claude/ui87-admin-start-c at 5d9196a35), written by a non-author.
 * RED: what the real Studio showed against a throwaway book. HELD: what was attacked and stood.
 * SYNTHETIC BY CONSTRUCTION.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, waitFor } from '@testing-library/react';

import { useCapabilities, ALLOW_ALL } from '../lib/capabilities';
import { lockedPagesOf } from '../lib/page-access';
import { resetPrefsModuleForTests } from '../lib/prefs';
import { FavouritesRail } from './FavouritesRail';
import { MenuSection } from './NavTree';
import { mcpTransportOver } from '../lib/mcp-transport';
import { readSeenMenu, rememberMenu } from './menu-access';
import { resetNavPrefsForTests } from './nav-prefs';
import { fakePrefsEngine, renderWithRail, type FakePrefsEngine } from './rail-test-kit';

const WS = 'ws_a';
const CLERK = ['time.read', 'time.write', 'hr.read', 'spesen.submit'];

let caps: ReturnType<typeof useCapabilities> = ALLOW_ALL;
function Reach() {
  caps = useCapabilities();
  return null;
}
const RAIL = (
  <>
    <Reach />
    <nav aria-label="Hauptnavigation">
      <FavouritesRail />
      <MenuSection />
    </nav>
  </>
);
const rowsNow = (): string[] => [...document.querySelectorAll<HTMLElement>('[data-tree-key]')].map((el) => el.dataset.treeKey!);
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
  resetNavPrefsForTests();
});

describe('RED: pages hidden from a person who can use them', () => {
  it.each([
    ['export', ['export', 'read_vat'], 'the MWST-Zahlen download'],
    ['asset-reports', ['read_books'], 'Anlagespiegel, Zugänge and Abgänge'],
    // develop 9c89f0ed4 moved the revaluation from Fremdwährung (now Wechselkurse) into Abschluss.
    ['periods', ['read_books'], 'the revaluation at the end of a period'],
  ])('%s stays in the menu for %j (%s)', (navId, rights) => {
    expect(lockedPagesOf(rights).has(navId)).toBe(false);
  });
});

describe('RED: no page flashes', () => {
  it('an answer without areas (a book without an owner yet) keeps the areas this company showed last', async () => {
    const engine = fakePrefsEngine();
    engine.setCapabilities([...CLERK, 'read_books', 'manage_settings']);
    // The settings answer later than whoami.
    const transport: FakePrefsEngine['transport'] = (action, input) =>
      action === 'settings_list' ? new Promise(() => undefined) : engine.transport(action, input);
    rememberMenu(WS, { rights: [...CLERK, 'read_books', 'manage_settings'], areas: ['personal', 'projekte'] });
    renderWithRail(RAIL, { engine: { ...engine, transport } });
    expect(rowsNow()).toContain('group:projects');
    await waitFor(() => expect(caps.status).toBe('ready'));
    await settle();
    expect(rowsNow()).toContain('group:projects');
  });
});

describe('HELD', () => {
  it('a read that fails keeps the memory, and without one holds nothing back', async () => {
    const failing = (): FakePrefsEngine => {
      const engine = fakePrefsEngine();
      engine.setCapabilities(CLERK);
      engine.refuseSettings();
      return { ...engine, transport: async (a, i) => { if (a === 'whoami') throw new Error('offline'); return engine.transport(a, i); } };
    };
    rememberMenu(WS, { rights: CLERK, areas: ['personal', 'projekte'] });
    const first = renderWithRail(RAIL, { engine: failing() });
    await settle();
    expect(rowsNow()).toContain('group:projects');
    expect(rowsNow()).not.toContain('group:accounting');
    first.unmount();
    window.localStorage.clear();
    resetNavPrefsForTests();
    resetPrefsModuleForTests();
    renderWithRail(RAIL, { engine: failing() });
    await waitFor(() => expect(rowsNow()).toContain('group:accounting'));
  });
});

describe('second look', () => {
  it('RED a real 401 (served mode, the MCP session refused at its opening) forgets the memory', async () => {
    // What the engine really answers without a signed-in subject: 401 on `initialize`. The SDK throws it with `code`.
    const refused = mcpTransportOver(async () => {
      throw Object.assign(new Error('Error POSTing to endpoint: {"ok":false,"error":"missing_subject"}'), { code: 401 });
    });
    const engine = fakePrefsEngine();
    engine.setCapabilities(CLERK);
    engine.refuseSettings();
    rememberMenu(WS, { who: 'person_a', rights: CLERK, areas: ['projekte'] });
    renderWithRail(RAIL, { engine: { ...engine, transport: (a, i) => (a === 'whoami' ? refused(a, i) : engine.transport(a, i)) } });
    await waitFor(() => expect(caps.status).toBe('failed'));
    expect(readSeenMenu(WS)).toBeNull();
    // Added with the repair: off the screen too. Without a memory and an answer nothing is held back.
    await waitFor(() => expect(rowsNow()).toContain('group:accounting'));
  });

  it('HELD another person at this computer: nothing of the one before stays, in any company', async () => {
    rememberMenu(WS, { who: 'person_b', rights: ['read_books'], areas: ['anlagen'] });
    rememberMenu('ws_b', { who: 'person_b', rights: ['read_books'], areas: ['anlagen'] });
    const engine = fakePrefsEngine();
    engine.setCapabilities(CLERK, { areas: ['projekte', 'personal'] });
    engine.refuseSettings();
    renderWithRail(RAIL, { engine });
    await waitFor(() => expect(readSeenMenu(WS)).toEqual({ who: 'person_a', rights: CLERK, areas: ['personal', 'projekte'] }));
    expect(readSeenMenu('ws_b')).toBeNull();
    expect(rowsNow()).not.toContain('group:accounting');
  });
});
