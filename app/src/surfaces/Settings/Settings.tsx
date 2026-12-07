/**
 * D202, redesigned by the owner's pick A (18.11.2026): THE EINSTELLUNGEN ARE ONE PAGE. The header carries the
 * title and the search (top right). On the left a slim sticky rail lists the ten areas, each an icon and a
 * name, its sub-headings on hover and focus. On the right the chosen area's rows under small dim group
 * headings, or, while the search has text, every matching setting of every area under its area's name.
 * `/settings` shows the first area, `/settings/<area>` that area; a deep link `?focus=<key>` scrolls to the
 * row and focuses its control. G00 §11.7 is the contract; the design law is DESIGN.md "The calm Studio" and
 * "The seven screen types" (Settings).
 *
 * Every word comes from `settings_list` (the engine's presentation file), read through the catalog shared
 * with Cmd K (`lib/settings-index.ts`), which reads it again after every write and when the window regains
 * focus.
 *
 * A row (`SettingRow`): the plain label, its description and, on a human-only setting, "Nur eine Person
 * ändert das, nie der Agent." as the label's tooltip; a dim dot while changed; Auf Standard zurück and the
 * Änderungen clock on hover or focus; the control in one 240px column; a padlock only when the person lacks
 * the right (D204). A change saves at once with a toast that offers Rückgängig; a refusal puts the value
 * back and says why under the row. What the agent may change is one row of the Agent area
 * (`agent.settings_sections`, a multi-select), never a second switch in the head.
 *
 * Nothing else: no home of tiles, no counts, no "Zuletzt geändert" (the row's Änderungen keeps the
 * history), no line of open questions (an area with one carries a dot in the rail, the row its one-line
 * question). DESIGN.md rule 7.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import {
  MINE_AREA,
  MINE_LABEL,
  buildPrefsIndex,
  buildSettingsIndex,
  textOf,
  useSearchOptions,
  useSettingsCatalog,
  type Locale,
  type SettingEntryView,
  type SettingsCatalog,
} from '../../lib/settings-index';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { usePref, usePrefsCatalog, type PrefView } from '../../lib/prefs';
import { MySettingsGroups } from '../MySettings/MySettings';
import { Tooltip, TooltipPortalContext } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons';
import { ErrorBanner, NoWorkspaceState, Skeleton } from '../../components/states';
import { NavIcon } from '../../app/nav-icons';
import type { NavIconName } from '../../app/nav';
import { NotFound } from '../../app/NotFound';
import { PageViewMenu } from '../../components/PageViewMenu';
import { NUMBER_START_PREFIX, useNumberRanges } from './NumberRanges';
import { AreaRows, CONTROL, Row, SearchResults, firstArea, subName, useNarrow, useSettingWrites } from './SettingsParts';
import { TopicSettings } from './TopicSettings';
import './Settings.css';

/** D220 point 3: the view choices of the settings pages themselves, in the gear of their header. */
const SETTINGS_VIEW_KEYS = ['settings.choice_style', 'settings.layout', 'settings.screen_model', 'settings.menu_entry', 'settings.scope_mark'] as const;
/** Where the gear's «Alle Einstellungen» lands: the settings pages' own group in Meine Einstellungen. */
const SETTINGS_VIEW_ALL = '/my-settings?area=settings';
const SearchGlyph = VOCABULARY.search.glyph;


/** The route's area id: `/settings` is null (the first area shows), `/settings/bank` the Bank area. */
function areaFromPath(pathname: string): string | null {
  const m = /^\/settings\/([a-z]+)\/?$/.exec(pathname);
  return m === null ? null : (m[1] ?? null);
}

/**
 * D260 point 1: the Einstellungen by `settings.screen_model`. `replace` (the default) is the page by topic whose list
 * takes the menu's place in the side column (`TopicSettings`, its list `SettingsRail` in the Shell); `docked` (D220)
 * and `areas_left` (D202) keep the page below as it was.
 */
export function Settings() {
  const [screenModel] = usePref<string>('settings.screen_model');
  if (screenModel === 'docked' || screenModel === 'areas_left') return <AreaSettings />;
  return <TopicSettings />;
}

