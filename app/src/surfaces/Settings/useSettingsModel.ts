/**
 * D260: WHAT THE SETTINGS LIST AND THE SETTINGS PAGE BOTH READ. The list entries (the ten topics with "Seiten" and its
 * pages, or D216's split `mine_and_workspace`: Meine Einstellungen with its pages, then the workspace areas), the
 * entry the route selects, and, while the search has text or "Geändert" is on, the hits with their place and a count
 * per entry. One hook, called by the list in the side column and by the page, so both always say the same.
 *
 * The hits come from the one index (`buildSettingsIndex`, `buildPrefsIndex`) and the settings' own matcher
 * (`settingsMatch.ts`: label, group, topic, option words, the synonyms, the person's `search.typo_tolerance`).
 */
import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import type { NavIconName } from '../../app/nav';
import {
  MINE_LABEL,
  buildPrefsIndex,
  buildSettingsIndex,
  textOf,
  useSearchOptions,
  useSettingsCatalog,
  type Locale,
  type SettingsCatalog,
  type SettingsIndexEntry,
} from '../../lib/settings-index';
import { usePref, usePrefsCatalog, type PrefView } from '../../lib/prefs';
import { SETTINGS_AREAS } from '../../../../src/core/settings/areas.js';
import { SYNONYMS, TOPICS, isPagePrefArea, selectionOf, selectionPath, topicOf, type TopicSelection } from './topics';
import { useSettingsNav } from './SettingsNav';
import { matchSettings, pageReason } from './settingsMatch';
import { firstArea } from './SettingsParts';

/** One entry of the settings list. `id`: a topic id, `seiten:<pref area>`, `mine`, `mine:<pref area>`, `area:<id>`. */
export interface NavEntry {
  id: string;
  label: string;
  icon: NavIconName | null;
  to: string;
  subs?: NavEntry[];
}

/** A hit and where it shows: its list entry and, under Seiten or Meine Einstellungen, its page. */
export interface PlacedHit {
  entry: SettingsIndexEntry;
  place: string;
  sub: string | null;
  /** A page whose name does not say why it was found: the word that did. */
  why?: string;
}

export interface SettingsModel {
  topics: boolean;
  catalog: SettingsCatalog | null;
  prefs: PrefView[] | null;
  entries: NavEntry[];
  /** The entry the route shows (null: `/settings` with nothing chosen; `'not_found'`: an unknown route). */
  selected: string | null | 'not_found';
  /** The entry a desktop shows: `selected`, or for the plain `/settings` the first topic (the first area in D216's split). */
  shown: string | null;
  /** Topics mode: the selection as topic and page. */
  selection: TopicSelection | null;
  filtering: boolean;
  hits: PlacedHit[] | null;
  count: (entryId: string) => number;
}

/** The person preference areas, in registry order, with their words. */
function prefAreas(prefs: readonly PrefView[]): { id: string; label: PrefView['area']['label'] }[] {
  const out: { id: string; label: PrefView['area']['label'] }[] = [];
  for (const p of prefs) if (!out.some((a) => a.id === p.area.id)) out.push({ id: p.area.id, label: p.area.label });
  return out;
}

/** The ten topics, "Seiten" with one entry per page whose view the person can set. */
export function topicEntries(prefs: readonly PrefView[], locale: Locale): NavEntry[] {
  const pages = prefAreas(prefs).filter((a) => isPagePrefArea(a.id));
  return TOPICS.map((t) => ({
    id: t.id,
    label: textOf(t.label, locale),
    icon: t.icon,
    to: selectionPath({ topic: t.id, page: null }),
    ...(t.id === 'seiten' ? { subs: pages.map((a) => ({ id: `seiten:${a.id}`, label: textOf(a.label, locale), icon: null, to: selectionPath({ topic: 'seiten', page: a.id }) })) } : {}),
  }));
}

/** D216's split: Meine Einstellungen with its pages, then the workspace's areas. */
export function splitEntries(catalog: SettingsCatalog | null, prefs: readonly PrefView[], locale: Locale, mineLabel: string): NavEntry[] {
  const mine: NavEntry = {
    id: 'mine',
    label: mineLabel,
    icon: 'personal',
    to: '/my-settings',
    subs: prefAreas(prefs).map((a) => ({ id: `mine:${a.id}`, label: textOf(a.label, locale), icon: null, to: `/my-settings?area=${encodeURIComponent(a.id)}` })),
  };
  return [mine, ...(catalog?.areas ?? []).map((a) => ({ id: `area:${a.id}`, label: textOf(a.label, locale), icon: a.icon as NavIconName, to: `/settings/${a.id}` }))];
}

