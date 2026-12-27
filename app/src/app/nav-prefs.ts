/**
 * The rail's personal state and looks (D118 A1/A3/A4, rebuilt on the engine preferences by D178).
 *
 * WHERE IT LIVES. Until D178 the pins, the open groups and the rail width sat in `localStorage` per
 * workspace (`till-nav-*`), so a second browser lost them and no agent could read them. They are now G00
 * §10 preferences in the `nav` area (`src/core/customization/prefDefs/nav.ts`), read and written through
 * `usePref`, which holds the ONE preference store of the Studio:
 *   - `person` scope, the same in every workspace: `nav.favourite_style`, `nav.active_rule`,
 *     `nav.group_header_style` (the looks, D178 points 15 to 17);
 *   - `workspace` scope, per person per workspace: `nav.favourites`, `nav.expanded`, `nav.sections`,
 *     `nav.menu_layout`, `nav.rail`.
 * The old browser keys move into the engine ONCE (`useLegacyNavImport`, `importLegacyPref`).
 *
 * A REFUSED WRITE NEVER BREAKS THE RAIL. A rail that cannot remember its open groups still navigates:
 * every hook here keeps a value the engine refused for the rest of the session (the preference store
 * would otherwise roll it back under the person's pointer), and reports the refusal on `error` so a
 * surface that should say so (the Favoriten lane, the menu editor) can.
 *
 * ONE MODEL FOR THE WHOLE RAIL. `RailStateProvider` reads every one of these once and computes the one
 * answer the lane, the tree, the editor and the icon strip all render from: the personal tree, the
 * resolved favourites, the folded sections and the ONE active row (`resolveRailActive`, nav.ts). Before
 * D178 the lane and the tree each matched the URL on their own and both lit for a pinned page.
 */
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useLocation } from 'react-router-dom';

import { importLegacyPref, PREF_CACHE_KEY, usePref, usePrefsStore, type PrefValue } from '../lib/prefs';
import type { Err } from '../lib/client';
import {
  bookHiddenRows,
  isCanonicalMenuLayout,
  type AssetsMenuPlace,
  normalizeMenuLayout,
  personalNavTree,
  resolveNavTree,
  resolveOpenTopGroup,
  resolveRailActive,
  resolveSectionLocation,
  surfaceByNavId,
  type ActiveRule,
  MENU_SCOPES,
  type MenuLayout,
  type MenuScope,
  type NavGroup,
  type NavItem,
  type RailActive,
  type RailLocation,
} from './nav';
import { useWorkspaceId } from './workspace';
import { useAssetsMenuPlace, useBookAreas, useContainersInMenu } from './book-areas';
import { useMenuAccess, useRememberMenu } from './menu-access';
import { useEinrichtenMenuHidden } from '../surfaces/Einrichten/visibility';

// --- The preference keys and the legacy browser keys ----------------------------------------------

export const NAV_PREF = {
  favouriteStyle: 'nav.favourite_style',
  activeRule: 'nav.active_rule',
  groupHeaderStyle: 'nav.group_header_style',
  favourites: 'nav.favourites',
  expanded: 'nav.expanded',
  sections: 'nav.sections',
  menuLayout: 'nav.menu_layout',
  rail: 'nav.rail',
  sectionHeaders: 'nav.section_headers',
  menuScope: 'nav.menu_scope',
  groupOpen: 'nav.group_open',
  groupRemember: 'nav.group_remember',
  groupCue: 'nav.group_cue',
  favouritesView: 'nav.favourites_view',
  favouriteHover: 'nav.favourite_hover',
  counts: 'nav.counts',
  foldedCount: 'nav.folded_count',
  favouriteCountTwice: 'nav.favourite_count_twice',
  iconWords: 'nav.icon_words',
  phone: 'nav.phone',
  phoneBar: 'nav.phone_bar',
  editEntry: 'nav.edit_entry',
  editorOffAreas: 'nav.editor_off_areas',
} as const;

/** The D118 browser key prefixes, read once per workspace by the legacy import and then cleared. */
export const NAV_EXPANDED_KEY_PREFIX = 'till-nav-expanded:';
export const NAV_FAVOURITES_KEY_PREFIX = 'till-nav-favourites:';
export const NAV_RAIL_KEY_PREFIX = 'till-nav-rail:';

/** How a favourite row is drawn (D178 point 15). */
export type FavouriteStyle = 'icon_star' | 'star_only' | 'icon_only';
/** How a section or group header is set (D178 point 17). */
export type GroupHeaderStyle = 'text_14_bold' | 'icon_14' | 'label_12';
/** D211: several top-level groups open at once (`many`), or D135's accordion (`one`). */
export type GroupOpen = 'many' | 'one';
/** D222: how the pages of an open group show they belong to it. */
export type GroupCue = 'indent' | 'line' | 'tint' | 'flush';
/** D222: the Favoriten section: a list that folds to icons, a list that folds to its title, or icons. */
export type FavouritesView = 'fold' | 'list' | 'icons';
/** D261: what a favourite does under the pointer: `calm` (the 03.12 pick) or the D178 `grip`. */
export type FavouriteHover = 'calm' | 'grip';
export const FAVOURITE_HOVERS: readonly FavouriteHover[] = ['calm', 'grip'];
/** D222: which rows carry the count of what waits for them. */
export type NavCounts = 'all' | 'pending_only' | 'none';
export const GROUP_CUES: readonly GroupCue[] = ['indent', 'line', 'tint', 'flush'];
export const FAVOURITES_VIEWS: readonly FavouritesView[] = ['fold', 'list', 'icons'];
export const NAV_COUNTS: readonly NavCounts[] = ['all', 'pending_only', 'none'];

