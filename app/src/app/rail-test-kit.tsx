/**
 * The rail's test kit (D178): a fake preference engine and one harness that mounts the rail the way the
 * Shell does (client, workspace, the ONE preference store, the router, the rail's model).
 *
 * The fake engine keeps one value per (scope, key) the way `prefs_set` / `prefs_reset` do over the real
 * registry: a `person` preference is one value for the actor, a `workspace` one is kept per workspace.
 * So a test reads what the engine would answer (a pin made in workspace A is absent in B) rather than a
 * canned body that agrees with the store by construction. Every other action answers the quiet
 * `{ ok: true, total: 0 }` the rail's badges read as "nothing waiting". SYNTHETIC BY CONSTRUCTION.
 *
 * Not a test file itself: the rail suites import it.
 */
import type { ReactElement, ReactNode } from 'react';
import { render } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../lib/client';
import { PrefsProvider, type PrefValue } from '../lib/prefs';
import { PREF_DEFS } from '../../../src/core/customization/prefDefs/index.js';
import { BETRIEBSART_DEFS, BOOK_AREAS, betriebsartSettings, bookAreaKey } from '../../../src/core/settings/bookAreas.js';
import { resetSettingsCatalogForTests } from '../lib/settings-index';
import { ThemeProvider, type Theme } from './theme';
import { CapabilitiesProvider } from '../lib/CapabilitiesProvider';
import { WorkspaceProvider } from './workspace';
import { RailStateProvider } from './nav-prefs';

export interface FakePrefsEngine {
  transport: Transport;
  calls: { action: string; input: Record<string, unknown> }[];
  /** The stored value of `key` for `workspaceId` (a person key ignores the workspace), or undefined. */
  get: (workspaceId: string, key: string) => PrefValue | undefined;
  /** Store a value directly, as if an earlier session had set it. */
  put: (workspaceId: string, key: string, value: PrefValue) => void;
  /**
   * D257: store a WORKSPACE SETTING (an `areas.<id>` switch), answered by `settings_list` as the real verb does.
   * A workspace with no stored setting keeps the quiet answer, so the rail reads the registry defaults.
   */
  putSetting: (workspaceId: string, key: string, value: boolean | string | number) => void;
  /**
   * D260: answer `whoami` with these capabilities (the area switches' padlock without `manage_settings`). Until called,
   * `whoami` keeps the quiet answer, which the Studio reads as "allowed".
   */
  setCapabilities: (capabilities: readonly string[], book?: { areas?: readonly string[]; lockedPages?: 'show' }) => void;
  /** Whether `setCapabilities` was called: `renderWithRail` then mounts the one `CapabilitiesProvider` around the rail, as the Shell does. */
  hasCapabilities: () => boolean;
  /** start-1: refuse `settings_list`, as the engine does for a person who may not read the settings. */
  refuseSettings: () => void;
  /** D260: answer `attention_summary` with these per-route counts (what waits on each page). */
  putRoutes: (routes: readonly { route: string; count: number }[]) => void;
  /** D260: answer `config_standards` / `config_diff` / `config_apply` for the Betriebsart packages (D257). */
  enableBetriebsarten: () => void;
  /** D260: answer `list_vendor_bills` with these bills (the open supplier bills Kreditoren counts). */
  putVendorBills: (bills: readonly { id: string; status: string; openMinor: number }[]) => void;
  /** Refuse the next `prefs_set` with `code`. */
  refuseNext: (code: string) => void;
  /** Refuse every `prefs_set` with `code` until called with null. */
  refuseAll: (code: string | null) => void;
}

/** D257: every area of the book on, the menu as "Alle Bereiche" shows it (with `nav.menu_scope = all`). */
export function showEveryArea(engine: FakePrefsEngine, workspaceId: string): void {
  for (const area of BOOK_AREAS) engine.putSetting(workspaceId, bookAreaKey(area), true);
}

