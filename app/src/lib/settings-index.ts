/**
 * D202 point 3: ONE SEARCH INDEX for the Einstellungen and for Cmd K.
 *
 * Built from one `settings_list` read: one entry per workspace setting and one per settings page (the
 * "Seite" rows of an area, owner pick B: "bank" finds the Bank page AND the bank settings). Every word comes
 * from the engine (the presentation file, `src/core/settings/presentation.ts`), so an agent reading
 * `settings_list` and a person typing here find a setting by the same words.
 *
 * MATCHING (R8 of the MCP-first audit): the index builders and the matcher are the engine's own pure modules,
 * `src/core/search/settingsIndex.ts` and `src/core/search/matcher.ts` (the tier scores are in its header),
 * re-exported here under the names they always had. `get_api_catalog { query }` searches with the same code, so
 * the agent and a person find the same setting by the same words; there is no second copy that can drift.
 *
 * D216 W1 (D212 phase A): THE PERSON'S PREFERENCES JOIN THE INDEX (`buildPrefsIndex`), and the matcher is the
 * ONE matcher of the settings field, Cmd K and /search (`search.typo_tolerance`, `one` default).
 *
 * THE CATALOG. `useSettingsCatalog` reads `settings_list` once per workspace and shares the answer between
 * the Einstellungen and the palette. It takes over and reads again after every change of a setting, whoever wrote it
 * (`./live-settings`), whenever the window regains focus or the tab becomes visible, and when a reader mounts on an answer older than
 * half a minute: the owner's search for a setting added after the tab opened (D209's
 * `agent.approve_on_owner_word`, 18.11.2026) found nothing, because the first answer was kept for good.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import { useClient } from './client-context';
import { isErr, type Err } from './client';
import { onLiveChange } from './live-settings';
import { usePref, usePrefsCatalog } from './prefs';
import { HOST_BACKUP_AREA, MINE_LABEL, buildPrefsIndex, buildSettingsIndex, hostBackupEntry, type Locale, type SettingEntryView, type SettingValue, type SettingsCatalog } from '../../../src/core/search/settingsIndex.js';
import type { SettingsIndexEntry } from '../../../src/core/search/matcher.js';

export {
  HOST_BACKUP_KEY,
  MINE_AREA,
  MINE_LABEL,
  SET_NONE,
  buildPrefsIndex,
  buildSettingsIndex,
  hostBackupEntry,
  plainDescription,
  textOf,
  valueWords,
  type Locale,
  type Localised,
  type PrefIndexSource,
  type SettingEntryView,
  type SettingSchema,
  type SettingValue,
  type SettingsAreaEntry,
  type SettingsCatalog,
} from '../../../src/core/search/settingsIndex.js';
export {
  STOP_WORDS,
  TYPO_MIN_LENGTH,
  foldText,
  matchSpan,
  oneEditApart,
  queryTokens,
  searchSettings,
  type SettingsHit,
  type SettingsIndexEntry,
} from '../../../src/core/search/matcher.js';

// --- the shared catalog -----------------------------------------------------------------------------------

type CatalogState = { workspaceId: string | null; catalog: SettingsCatalog | null; error: Err | null; loading: boolean };

let state: CatalogState = { workspaceId: null, catalog: null, error: null, loading: false };
const listeners = new Set<() => void>();
let loader: ((workspaceId: string) => Promise<void>) | null = null;
/** When the catalog in hand was read; a reader mounting on an older one reads again. */
let loadedAt = 0;
/** Every read gets a number; an answer overtaken by a newer read is dropped. */
let readSeq = 0;
const STALE_MS = 30_000;
let refreshBound = false;
let queued: ReturnType<typeof setTimeout> | null = null;

/**
 * Read again when a setting changed (`./live-settings`; the answered value shows before the read is back), and when the
 * person comes back to the window: a setting may have been added or changed meanwhile.
 */
function bindRefresh(): void {
  if (refreshBound || typeof window === 'undefined') return;
  refreshBound = true;
  onLiveChange((change) => {
    if (change.kind !== 'settings' || change.workspaceId !== state.workspaceId) return;
    if (change.setting !== undefined) take(change.setting);
    reloadSettingsCatalog();
  });
  const refresh = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (state.loading) return;
    reloadSettingsCatalog();
  };
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
}

function publish(next: CatalogState) {
  state = next;
  for (const l of listeners) l();
}