const FAVOURITE_STYLES: readonly FavouriteStyle[] = ['icon_star', 'star_only', 'icon_only'];
const ACTIVE_RULES: readonly ActiveRule[] = ['favourite', 'tree', 'both_soft'];
const HEADER_STYLES: readonly GroupHeaderStyle[] = ['text_14_bold', 'icon_14', 'label_12'];
const GROUP_OPEN: readonly GroupOpen[] = ['many', 'one'];
const GROUP_REMEMBER = ['session', 'stored'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

// --- Parsers: what the engine (or an old browser) holds, read defensively --------------------------

/** The longest alias a favourite may carry: a label in a 240px rail, not a paragraph. */
export const MAX_ALIAS_LENGTH = 60;

/**
 * One pinned favourite: the `navId` of the catalog surface it points at, and an OPTIONAL per-user
 * alias. The alias shows IN PLACE of the canonical label in the Favoriten lane ONLY; the canonical name
 * always survives as the row's tooltip and as the tree's label (D118 A3).
 */
export interface NavFavourite {
  navId: string;
  alias?: string;
}

/** The stored favourites: an ORDERED list. Order is the user's reorder, top to bottom. */
export type NavFavourites = readonly NavFavourite[];

/** Read a favourites value: an array of `{ navId, alias? }`; duplicates, non-records and pins of a
 *  surface this build does not know are dropped (validated against the catalog on every read), a blank
 *  alias cleared, an alias over the limit cut. Anything else reads as "nothing pinned". */
export function parseNavFavourites(value: unknown): NavFavourite[] {
  if (!Array.isArray(value)) return [];
  const out: NavFavourite[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const navId = entry.navId;
    if (typeof navId !== 'string' || seen.has(navId) || surfaceByNavId(navId) === undefined) continue;
    seen.add(navId);
    const rawAlias = entry.alias;
    const alias = typeof rawAlias === 'string' ? rawAlias.trim().slice(0, MAX_ALIAS_LENGTH) : '';
    out.push(alias.length > 0 ? { navId, alias } : { navId });
  }
  return out;
}

/** A user's explicit expand/collapse choices: node navId to the state the user toggled it into. */
export type NavOverrides = Record<string, boolean>;

/** Read an overrides value: a flat object of booleans; anything else reads as "nothing remembered". */
export function parseNavOverrides(value: unknown): NavOverrides {
  if (!isRecord(value)) return {};
  const out: NavOverrides = {};
  for (const [key, flag] of Object.entries(value)) if (typeof flag === 'boolean') out[key] = flag;
  return out;
}

/** The two folding sections of the rail (D178): which are folded away. */
export interface NavSections {
  favourites: boolean;
  menu: boolean;
}

export function parseNavSections(value: unknown): NavSections {
  const rec = isRecord(value) ? value : {};
  return { favourites: rec.favourites === true, menu: rec.menu === true };
}

/** Only the folded flags are stored, so unfolding both returns to the default `{}`. */
function serialiseSections(sections: NavSections): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (sections.favourites) out.favourites = true;
  if (sections.menu) out.menu = true;
  return out;
}

/** The rail's width bounds and its snapping widths (A4). */
export const RAIL_MIN_WIDTH = 200;
export const RAIL_MAX_WIDTH = 400;
/** Wide enough for the longest page name at its group's indent, in both languages (D222; 278px since the ui-audit of
 *  22.12.2026: at 256 "Abschreibungsläufe" and "Anlagenabstimmung" were cut one level deeper). `nav-labels.test.ts`
 *  holds it against the names. A width the person dragged stays theirs. */
export const RAIL_DEFAULT_WIDTH = 278;
export const RAIL_ICON_WIDTH = 56;
/** D222: the folded rail with each icon's word under it (`nav.icon_words = on`, the default). */
export const RAIL_WORDS_WIDTH = 80;

/** The persisted rail geometry: the last EXPANDED width (kept while collapsed) and the icon mode. */
export interface RailPrefs {
  width: number;
  collapsed: boolean;
}

/** Clamp a candidate width into the allowed range, rounding to a whole pixel; non-finite reads as default. */
export function clampRailWidth(width: number): number {
  if (!Number.isFinite(width)) return RAIL_DEFAULT_WIDTH;
  return Math.min(RAIL_MAX_WIDTH, Math.max(RAIL_MIN_WIDTH, Math.round(width)));
}

/** Read a rail geometry: an out-of-range width is re-clamped, anything malformed reads as the default. */
export function parseRailPrefs(value: unknown): RailPrefs {
  if (!isRecord(value)) return { width: RAIL_DEFAULT_WIDTH, collapsed: false };
  return {
    width: typeof value.width === 'number' ? clampRailWidth(value.width) : RAIL_DEFAULT_WIDTH,
    collapsed: typeof value.collapsed === 'boolean' ? value.collapsed : false,
  };
}