export function fakePrefsEngine(): FakePrefsEngine {
  // D257: the rail reads the book's areas from the shared settings catalog, a module-level cache. A new engine is
  // a new world: forget the last test's answer, or its areas leak into this one.
  resetSettingsCatalogForTests();
  const stored = new Map<string, PrefValue>();
  const settings = new Map<string, Map<string, boolean | string | number>>();
  const calls: FakePrefsEngine['calls'] = [];
  let refuseOnce: string | null = null;
  let refuseAlways: string | null = null;
  let capabilities: readonly string[] | null = null;
  let book: { areas?: readonly string[]; lockedPages?: 'show' } = {};
  let settingsRefused = false;
  let routes: readonly { route: string; count: number }[] | null = null;
  let betriebsarten = false;
  let vendorBills: readonly { id: string; status: string; openMinor: number }[] | null = null;
  const putSetting = (workspaceId: string, key: string, value: boolean | string | number): void => {
    const mine = settings.get(workspaceId) ?? new Map<string, boolean | string | number>();
    mine.set(key, value);
    settings.set(workspaceId, mine);
  };
  const slot = (workspaceId: string, key: string): string => {
    const def = PREF_DEFS.find((d) => d.key === key);
    return def?.scope === 'workspace' ? `${workspaceId}|${key}` : key;
  };
  const view = (workspaceId: string, key: string) => {
    const def = PREF_DEFS.find((d) => d.key === key)!;
    const has = stored.has(slot(workspaceId, key));
    return {
      key,
      value: has ? stored.get(slot(workspaceId, key))! : def.default,
      default: def.default,
      isDefault: !has,
      stale: false,
      scope: def.scope,
      schema: def.schema,
      area: def.area,
      label: def.label,
      description: def.description,
      valueLabels: def.valueLabels ?? null,
      updatedAt: has ? '2026-10-21T08:00:00.000Z' : null,
    };
  };
  const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const workspaceId = String(input.workspaceId ?? '');
    if (action === 'prefs_list') {
      const areas = PREF_DEFS.map((d) => d.area).filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i);
      return ok({ prefs: PREF_DEFS.map((d) => view(workspaceId, d.key)), areas });
    }
    if (action === 'settings_list' && settingsRefused) {
      return { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_books' } };
    }
    if (action === 'settings_list' && settings.has(workspaceId)) {
      const rows = [...settings.get(workspaceId)!].map(([key, value]) => ({ key, value }));
      return ok({ settings: rows, unanswered: [], areas: [] });
    }
    // D260: the book's area switches are workspace settings the menu editor writes; other settings keep the quiet answer.
    if (action === 'settings_set' && typeof input.key === 'string' && input.key.startsWith('areas.')) {
      putSetting(workspaceId, input.key, input.value as boolean);
      return ok({ key: input.key, value: input.value });
    }
    if (action === 'whoami' && capabilities !== null) {
      return ok({ actor: 'person_a', provisioned: true, isMember: true, memberId: 'm_1', userId: 'u_1', role: 'custom', capabilities: [...capabilities], ...book });
    }
    if (action === 'attention_summary' && routes !== null) {
      const total = routes.reduce((s, r) => s + r.count, 0);
      return ok({ visibleQueues: 1, total, top: [], routes: [...routes] });
    }
    if (action === 'list_vendor_bills' && vendorBills !== null) {
      return ok({ bills: vendorBills.map((b) => ({ ...b, currency: 'CHF', vendorName: null, dueDate: null, overdue: false })) });
    }
    if (betriebsarten && action === 'config_standards') {
      return ok({ standards: BETRIEBSART_DEFS.map((b) => ({ meta: { id: b.packageId } })) });
    }
    if (betriebsarten && action === 'config_diff') return ok({ previewSha256: 'sha_synthetic' });
    if (betriebsarten && action === 'config_apply') {
      const id = (input.package as { meta?: { id?: string } } | undefined)?.meta?.id;
      const def = BETRIEBSART_DEFS.find((b) => b.packageId === id);
      if (def === undefined) return { status: 422, body: { ok: false, error: 'unknown_package' } };
      for (const [key, value] of Object.entries(betriebsartSettings(def))) putSetting(workspaceId, key, value);
      return ok({ applied: true });
    }
    if (action === 'prefs_set') {
      const code = refuseOnce ?? refuseAlways;
      if (code !== null) {
        refuseOnce = null;
        return { status: 422, body: { ok: false, error: code } };
      }
      const key = input.key as string;
      const previous = view(workspaceId, key).value;
      stored.set(slot(workspaceId, key), input.value as PrefValue);
      return ok({ key, value: input.value, previousValue: previous, isDefault: false, changed: true });
    }
    if (action === 'prefs_reset') {
      const keys =
        input.key !== undefined ? [input.key as string] : PREF_DEFS.filter((d) => d.area.id === input.area).map((d) => d.key);
      const reset = keys.filter((k) => stored.delete(slot(workspaceId, k)));
      return ok({ reset, changed: reset.length > 0 });
    }
    return ok({ total: 0 });
  };
  return {
    transport,
    calls,
    get: (workspaceId, key) => stored.get(slot(workspaceId, key)),
    put: (workspaceId, key, value) => {
      stored.set(slot(workspaceId, key), value);
    },
    putSetting,
    setCapabilities: (list, menu = {}) => {
      capabilities = list;
      book = menu;
    },
    hasCapabilities: () => capabilities !== null,
    refuseSettings: () => {
      settingsRefused = true;
    },
    putRoutes: (list) => {
      routes = list;
    },
    enableBetriebsarten: () => {
      betriebsarten = true;
    },
    putVendorBills: (bills) => {
      vendorBills = bills;
    },
    refuseNext: (code) => {
      refuseOnce = code;
    },
    refuseAll: (code) => {
      refuseAlways = code;
    },
  };
}

/** Shows the router's location, so a test can assert where a click went. */
export function LocationProbe() {
  const location = useLocation();
  return <div data-testid="loc">{location.pathname}</div>;
}

/**
 * Mount `children` inside the rail's providers at `path`, on workspace `workspaceId`, against `engine`.
 * The rail's model is computed by the real `RailStateProvider`, so every component under it reads the
 * same answer the Shell's do.
 */
export function renderWithRail(
  children: ReactNode,
  {
    path = '/overview',
    workspaceId = 'ws_a',
    engine = fakePrefsEngine(),
    theme = 'light' as Theme,
  }: { path?: string; workspaceId?: string | null; engine?: FakePrefsEngine; theme?: Theme } = {},
): ReturnType<typeof render> & { engine: FakePrefsEngine } {
  const inOneProvider = (rail: ReactElement): ReactElement => (engine.hasCapabilities() ? <CapabilitiesProvider>{rail}</CapabilitiesProvider> : rail);
  const tree: ReactElement = (
    <ThemeProvider initialTheme={theme}>
      <I18nProvider>
        <TillClientProvider client={new TillClient(engine.transport)}>
          <WorkspaceProvider initialId={workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <Routes>
                  <Route
                    path="*"
                    element={inOneProvider(
                      <RailStateProvider>
                        {children}
                        <LocationProbe />
                      </RailStateProvider>,
                    )}
                  />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </TillClientProvider>
      </I18nProvider>
    </ThemeProvider>
  );
  return { ...render(tree), engine };
}
