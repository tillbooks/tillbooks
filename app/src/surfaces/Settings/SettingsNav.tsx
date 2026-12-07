/**
 * D260 point 1 (Aufbau A): THE STATE THE SETTINGS COLUMN AND THE SETTINGS PAGE SHARE. The column lives in the Shell's
 * side column (it takes the menu's place), the rows in the page; both read the one search, the "Geändert" filter and
 * the page the person came from. Mounted once in the Shell, around the side column and the page.
 *
 * - The search and "Geändert" clear when the route moves to another topic, when the person leaves the Einstellungen
 *   and on a workspace switch (D153).
 * - "‹ <last page>": the last page outside the Einstellungen, by its menu name, and the element that had focus there;
 *   `back()` returns to it and puts focus back (or on that page's menu row when the element is gone).
 *
 * Outside the provider (a page test renders the settings alone) `useSettingsNav` keeps the same state locally.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useT } from '../../i18n';
import { SURFACE_CATALOG } from '../../app/nav';
import { useWorkspaceId } from '../../app/workspace';

export interface SettingsFrom {
  /** The path with its query, as it was left. */
  path: string;
  /** The page's menu name ("Pendenzen"). */
  label: string;
}

export interface SettingsNavState {
  query: string;
  setQuery: (q: string) => void;
  changedOnly: boolean;
  setChangedOnly: (on: boolean) => void;
  /** The page outside the Einstellungen the person came from; opened directly, the Übersicht (never a bare chevron). */
  from: SettingsFrom | null;
  /** Back to `from` (or the Übersicht), focus restored. */
  back: () => void;
}

const SettingsNavContext = createContext<SettingsNavState | null>(null);

/** The two Einstellungen routes (D216 E3: one shell for both). */
export function isSettingsRoute(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, '');
  return p === '/settings' || p.startsWith('/settings/') || p === '/my-settings';
}

/** The menu name of the page at `pathname`: the longest surface path it starts with. */
function pageLabelKey(pathname: string): string | null {
  let best: { path: string; labelKey: string } | null = null;
  for (const s of SURFACE_CATALOG) {
    if (s.path === '/' ? pathname === '/' : pathname === s.path || pathname.startsWith(`${s.path}/`)) {
      if (best === null || s.path.length > best.path.length) best = s;
    }
  }
  return best?.labelKey ?? null;
}

function useNavState(): Omit<SettingsNavState, 'from' | 'back'> {
  const [query, setQueryState] = useState('');
  const [changedOnly, setChangedOnlyState] = useState(false);
  const setQuery = useCallback((q: string) => setQueryState(q), []);
  const setChangedOnly = useCallback((on: boolean) => setChangedOnlyState(on), []);
  return { query, setQuery, changedOnly, setChangedOnly };
}

export function SettingsNavProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId();
  const state = useNavState();
  const { setQuery, setChangedOnly } = state;
  const [from, setFrom] = useState<{ path: string; labelKey: string | null } | null>(null);
  const lastFocus = useRef<Element | null>(null);
  const restore = useRef<Element | null | undefined>(undefined);
  const onSettings = isSettingsRoute(pathname);
  const onSettingsRef = useRef(onSettings);
  onSettingsRef.current = onSettings;

  // Every page outside the Einstellungen is the one to go back to, and the element focused there.
  useEffect(() => {
    if (onSettings) return;
    setFrom({ path: `${pathname}${search}`, labelKey: pageLabelKey(pathname) });
  }, [onSettings, pathname, search]);
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      if (!onSettingsRef.current || lastFocus.current === null) lastFocus.current = event.target as Element;
    };
    const onDown = (event: PointerEvent) => {
      const el = (event.target as Element | null)?.closest?.('a, button') ?? null;
      if (el !== null && !onSettingsRef.current) lastFocus.current = el;
    };
    document.addEventListener('focusin', onFocus);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, []);

  // A new topic, leaving, or another workspace starts with an empty search and the filter off.
  useEffect(() => {
    setQuery('');
    setChangedOnly(false);
  }, [pathname, workspaceId, setQuery, setChangedOnly]);

  // After «‹ Zurück»: focus where it was, else the menu row of the page returned to, else the page.
  useEffect(() => {
    if (onSettings || restore.current === undefined) return;
    const target = restore.current;
    restore.current = undefined;
    const id = window.requestAnimationFrame(() => {
      const el = target !== null && target.isConnected ? (target as HTMLElement) : (document.querySelector<HTMLElement>('#studio-rail [aria-current="page"]') ?? document.getElementById('main-content'));
      el?.focus?.({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, [onSettings, pathname]);

  const back = useCallback(() => {
    restore.current = lastFocus.current;
    navigate(from?.path ?? '/overview');
  }, [from, navigate]);

  const value = useMemo<SettingsNavState>(
    () => ({
      ...state,
      // D260 fix round: opened by link, reload or browser history, the way back is the start page, by its name.
      from: from === null ? { path: '/overview', label: t('nav.overview') } : { path: from.path, label: from.labelKey === null ? t('settingsHub.back') : t(from.labelKey) },
      back,
    }),
    [state, from, back, t],
  );
  return <SettingsNavContext.Provider value={value}>{children}</SettingsNavContext.Provider>;
}

/** The shared state, or a local one outside the provider (a page rendered alone). */
export function useSettingsNav(): SettingsNavState {
  const shared = useContext(SettingsNavContext);
  const local = useNavState();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const t = useT();
  const { setQuery, setChangedOnly } = local;
  useEffect(() => {
    if (shared !== null) return;
    setQuery('');
    setChangedOnly(false);
  }, [shared, pathname, setQuery, setChangedOnly]);
  if (shared !== null) return shared;
  return { ...local, from: { path: '/overview', label: t('nav.overview') }, back: () => navigate('/overview') };
}

/** True inside the Shell's provider (the settings column can take the menu's place). */
export function useHasSettingsNav(): boolean {
  return useContext(SettingsNavContext) !== null;
}