/** A raw `localStorage` string as JSON, or undefined. The legacy import's first step. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

// --- The one-time legacy import (D178 point 7, G00 §10.5) ------------------------------------------

/** The legacy parsers: a value that does not parse is discarded, one that does is moved once. */
export function parseLegacyFavourites(raw: string): PrefValue | undefined {
  const parsed = parseJson(raw);
  return Array.isArray(parsed) ? (parseNavFavourites(parsed) as unknown as PrefValue) : undefined;
}

export function parseLegacyOverrides(raw: string): PrefValue | undefined {
  const parsed = parseJson(raw);
  return isRecord(parsed) ? parseNavOverrides(parsed) : undefined;
}

export function parseLegacyRail(raw: string): PrefValue | undefined {
  const parsed = parseJson(raw);
  return isRecord(parsed) ? (parseRailPrefs(parsed) as unknown as PrefValue) : undefined;
}

/** The workspaces whose legacy keys this tab already queued (the import is once, not once per render). */
const importedWorkspaces = new Set<string>();

/** Move one workspace's D118 browser keys into the engine, once. Answers when all three settled. */
export function importLegacyNavPrefs(workspaceId: string): Promise<unknown> {
  importedWorkspaces.add(workspaceId);
  return Promise.all([
    importLegacyPref(NAV_PREF.favourites, `${NAV_FAVOURITES_KEY_PREFIX}${workspaceId}`, parseLegacyFavourites),
    importLegacyPref(NAV_PREF.expanded, `${NAV_EXPANDED_KEY_PREFIX}${workspaceId}`, parseLegacyOverrides),
    importLegacyPref(NAV_PREF.rail, `${NAV_RAIL_KEY_PREFIX}${workspaceId}`, parseLegacyRail),
  ]);
}

/** Run the legacy import for the open workspace, once per workspace per tab. */
export function useLegacyNavImport(): void {
  const workspaceId = useWorkspaceId();
  useEffect(() => {
    if (workspaceId === null || importedWorkspaces.has(workspaceId)) return;
    void importLegacyNavPrefs(workspaceId);
  }, [workspaceId]);
}

/** Test seam: forget which workspaces were imported, the palette's mirror and the menu editor's toast. */
export function resetNavPrefsForTests(): void {
  importedWorkspaces.clear();
  liveFavourites.clear();
  menuToastState = { toast: null, panels: 0 };
}

// --- The menu editor's undo toast (D260 point 5) ---------------------------------------------------

/**
 * D260: an area switched on or off for the whole book says what it did with Rückgängig, and so does what was refused. A
 * change of the person's own menu says nothing (owner, 24.12.2026: a stored view is never announced). Both doors write here (the pencil's editor in the rail, the topic "Menü und Bereiche"), so
 * the toast outlives the editor that raised it ("Fertig" does not swallow the undo). ONE toast shows: the panel's
 * when a panel is mounted, else the rail's.
 */
export interface MenuToast {
  /** Bumped per toast, so a new one restarts its timer. */
  id: number;
  text: string;
  /** Rückgängig, or null for a toast that only tells (the second click that switches an area off). */
  undo: (() => void) | null;
}

let menuToastState: { toast: MenuToast | null; panels: number } = { toast: null, panels: 0 };
let menuToastSeq = 0;
const menuToastListeners = new Set<() => void>();

function publishMenuToast(next: { toast: MenuToast | null; panels: number }): void {
  menuToastState = next;
  for (const l of menuToastListeners) l();
}

/** Show a toast; a later one replaces it. */
export function showMenuToast(text: string, undo: (() => void) | null): void {
  menuToastSeq += 1;
  publishMenuToast({ ...menuToastState, toast: { id: menuToastSeq, text, undo } });
}

/** Close the toast, or only toast `id` when given (its timer must not close a newer one). */
export function clearMenuToast(id?: number): void {
  if (menuToastState.toast === null || (id !== undefined && menuToastState.toast.id !== id)) return;
  publishMenuToast({ ...menuToastState, toast: null });
}

/** A panel mounts as the toast's host; answers its unmount. */
export function claimMenuToastPanel(): () => void {
  publishMenuToast({ ...menuToastState, panels: menuToastState.panels + 1 });
  return () => publishMenuToast({ ...menuToastState, panels: Math.max(0, menuToastState.panels - 1) });
}

function subscribeMenuToast(listener: () => void): () => void {
  menuToastListeners.add(listener);
  return () => menuToastListeners.delete(listener);
}

/** The toast and whether a panel hosts it. */
export function useMenuToast(): { toast: MenuToast | null; panels: number } {
  return useSyncExternalStore(subscribeMenuToast, () => menuToastState, () => menuToastState);
}

// --- The session-keeping preference hook -----------------------------------------------------------

/**
 * One rail preference, parsed, with a write that never breaks the rail. `set` takes a value or an
 * updater over the CURRENT value (so two quick clicks compose); the store shows it at once; when the
 * engine refuses it, the value is kept for this session (keyed to the workspace) and `error` names
 * the refusal. The next write starts clean.
 */