/** D202/D216/D220: the Einstellungen with their area list on the page (`areas_left`) or docked beside the menu. */
function AreaSettings() {
  const { t, locale: rawLocale } = useI18n();
  const locale = rawLocale as Locale;
  const workspaceId = useWorkspaceId();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const focus = params.get('focus');
  const { catalog, error, reload } = useSettingsCatalog(workspaceId);
  const titleId = useId();
  // D216 E3: ONE shell for both settings pages. `/my-settings` is the rail's first entry, Meine Einstellungen.
  const mine = pathname.replace(/\/+$/, '') === '/my-settings';
  const areaId = mine ? null : areaFromPath(pathname);
  const [query, setQuery] = useState('');
  const { pending, errors, toast, setToast, write, attempted } = useSettingWrites(workspaceId, locale);
  // A10 US-A10.15: the Nummernkreise rows read the next number and the migration hint (re-read after each write).
  const numberRanges = useNumberRanges(workspaceId, catalog?.settings.some((s) => s.key.startsWith(NUMBER_START_PREFIX)) ?? false, catalog);
  // D216 W1: the person's preferences join the one index; the matcher takes the person's typo tolerance.
  const { status: prefsStatus, error: prefsError, prefs, reload: reloadPrefs, store: prefsStore } = usePrefsCatalog();
  const searchOptions = useSearchOptions();
  const [layout] = usePref<string>('settings.layout');
  // D220 point 2 (owner's pick B): the areas and the search dock beside the menu; `areas_left` keeps them on the page.
  const [screenModel] = usePref<string>('settings.screen_model');
  // The phone keeps D216's page (rows first, the areas under them): a column beside a phone's drawer has no room.
  const narrow = useNarrow();
  const docked = screenModel !== 'areas_left' && !narrow;
  // D220: Meine Einstellungen opens on one of its pages (`?area=<pref area>`) from the docked column.
  const sub = mine ? params.get('area') : null;
  const railIcons = useRailIcons() && !docked;
  // The store answers a fresh array on every read: key the index on what the preferences say, not on the array.
  const prefsKey = prefs === null ? '' : prefs.map((p) => `${p.key}=${String(p.value)}`).join('|');
  const index = useMemo(
    () => [...(catalog === null ? [] : buildSettingsIndex(catalog, locale)), ...buildPrefsIndex(prefs ?? [], locale, MINE_LABEL)],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalog, prefsKey, locale],
  );

  // A new area or a workspace switch starts with an empty search (D153: a switch resets the surface).
  useEffect(() => setQuery(''), [pathname, workspaceId]);

  // `?focus=<key>`: scroll to the row and focus its control (D152 rule 5's precedent), once per deep link: a
  // later read of the catalog (after a write, on window focus) never pulls focus back to it.
  const focused = useRef<string | null>(null);
  useEffect(() => {
    const target = focus === null ? null : `${pathname}?${focus}`;
    if (target === null || (catalog === null && prefs === null) || focused.current === target) return;
    const row = document.querySelector(`.setting-row[data-key="${CSS.escape(focus ?? '')}"]`);
    if (row === null) return;
    focused.current = target;
    (row as HTMLElement).scrollIntoView?.({ block: 'center' });
    (row.querySelector(CONTROL) as HTMLElement | null)?.focus();
  }, [focus, pathname, catalog, prefs === null]);

  if (workspaceId === null) return <NoWorkspaceState />;
  const area = mine || catalog === null ? null : areaId === null ? firstArea(catalog) : (catalog.areas.find((a) => a.id === areaId) ?? null);
  if (!mine && areaId !== null && catalog !== null && area === null) return <NotFound />;
  const searching = query.trim() !== '';

  const rows = (list: readonly SettingEntryView[]) =>
    catalog === null
      ? null
      : list.map((s) => (
          <Row
            key={s.key}
            setting={s}
            areas={catalog.areas}
            workspaceId={workspaceId}
            locale={locale}
            value={pending[s.key] ?? s.value}
            error={errors[s.key] ?? null}
            range={numberRanges[s.key]}
            onChange={(next) => void write(s, next)}
            onReset={() => void write(s, null)}
            onReason={(reason) => void write(s, attempted[s.key] ?? null, false, reason)}
          />
        ));

  let body: ReactNode;
  if (searching && (catalog !== null || prefs !== null)) {
    body = <SearchResults catalog={catalog} prefs={prefs ?? []} index={index} query={query} rows={rows} typos={searchOptions.typos} layout={layout} />;
  } else if (mine) {
    if (prefs === null && prefsStatus === 'error') body = <ErrorBanner context="read" error={prefsError ?? undefined} onRetry={() => void reloadPrefs()} />;
    else if (prefs === null) body = <Skeleton rows={6} labelKey="settingsHub.loading" />;
    else body = <MySettingsGroups shown={sub === null ? prefs : prefs.filter((p) => p.area.id === sub)} prefs={prefs} store={prefsStore} />;
  } else if (catalog === null && error !== null) body = <ErrorBanner context="read" error={error} onRetry={reload} />;
  else if (catalog === null || area === null) body = <Skeleton rows={6} labelKey="settingsHub.loading" />;
  else body = <AreaRows catalog={catalog} area={area} locale={locale} rows={rows} layout={layout} />;

  // D216 E3: the page's title is the entry chosen on the left (Meine Einstellungen, Buchhaltung, ...), its help
  // beside it, the one search at the right.
  const subArea = sub === null ? undefined : (prefs ?? []).find((p) => p.area.id === sub)?.area;
  const mineTitle = subArea === undefined ? t('mySettings.title') : `${t('mySettings.title')} › ${subName(subArea.label, catalog, locale)}`;
  const title = searching ? t('settingsHub.search.title', { query: query.trim() }) : mine ? mineTitle : area !== null ? textOf(area.label, locale) : t('settingsHub.title');
  const search = <SettingsSearch query={query} onQuery={setQuery} autoFocus={focus === null} />;
  const gear = <PageViewMenu keys={SETTINGS_VIEW_KEYS} allHref={SETTINGS_VIEW_ALL} />;
  return (
    <section className="settings-surface" aria-labelledby={titleId}>
      <TooltipPortalContext.Provider value={true}>
        <div className={docked ? 'settings-layout settings-layout--docked' : railIcons ? 'settings-layout settings-layout--icons' : 'settings-layout'}>
          <AreaRail
            catalog={catalog}
            prefs={prefs}
            selected={searching ? null : mine ? MINE_AREA : (area?.id ?? null)}
            sub={searching ? null : sub}
            locale={locale}
            icons={railIcons}
            docked={docked ? search : null}
          />
          <div className="settings-main">
            <SurfaceHeader
              title={title}
              titleId={titleId}
              help={<SurfaceHelp surface={mine ? 'MySettings' : 'Settings'} />}
              actions={
                docked ? (
                  gear
                ) : (
                  <>
                    {search}
                    {gear}
                  </>
                )
              }
            />
            {body}
          </div>
        </div>
      </TooltipPortalContext.Provider>
      {toast !== null && (
        <div className="settings-toast" role="status">
          <span>{t('settingsHub.saved', { setting: toast.label })}</span>
          {toast.undo !== null && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => {
                const undo = toast.undo;
                setToast(null);
                undo?.();
              }}
            >
              {t('settingsHub.undo')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export default Settings;


// --- the search ---------------------------------------------------------------------------------------

function SettingsSearch({ query, onQuery, autoFocus }: { query: string; onQuery: (q: string) => void; autoFocus: boolean }) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (autoFocus && window.matchMedia?.('(min-width: 768px)').matches !== false) inputRef.current?.focus();
  }, [autoFocus]);
  return (
    <div className="settings-search" role="search">
      <span className="settings-search-glyph" aria-hidden="true">
        <SearchGlyph size={16} />
      </span>
      <input
        ref={inputRef}
        type="search"
        className="field settings-search-field"
        aria-label={t('settingsHub.search.label')}
        placeholder={t('settingsHub.search.placeholder')}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onQuery('');
          if (e.key === 'Enter' || e.key === 'ArrowDown') {
            const first = document.querySelector(`.settings-main ${CONTROL.split(', ').join(', .settings-main ')}`) as HTMLElement | null;
            if (first !== null) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
      />
    </div>
  );
}

// --- the rail -----------------------------------------------------------------------------------------

/**
 * `selected` is null while the search has text: the results span every area, so none is the chosen one.
 * D216 E3: Meine Einstellungen leads the rail (the person's own settings), then the workspace's areas. A quiet dot
 * after a name says something there differs from its default ("geändert", its word on hover); an area with an
 * open question takes the warn dot instead.
 */
function AreaRail({
  catalog,
  prefs,
  selected,
  sub,
  locale,
  icons,
  docked,
}: {
  catalog: SettingsCatalog | null;
  prefs: readonly PrefView[] | null;
  selected: string | null;
  /** D220: the page of Meine Einstellungen that is open (`?area=`), or null for all of them. */
  sub: string | null;
  locale: Locale;
  /** D216 E1 (`settings.rail`): the entries as icons, their words on hover, so the rows keep their room. */
  icons: boolean;
  /**
   * D220 point 2 (owner's pick B): the column docked beside the menu, its search on top (as wide as the column) and
   * Meine Einstellungen's pages under it while it is open. Null keeps the list on the page (`areas_left`).
   */
  docked: ReactNode | null;
}) {
  const { t } = useI18n();
  const mineChanged = (prefs ?? []).some((p) => !p.isDefault);
  /** One entry: its glyph, its name (hidden as icons, still the link's name), its dot; the words on hover. */
  const entry = (key: string, to: string, icon: NavIconName, name: string, dot: ReactNode, tipLines: readonly string[]) => {
    const link = (
      <Link
        className="settings-rail-item"
        to={to}
        aria-current={key === selected ? (key === MINE_AREA && sub !== null ? 'true' : 'page') : undefined}
        data-area={key}
      >
        <NavIcon name={icon} size={16} />
        <span className="settings-rail-name">{name}</span>
        {dot}
      </Link>
    );
    const lines = icons ? [name, ...tipLines] : tipLines;
    const content = lines.filter((x) => x !== '');
    return (
      <li key={key}>
        {content.length === 0 ? (
          link
        ) : (
          <Tooltip
            content={
              icons ? (
                <>
                  <span className="tooltip-name">{content[0]}</span>
                  {content.length > 1 && <span className="tooltip-context">{content.slice(1).join(' · ')}</span>}
                </>
              ) : (
                content.join(' · ')
              )
            }
            align="start"
          >
            {link}
          </Tooltip>
        )}
      </li>
    );
  };
  // D220: Meine Einstellungen's pages (its preference areas, in the registry's order) under it in the docked column.
  const prefAreas: { id: string; label: PrefView['area']['label'] }[] = [];
  for (const p of prefs ?? []) if (!prefAreas.some((a) => a.id === p.area.id)) prefAreas.push({ id: p.area.id, label: p.area.label });
  const subEntries =
    docked !== null && selected === MINE_AREA
      ? prefAreas.map((a) => (
          <li key={`mine:${a.id}`}>
            <Link
              className="settings-rail-item settings-rail-item--sub"
              to={`/my-settings?area=${encodeURIComponent(a.id)}`}
              aria-current={sub === a.id ? 'page' : undefined}
              data-area={`mine:${a.id}`}
            >
              <span className="settings-rail-name">{subName(a.label, catalog, locale)}</span>
            </Link>
          </li>
        ))
      : null;
  return (
    <nav
      className={docked !== null ? 'settings-rail settings-rail--docked' : icons ? 'settings-rail settings-rail--icons' : 'settings-rail'}
      aria-label={t('settingsHub.areas')}
    >
      {docked !== null && (
        <>
          <p className="settings-dock-title">{t('settingsHub.title')}</p>
          {docked}
        </>
      )}
      <ul className="settings-rail-list">
        {entry(MINE_AREA, '/my-settings', 'personal', textOf(MINE_LABEL, locale), mineChanged ? <ChangedDot /> : null, mineChanged ? [t('settingsHub.changed')] : [])}
        {subEntries}
        {(catalog?.areas ?? []).map((a) => {
          const rows = (catalog?.settings ?? []).filter((s) => s.section === a.id);
          const open = rows.filter((s) => (catalog?.unanswered ?? []).includes(s.key)).length;
          const changed = rows.some((s) => s.overridden);
          const subgroups = [...new Set(rows.map((s) => textOf(s.presentation.subgroup, locale)))];
          const tip = [...subgroups, ...a.pages.map((p) => textOf(p.label, locale))].join(', ');
          const openWords = open > 0 ? t('settingsHub.openQuestions', { n: String(open) }) : '';
          const changedWords = open === 0 && changed ? t('settingsHub.changed') : '';
          const dot =
            open > 0 ? (
              <>
                <span className="settings-rail-dot" aria-hidden="true" />
                <span className="visually-hidden">{openWords}</span>
              </>
            ) : changed ? (
              <ChangedDot />
            ) : null;
          return entry(a.id, `/settings/${a.id}`, a.icon as NavIconName, textOf(a.label, locale), dot, [tip, openWords, changedWords]);
        })}
      </ul>
    </nav>
  );
}

/** D216 E1 (`settings.rail`, `auto` default): the rail as icons between 768 and 1600px wide, as words elsewhere. */
function useRailIcons(): boolean {
  const [pref] = usePref<string>('settings.rail');
  const [mid, setMid] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(min-width: 768px) and (max-width: 1599px)');
    const update = (): void => setMid(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return pref === 'icons' || (pref !== 'words' && mid);
}

/**
 * D216 E3: the one dot of the Einstellungen, "geändert": something here differs from its default. Its word rides the
 * entry's tooltip (and its description), never the link's name, so "Bank" stays "Bank".
 */
function ChangedDot() {
  return <span className="settings-rail-dot settings-rail-dot--changed" aria-hidden="true" />;
}