/** Where a hit shows, in either grouping. */
export function placeOf(entry: SettingsIndexEntry, prefs: readonly PrefView[], topics: boolean): { place: string; sub: string | null } {
  if (entry.scope === 'person') {
    const area = prefs.find((p) => p.key === entry.id)?.area.id ?? '';
    if (!topics) return { place: 'mine', sub: `mine:${area}` };
    return isPagePrefArea(area) ? { place: 'seiten', sub: `seiten:${area}` } : { place: topicOf('pref', area), sub: null };
  }
  return topics ? { place: topicOf('area', entry.area), sub: null } : { place: `area:${entry.area}`, sub: null };
}

/** True while a row differs from its default (a page never does). */
export function isChanged(entry: SettingsIndexEntry, catalog: SettingsCatalog | null, prefs: readonly PrefView[]): boolean {
  if (entry.kind === 'page') return false;
  if (entry.scope === 'person') return prefs.some((p) => p.key === entry.id && !p.isDefault);
  return (catalog?.settings ?? []).some((s) => s.key === entry.id && s.overridden);
}

export function useSettingsModel(): SettingsModel {
  const { t, locale: raw } = useI18n();
  const locale = raw as Locale;
  const workspaceId = useWorkspaceId();
  const { pathname, search } = useLocation();
  const { catalog } = useSettingsCatalog(workspaceId);
  const { prefs } = usePrefsCatalog();
  const { typos } = useSearchOptions();
  const [grouping] = usePref<string>('settings.grouping');
  const topics = grouping !== 'mine_and_workspace';
  const { query, changedOnly } = useSettingsNav();
  // The store answers a fresh array on every read: key on what the preferences say, never on the array.
  const prefsKey = prefs === null ? '' : prefs.map((p) => `${p.key}=${String(p.value)}=${String(p.isDefault)}`).join('|');
  const index = useMemo(
    () => [...(catalog === null ? [] : buildSettingsIndex(catalog, locale)), ...buildPrefsIndex(prefs ?? [], locale, MINE_LABEL)],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalog, prefsKey, locale],
  );
  const entries = useMemo(
    () => (topics ? topicEntries(prefs ?? [], locale) : splitEntries(catalog, prefs ?? [], locale, t('mySettings.title'))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [topics, catalog, prefsKey, locale],
  );
  const filtering = query.trim() !== '' || changedOnly;
  const hits = useMemo(() => {
    if (!filtering) return null;
    const list = prefs ?? [];
    // D260 fix round: the settings' own matcher (label, group, topic, option words, synonyms), never the descriptions.
    const labels = new Map(entries.flatMap((x) => [[x.id, x.label] as const, ...(x.subs ?? []).map((s) => [s.id, s.label] as const)]));
    const placeWords = (e: SettingsIndexEntry): string[] => {
      const at = placeOf(e, list, topics);
      return [labels.get(at.place) ?? '', at.sub === null ? '' : (labels.get(at.sub) ?? '')];
    };
    const found = query.trim() === '' ? index.filter((e) => e.kind !== 'page') : matchSettings(index, query, { typos, synonyms: SYNONYMS, placeWords });
    return found.filter((e) => !changedOnly || isChanged(e, catalog, list)).map((e) => {
      const why = pageReason(e, query, { typos, synonyms: SYNONYMS });
      return { entry: e, ...placeOf(e, list, topics), ...(why === null ? {} : { why }) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtering, index, query, changedOnly, typos, topics, catalog, prefsKey, entries]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of hits ?? []) {
      m.set(h.place, (m.get(h.place) ?? 0) + 1);
      if (h.sub !== null) m.set(h.sub, (m.get(h.sub) ?? 0) + 1);
    }
    return m;
  }, [hits]);

  const areaIds = (catalog?.areas ?? []).map((a) => a.id);
  let selected: string | null | 'not_found';
  let selection: TopicSelection | null = null;
  if (topics) {
    const sel = selectionOf(pathname, search, SETTINGS_AREAS);
    selection = sel === 'not_found' ? null : sel;
    selected = sel === 'not_found' ? 'not_found' : sel === null ? null : sel.page !== null ? `seiten:${sel.page}` : sel.topic;
  } else {
    const path = pathname.replace(/\/+$/, '');
    if (path === '/my-settings') {
      const a = new URLSearchParams(search).get('area');
      selected = a === null ? 'mine' : `mine:${a}`;
    } else if (path === '/settings') selected = null;
    else {
      const seg = /^\/settings\/([a-z_]+)$/.exec(path)?.[1];
      selected = seg === undefined ? 'not_found' : catalog === null || areaIds.includes(seg) ? `area:${seg}` : 'not_found';
    }
  }
  const first = topics ? (entries[0]?.id ?? null) : catalog === null ? null : (() => {
    const a = firstArea(catalog);
    return a === null ? null : `area:${a.id}`;
  })();
  const shown = selected === 'not_found' ? null : (selected ?? first);
  return { topics, catalog, prefs, entries, selected, shown, selection, filtering, hits, count: (id) => counts.get(id) ?? 0 };
}