function useNavPref<T>(
  key: string,
  parse: (value: unknown) => T,
  serialise: (value: T) => PrefValue,
): { value: T; set: (next: T | ((current: T) => T)) => void; error: Err | null; isDefault: boolean; reset: (seen?: (was: T) => void) => void } {
  const workspaceId = useWorkspaceId();
  const [raw, setRaw, meta] = usePref<PrefValue>(key);
  const store = usePrefsStore();
  const parsed = useMemo(() => parse(raw), [raw, parse]);
  const [kept, setKept] = useState<{ ws: string | null; value: T } | null>(null);
  const value = kept !== null && kept.ws === workspaceId ? kept.value : parsed;
  const latest = useRef(value);
  latest.current = value;
  // A refused write stays on screen, and the next one writes it whole. Never what was drawn while nothing could be read.
  const refused = useRef(false);
  refused.current = value !== parsed;
  const known = useRef(true);
  known.current = meta.status === 'ready';

  const set = useCallback(
    (next: T | ((current: T) => T)): void => {
      // As of the click: what was drawn before the first answer is never what is stored.
      const sure = known.current;
      const step = typeof next === 'function' ? (next as (current: T) => T) : null;
      const resolved = step === null ? (next as T) : step(latest.current);
      latest.current = resolved;
      setKept(null);
      // By what to do, so it holds on what is stored too (a change made before the first answer).
      void setRaw(step === null || refused.current ? serialise(resolved) : (now) => serialise(step(parse(now)))).then((accepted) => {
        if (!accepted && sure) setKept({ ws: workspaceId, value: resolved });
      });
    },
    [setRaw, parse, serialise, workspaceId],
  );
  const { reset: resetRaw } = meta;
  /** `seen` hears what stood there, for a way back. */
  const reset = useCallback(
    (seen?: (was: T) => void): void => {
      const shown = latest.current;
      const whole = store === null || refused.current;
      setKept(null);
      if (whole) seen?.(shown);
      if (store === null) return void resetRaw();
      void store.change((at) => {
        if (!whole) seen?.(parse(at.get(key)));
        at.reset(key);
      });
    },
    [store, resetRaw, parse, key],
  );
  return { value, set, error: meta.error, isDefault: meta.isDefault, reset };
}

/** A `person` look: an enum read defensively (a value this build does not know reads as the default). */
function useLook<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const [value] = usePref<PrefValue>(key);
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** The looks (D178 points 15 to 17, D210 the section headings and the menu scope). */
export function useNavLook(): {
  favouriteStyle: FavouriteStyle;
  activeRule: ActiveRule;
  groupHeaderStyle: GroupHeaderStyle;
  /** The Favoriten title (D222: on by default, `nav.section_headers` = `favourites` or `shown`). */
  sectionHeaders: boolean;
  /** The Menü title (only `nav.section_headers` = `shown`). */
  menuHeader: boolean;
  groupCue: GroupCue;
  favouritesView: FavouritesView;
  /** D261: `calm` (row tint, Mehr in the count's slot, hold to drag) or the D178 `grip`. */
  favouriteHover: FavouriteHover;
  counts: NavCounts;
  foldedCount: 'sum' | 'none';
  /** D276: a favourite's count also on its row in the opened group (`on`, the default), or once in Favoriten (D222). */
  favouriteCountTwice: boolean;
  iconWords: boolean;
  phone: 'bar' | 'drawer';
  menuScope: MenuScope;
  groupOpen: GroupOpen;
  /** Whether opened groups are saved (`stored`) or kept for this visit only (`session`, the default). */
  groupRemember: 'session' | 'stored';
  /** D260: the pencil in the menu head (`pencil`, the default) or only the view menu's entry (`view_menu`). */
  editEntry: 'pencil' | 'view_menu';
  /** D260: the pages of a switched-off area stand dimmed in the editor (`dim`, the default) or stay out (`hidden`). */
  editorOffAreas: 'dim' | 'hidden';
} {
  const headers = useLook(NAV_PREF.sectionHeaders, ['favourites', 'hidden', 'shown'] as const, 'favourites');
  return {
    // D210: the icon alone is the default; the gold star spent the accent on decoration.
    favouriteStyle: useLook(NAV_PREF.favouriteStyle, FAVOURITE_STYLES, 'icon_only'),
    activeRule: useLook(NAV_PREF.activeRule, ACTIVE_RULES, 'favourite'),
    // D201: `icon_14` (an icon on every row, group headers included) is the default.
    groupHeaderStyle: useLook(NAV_PREF.groupHeaderStyle, HEADER_STYLES, 'icon_14'),
    // D222: the Favoriten title by default (D210's `hidden` and both titles stay values), and the compact menu.
    sectionHeaders: headers !== 'hidden',
    menuHeader: headers === 'shown',
    groupCue: useLook(NAV_PREF.groupCue, GROUP_CUES, 'indent'),
    favouritesView: useLook(NAV_PREF.favouritesView, FAVOURITES_VIEWS, 'fold'),
    favouriteHover: useLook(NAV_PREF.favouriteHover, FAVOURITE_HOVERS, 'calm'),
    counts: useLook(NAV_PREF.counts, NAV_COUNTS, 'all'),
    foldedCount: useLook(NAV_PREF.foldedCount, ['sum', 'none'] as const, 'sum'),
    favouriteCountTwice: useLook(NAV_PREF.favouriteCountTwice, ['on', 'off'] as const, 'on') === 'on',
    iconWords: useLook(NAV_PREF.iconWords, ['on', 'off'] as const, 'on') === 'on',
    phone: useLook(NAV_PREF.phone, ['bar', 'drawer'] as const, 'bar'),
    menuScope: useLook(NAV_PREF.menuScope, MENU_SCOPES, 'compact'),
    // D211: groups stay open until the person closes them; `one` is D135's accordion.
    groupOpen: useLook(NAV_PREF.groupOpen, GROUP_OPEN, 'many'),
    groupRemember: useLook(NAV_PREF.groupRemember, GROUP_REMEMBER, 'session'),
    editEntry: useLook(NAV_PREF.editEntry, ['pencil', 'view_menu'] as const, 'pencil'),
    editorOffAreas: useLook(NAV_PREF.editorOffAreas, ['dim', 'hidden'] as const, 'dim'),
  };
}