/** The value the engine just stored, on the row in hand. */
function take({ key, value, overridden }: { key: string; value: unknown; overridden: boolean }): void {
  const catalog = state.catalog;
  if (catalog === null || !catalog.settings.some((s) => s.key === key)) return;
  publish({ ...state, catalog: { ...catalog, settings: catalog.settings.map((s) => (s.key === key ? { ...s, value: value as SettingValue, overridden } : s)) } });
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Read `settings_list` again, for every reader at once. A write of a setting does this by itself. */
export function reloadSettingsCatalog(): void {
  if (queued !== null) return;
  // One read for a write and for the writer that asks as well: both come in the same task.
  queued = setTimeout(() => {
    queued = null;
    if (loader !== null && state.workspaceId !== null) void loader(state.workspaceId);
  }, 0);
}

/** For tests: forget the cached catalog. */
export function resetSettingsCatalogForTests(): void {
  state = { workspaceId: null, catalog: null, error: null, loading: false };
  loader = null;
  loadedAt = 0;
  if (queued !== null) clearTimeout(queued);
  queued = null;
  hostRow = undefined;
}

/**
 * The one row no verb changes (`hostBackupEntry`): what this TILL does before a database upgrade. Read once per
 * page load from `list_restorable_backups`, because the process was started with it and it cannot change while
 * that process runs. `null` is an answer too (a served instance refuses the read); a read that threw is asked again.
 */
let hostRow: SettingEntryView | null | undefined;

async function readHostRow(client: { call(action: string, input?: Record<string, unknown>): Promise<{ body: unknown }> }): Promise<SettingEntryView | null> {
  if (hostRow !== undefined) return hostRow;
  try {
    const { body } = await client.call('list_restorable_backups', {});
    hostRow = hostBackupEntry(body);
    return hostRow;
  } catch {
    return null;
  }
}

/** The catalog as read, with the fixed row first among the rows of its area (when that area is in the catalog). */
export function withHostRow(catalog: SettingsCatalog | null, row: SettingEntryView | null): SettingsCatalog | null {
  if (catalog === null || row === null || !catalog.areas.some((a) => a.id === HOST_BACKUP_AREA)) return catalog;
  return { ...catalog, settings: [row, ...catalog.settings.filter((s) => s.key !== row.key)] };
}

export function parseCatalog(body: unknown): SettingsCatalog | null {
  const b = body as Partial<SettingsCatalog> | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.settings)) return null;
  return { settings: b.settings, unanswered: Array.isArray(b.unanswered) ? b.unanswered : [], areas: Array.isArray(b.areas) ? b.areas : [] };
}

/** The settings of a workspace, read once and shared; `reload` reads again. */
export function useSettingsCatalog(workspaceId: string | null): { catalog: SettingsCatalog | null; error: Err | null; loading: boolean; reload: () => void } {
  const client = useClient();
  const snapshot = useSyncExternalStore(subscribe, () => state);
  const load = useCallback(
    async (ws: string) => {
      const mine = (readSeq += 1);
      publish({ ...state, workspaceId: ws, loading: true, ...(state.workspaceId !== ws ? { catalog: null, error: null } : {}) });
      const [{ body }, host] = await Promise.all([client.call('settings_list', { workspaceId: ws }), readHostRow(client)]);
      if (state.workspaceId !== ws || mine !== readSeq) return;
      if (isErr(body)) {
        publish({ workspaceId: ws, catalog: state.catalog, error: body, loading: false });
        return;
      }
      loadedAt = Date.now();
      publish({ workspaceId: ws, catalog: withHostRow(parseCatalog(body), host), error: null, loading: false });
    },
    [client],
  );
  useEffect(() => {
    loader = load;
    bindRefresh();
    if (workspaceId === null) return;
    const stale = state.catalog !== null && Date.now() - loadedAt > STALE_MS;
    if (state.workspaceId !== workspaceId || ((state.catalog === null || stale) && !state.loading)) void load(workspaceId);
  }, [workspaceId, load]);
  const mine = snapshot.workspaceId === workspaceId;
  return {
    catalog: mine ? snapshot.catalog : null,
    error: mine ? snapshot.error : null,
    loading: !mine || snapshot.loading,
    reload: () => {
      if (workspaceId !== null) void load(workspaceId);
    },
  };
}

/**
 * The index a reader searches (the palette, /search): the workspace settings and, since D216 W1, the person's
 * preferences, from the one `settings_list` and the one `prefs_list` the Studio already holds.
 */
export function useSettingsIndex(workspaceId: string | null, locale: Locale): SettingsIndexEntry[] {
  const { catalog } = useSettingsCatalog(workspaceId);
  const { prefs } = usePrefsCatalog();
  // The preference store answers a fresh array on every read, so the index keys on what the entries say (each
  // key and its value), never on the array: a new array with the same words builds nothing again (and an effect
  // that stored the index would loop).
  const prefsKey = prefs === null ? '' : prefs.map((p) => `${p.key}=${String(p.value)}`).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => [...(catalog === null ? [] : buildSettingsIndex(catalog, locale)), ...(workspaceId === null ? [] : buildPrefsIndex(prefs ?? [], locale, MINE_LABEL))], [catalog, prefsKey, locale, workspaceId]);
}

/** D216 W1: the person's `search.typo_tolerance` as the matcher's option (one typo from five letters by default). */
export function useSearchOptions(): { typos: boolean } {
  const [typo] = usePref<string>('search.typo_tolerance');
  return { typos: typo !== 'off' };
}