const asPref = <T,>(value: T): PrefValue => value as unknown as PrefValue;

// --- Favourites (A3, D178 point 15) ------------------------------------------------------------------

/**
 * The palette's mirror of the pins, per workspace (the Favoriten section of the command palette reads
 * them synchronously, outside React). Updated by every rail render that knows them.
 */
const liveFavourites = new Map<string, NavFavourite[]>();

/**
 * The pins of `workspaceId`, synchronously: the rail's live value, else the preference store's boot
 * cache (the engine's last answer), else the D118 browser key not yet imported. Never throws.
 */
export function readNavFavourites(workspaceId: string | null): NavFavourite[] {
  const scope = workspaceId ?? 'global';
  const live = liveFavourites.get(scope);
  if (live !== undefined) return live;
  try {
    if (workspaceId !== null) {
      const cache = parseJson(window.localStorage.getItem(PREF_CACHE_KEY) ?? 'null');
      const ws = isRecord(cache) && isRecord(cache.ws) ? cache.ws[workspaceId] : undefined;
      if (isRecord(ws) && NAV_PREF.favourites in ws) return parseNavFavourites(ws[NAV_PREF.favourites]);
    }
    const legacy = window.localStorage.getItem(`${NAV_FAVOURITES_KEY_PREFIX}${scope}`);
    return legacy === null ? [] : parseNavFavourites(parseJson(legacy));
  } catch {
    return [];
  }
}

const NO_PAGES: ReadonlySet<string> = new Set();

const serialiseFavourites = (f: NavFavourite[]): PrefValue => asPref(f);

/**
 * The favourites lane's state. `pin` lands a new pin at the END; `move` is the WCAG 2.5.7 keyboard and
 * single-pointer reorder; `reorder` is the drag commit; `setAlias` sets or clears the rename.
 */
export function useNavFavourites(heldBack: ReadonlySet<string> = NO_PAGES): {
  favourites: NavFavourite[];
  isFavourite: (navId: string) => boolean;
  pin: (navId: string) => void;
  unpin: (navId: string) => void;
  toggleFavourite: (navId: string) => void;
  move: (navId: string, direction: 'up' | 'down') => void;
  reorder: (fromIndex: number, toIndex: number) => void;
  setAlias: (navId: string, alias: string | null) => void;
  /** D260: put back a whole earlier list (the menu editor's Rückgängig). */
  replace: (next: NavFavourite[] | ((current: NavFavourite[]) => NavFavourite[])) => void;
  error: Err | null;
} {
  const workspaceId = useWorkspaceId();
  const { value: favourites, set, error } = useNavPref(NAV_PREF.favourites, parseNavFavourites, serialiseFavourites);

  useEffect(() => {
    liveFavourites.set(workspaceId ?? 'global', favourites);
  }, [workspaceId, favourites]);

  const isFavourite = useCallback((navId: string) => favourites.some((f) => f.navId === navId), [favourites]);
  const pin = useCallback(
    (navId: string) => set((current) => (current.some((f) => f.navId === navId) ? current : [...current, { navId }])),
    [set],
  );
  const unpin = useCallback((navId: string) => set((current) => current.filter((f) => f.navId !== navId)), [set]);
  const toggleFavourite = useCallback(
    (navId: string) => {
      let on: boolean | undefined;
      set((current) => {
        const others = current.filter((f) => f.navId !== navId);
        // What was asked for on screen, also where the stored list already holds it.
        on ??= others.length === current.length;
        return !on ? others : others.length === current.length ? [...current, { navId }] : current;
      });
    },
    [set],
  );
  const move = useCallback(
    (navId: string, direction: 'up' | 'down') =>
      set((current) => {
        const step = direction === 'up' ? -1 : 1;
        const index = current.findIndex((f) => f.navId === navId);
        // A favourite the person cannot open stays stored and is not on screen: step over it to the next one she sees.
        let target = index + step;
        while (heldBack.has(current[target]?.navId ?? '')) target += step;
        if (index === -1 || target < 0 || target >= current.length) return current;
        const next = [...current];
        [next[index], next[target]] = [next[target], next[index]];
        return next;
      }),
    [set, heldBack],
  );
  const reorder = useCallback(
    (fromIndex: number, toIndex: number) => {
      // The two pages the person sees at these places: the stored list may hold others before them.
      let pages: (string | undefined)[] | null = null;
      set((current) => {
        const [moved, over] = (pages ??= [current[fromIndex]?.navId, current[toIndex]?.navId]);
        const from = current.findIndex((f) => f.navId === moved);
        const to = current.findIndex((f) => f.navId === over);
        if (from === to || from < 0 || to < 0) return current;
        const next = [...current];
        next.splice(to, 0, ...next.splice(from, 1));
        return next;
      });
    },
    [set],
  );
  const setAlias = useCallback(
    (navId: string, alias: string | null) =>
      set((current) => {
        const index = current.findIndex((f) => f.navId === navId);
        if (index === -1) return current;
        const trimmed = alias === null ? '' : alias.trim().slice(0, MAX_ALIAS_LENGTH);
        const next = [...current];
        next[index] = trimmed.length > 0 ? { navId, alias: trimmed } : { navId };
        return next;
      }),
    [set],
  );

  const replace = set;

  return { favourites, isFavourite, pin, unpin, toggleFavourite, move, reorder, setAlias, replace, error };
}

// --- Expand state (A1) and the two sections (D178) ---------------------------------------------------

const serialiseOverrides = (o: NavOverrides): PrefValue => o;

/** No accordion: the default for a caller that holds no top-level groups (one stable identity). */
const NO_GROUPS: readonly string[] = [];

/**
 * The rail's expand/collapse state. A stored override wins; otherwise a node is open exactly when it is
 * in `autoExpand` (the ancestors of the lit tree row, which `resolveRailActive` names), and collapsed
 * everywhere else. The top-level headed groups passed as `topLevel` are an accordion held at render: at
 * most ONE is open (`resolveOpenTopGroup`: the lit row's group unless closed by hand, else the first
 * opened). `toggle(navId)` stores the opposite of the RESOLVED state, so a group shown closed because
 * another holds the lit row opens on the first click; opening a top-level group closes its siblings.
 *
 * D211: the rail passes `topLevel` only under `nav.group_open = one`. Under `many` (the default) it passes
 * none, so a top-level group resolves like a nested node and opening one never closes another.
 */
export function useNavExpansion(
  autoExpand: ReadonlySet<string>,
  topLevel: readonly string[] = NO_GROUPS,
  remember: 'session' | 'stored' = 'session',
): {
  isExpanded: (navId: string) => boolean;
  toggle: (navId: string, exclusiveWith?: readonly string[]) => void;
} {
  const stored = useNavPref(NAV_PREF.expanded, parseNavOverrides, serialiseOverrides);
  // `nav.group_remember = session` (the default): the opened groups live for this visit only, so the menu starts
  // collapsed every time; a workspace switch starts it collapsed again. `stored` reads and writes `nav.expanded`.
  const workspaceId = useWorkspaceId();
  const [session, setSession] = useState<{ ws: string | null; overrides: NavOverrides }>({ ws: workspaceId, overrides: {} });
  const sessionOverrides = session.ws === workspaceId ? session.overrides : {};
  const overrides = remember === 'stored' ? stored.value : sessionOverrides;
  const set = useCallback(
    (fn: (current: NavOverrides) => NavOverrides): void => {
      if (remember === 'stored') {
        stored.set(fn);
        return;
      }
      setSession((cur) => ({ ws: workspaceId, overrides: fn(cur.ws === workspaceId ? cur.overrides : {}) }));
    },
    [remember, stored, workspaceId],
  );
  const resolvedIn = useCallback(
    (current: NavOverrides, navId: string): boolean =>
      topLevel.includes(navId)
        ? resolveOpenTopGroup(topLevel, current, autoExpand) === navId
        : (current[navId] ?? autoExpand.has(navId)),
    [topLevel, autoExpand],
  );
  const isExpanded = useCallback((navId: string): boolean => resolvedIn(overrides, navId), [overrides, resolvedIn]);
  const toggle = useCallback(
    (navId: string, exclusiveWith?: readonly string[]): void => {
      let asked: boolean | undefined;
      set((current) => {
        const opened = (asked ??= !resolvedIn(current, navId));
        const next: NavOverrides = { ...current, [navId]: opened };
        const siblings = exclusiveWith ?? (topLevel.includes(navId) ? topLevel : undefined);
        if (opened && siblings !== undefined) {
          // The accordion closes an open sibling with an explicit override; a sibling that is closed
          // by default keeps NO override, so a later deep link into it still opens it (the active row
          // is never hidden in a group the person merely passed by).
          for (const sibling of siblings) {
            if (sibling === navId) continue;
            if (autoExpand.has(sibling)) next[sibling] = false;
            else delete next[sibling];
          }
        }
        return next;
      });
    },
    [set, autoExpand, resolvedIn, topLevel],
  );
  return { isExpanded, toggle };
}

const serialiseSectionsPref = (s: NavSections): PrefValue => serialiseSections(s);

/** The two folding sections, Favoriten and Menü (D178), persisted in `nav.sections`. */
export function useNavSections(): { sections: NavSections; toggleSection: (section: keyof NavSections) => void } {
  const { value: sections, set } = useNavPref(NAV_PREF.sections, parseNavSections, serialiseSectionsPref);
  const toggleSection = useCallback(
    (section: keyof NavSections) => {
      let open: boolean | undefined;
      set((current) => ({ ...current, [section]: (open ??= !current[section]) }));
    },
    [set],
  );
  return { sections, toggleSection };
}

// --- The personal menu (D178 point 6) ------------------------------------------------------------------

/** The canonical layout is stored as `{}`, so a reset and an untouched menu are the same row. */
const layoutCodec = (place: AssetsMenuPlace) => ({
  parse: (raw: unknown): MenuLayout => normalizeMenuLayout(raw, place),
  serialise: (layout: MenuLayout): PrefValue => (isCanonicalMenuLayout(layout, place) ? {} : asPref({ v: 1, ...layout })),
});
const LAYOUT_CODEC = { accounting: layoutCodec('accounting'), master_data: layoutCodec('master_data') } as const;

/** The personal menu order, normalised against the catalog on every read. */
export function useMenuLayout(): {
  layout: MenuLayout;
  setLayout: (next: MenuLayout | ((current: MenuLayout) => MenuLayout)) => void;
  resetLayout: (seen?: (was: MenuLayout) => void) => void;
  isCustom: boolean;
  error: Err | null;
} {
  const place = useAssetsMenuPlace(useWorkspaceId());
  const { value: layout, set, reset, error } = useNavPref(NAV_PREF.menuLayout, LAYOUT_CODEC[place].parse, LAYOUT_CODEC[place].serialise);
  return { layout, setLayout: set, resetLayout: reset, isCustom: !isCanonicalMenuLayout(layout, place), error };
}

// --- The resizable rail (A4) ------------------------------------------------------------------------

const serialiseRail = (r: RailPrefs): PrefValue => asPref(r);

/** How long a resize must rest before it is written: a drag is one write, not one per pointer move. */
export const RAIL_WRITE_DELAY_MS = 400;

/**
 * The rail's width and icon mode. `setWidth` (a drag step, an arrow key) moves the rail at once and is
 * written once the resize rests; it also clears the icon mode, since a chosen width is an expanded rail.
 * `setCollapsed` keeps the stored width, so expanding restores it. `reset` is the double-click.
 */
export function useRailPrefs(): {
  width: number;
  collapsed: boolean;
  setWidth: (width: number) => void;
  setCollapsed: (collapsed: boolean) => void;
  reset: () => void;
} {
  const { value: prefs, set } = useNavPref(NAV_PREF.rail, parseRailPrefs, serialiseRail);
  const [draft, setDraft] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<number | null>(null);

  const flush = useCallback((): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const width = pending.current;
    pending.current = null;
    if (width !== null) set({ width, collapsed: false });
    setDraft(null);
  }, [set]);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const setWidth = useCallback(
    (width: number): void => {
      const next = clampRailWidth(width);
      pending.current = next;
      setDraft(next);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(flush, RAIL_WRITE_DELAY_MS);
    },
    [flush],
  );
  const setCollapsed = useCallback(
    (collapsed: boolean): void => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const width = pending.current;
      pending.current = null;
      setDraft(null);
      set((now) => ({ width: width ?? now.width, collapsed }));
    },
    [set],
  );
  const reset = useCallback((): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    pending.current = null;
    setDraft(null);
    set({ width: RAIL_DEFAULT_WIDTH, collapsed: false });
  }, [set]);

  return {
    width: draft ?? prefs.width,
    collapsed: draft !== null ? false : prefs.collapsed,
    setWidth,
    setCollapsed,
    reset,
  };
}

// --- The one rail model (D178) ---------------------------------------------------------------------

/** A favourite joined to its catalog surface (a pin whose surface is gone is dropped, never shown broken). */
export interface ResolvedFavourite {
  navId: string;
  surface: NavItem;
  alias?: string;
}

export interface RailState {
  look: ReturnType<typeof useNavLook>;
  favourites: ReturnType<typeof useNavFavourites>;
  /** The pins that resolve to a surface, in order. */
  resolvedFavourites: ResolvedFavourite[];
  /** The folded sections AS SHOWN: the Menü folds only while it has a header (there are favourites). */
  sections: NavSections;
  toggleSection: (section: keyof NavSections) => void;
  /** The Menü header shows only above favourites (judge round 1 M3): alone, the menu needs no title. */
  menuHeader: boolean;
  menu: ReturnType<typeof useMenuLayout>;
  /** D257: the rows the book leaves out (its switched-off areas); "Menü anpassen" does not offer them. */
  bookHidden: ReadonlySet<string>;
  /** start-1: the pages this person cannot open. The editor never offers them, whatever the setting says. */
  locked: ReadonlySet<string>;
  /** `access.menu_by_role = padlock`: they stay in the menu with their padlock instead of being left out. */
  showLocked: boolean;
  /** The first answer about this person's rights is still on its way. */
  rightsPending: boolean;
  /** The visible personal tree, resolved (hidden rows and empty headers left out). */
  rail: readonly NavGroup[];
  /** The ONE active row (D178 point 16), for the expanded rail. */
  active: RailActive;
  /** The folded section header that stands in for the open page (`aria-current="location"`), or null. */
  location: RailLocation;
  expansion: ReturnType<typeof useNavExpansion>;
  /** "Menü anpassen" is open (D178 point 6). */
  customising: boolean;
  setCustomising: (open: boolean) => void;
}

const RailContext = createContext<RailState | null>(null);

/** Read every rail preference once, and compute the rail's one model. */
function useRailModel(): RailState {
  const { pathname } = useLocation();
  const look = useNavLook();
  const railWorkspaceId = useWorkspaceId();
  // start-1: hiding is courtesy. Pins, names and order stay stored; only what is shown leaves a locked page out.
  const { locked, showLocked, pending: rightsPending } = useMenuAccess(railWorkspaceId);
  const leftOut = showLocked ? NO_PAGES : locked;
  const favourites = useNavFavourites(leftOut);
  const { sections: stored, toggleSection } = useNavSections();
  const menu = useMenuLayout();
  const [customising, setCustomising] = useState(false);

  const resolvedFavourites = useMemo<ResolvedFavourite[]>(
    () =>
      favourites.favourites.flatMap((f) => {
        const surface = surfaceByNavId(f.navId);
        if (surface === undefined || leftOut.has(f.navId)) return [];
        const item: NavItem = { navId: surface.navId, path: surface.path, labelKey: surface.labelKey, icon: surface.icon };
        return [f.alias === undefined ? { navId: f.navId, surface: item } : { navId: f.navId, surface: item, alias: f.alias }];
      }),
    [favourites.favourites, leftOut],
  );
  // D210: with the headings off (the default) neither section has a header, so neither can be folded.
  const menuHeader = look.menuHeader && resolvedFavourites.length > 0;
  // A Menü without a header cannot be unfolded, so it is never shown folded.
  const sections = useMemo<NavSections>(
    () => ({ favourites: look.sectionHeaders && stored.favourites, menu: stored.menu && menuHeader }),
    [look.sectionHeaders, stored.favourites, stored.menu, menuHeader],
  );
  // D257: the book's switched-off areas leave the menu of every person in it; the person only hides more.
  const areas = useBookAreas(railWorkspaceId);
  useRememberMenu(railWorkspaceId, areas, showLocked);
  // The Einrichten row (02.12.2026) shows per `setup.menu_entry`: while something is open (default), always, or off.
  const setupHidden = useEinrichtenMenuHidden(railWorkspaceId);
  const withContainers = useContainersInMenu(railWorkspaceId);
  const bookHidden = useMemo(() => {
    const rows = bookHiddenRows(areas);
    if (setupHidden) rows.add('einrichten');
    if (withContainers) rows.delete('containers');
    return rows;
  }, [areas, setupHidden, withContainers]);
  const rail = useMemo(
    () => resolveNavTree(personalNavTree(menu.layout, { visibleOnly: true, scope: look.menuScope, bookHidden: leftOut.size === 0 ? bookHidden : new Set([...bookHidden, ...leftOut]) })),
    [menu.layout, look.menuScope, bookHidden, leftOut],
  );
  const topLevel = useMemo(() => rail.filter((g) => g.labelKey !== null).map((g) => g.navId), [rail]);
  const pinned = useMemo(
    () => resolvedFavourites.map((f) => ({ navId: f.navId, path: f.surface.path })),
    [resolvedFavourites],
  );
  const active = useMemo(
    () =>
      resolveRailActive({
        pathname,
        favourites: sections.favourites ? [] : pinned,
        // While "Menü anpassen" is open the editor stands where the tree was: no tree row is on screen.
        rail: sections.menu || customising ? [] : rail,
        rule: look.activeRule,
      }),
    [pathname, sections, pinned, rail, look.activeRule, customising],
  );
  const location = useMemo(
    () => resolveSectionLocation(active, resolveRailActive({ pathname, favourites: pinned, rail, rule: look.activeRule })),
    [active, pathname, pinned, rail, look.activeRule],
  );
  // D211: the accordion holds only under `nav.group_open = one`; under `many` every group keeps its state.
  const expansion = useNavExpansion(active.expand, look.groupOpen === 'one' ? topLevel : NO_GROUPS, look.groupRemember);

  return {
    look,
    favourites,
    resolvedFavourites,
    sections,
    toggleSection,
    menuHeader,
    menu,
    bookHidden,
    locked,
    showLocked,
    rightsPending,
    rail,
    active,
    location,
    expansion,
    customising,
    setCustomising,
  };
}

/**
 * The rail's one model, for everything inside it: the Favoriten lane, the menu, its editor, the icon
 * strip and the status menu's "Menü anpassen". Mount it once around the rail, inside the router.
 */
export function RailStateProvider({ children }: { children: ReactNode }) {
  useLegacyNavImport();
  const state = useRailModel();
  return createElement(RailContext.Provider, { value: state }, children);
}

/** The rail's model. Throws outside `RailStateProvider`, which is a wiring bug, not a runtime state. */
export function useRail(): RailState {
  const ctx = useContext(RailContext);
  if (ctx === null) throw new Error('useRail must be used within a RailStateProvider.');
  return ctx;
}

/** The rail's model, or null outside a provider (the status menu renders in isolation in its tests). */
export function useRailOptional(): RailState | null {
  return useContext(RailContext);
}
