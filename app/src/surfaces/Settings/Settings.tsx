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
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { formatDate, useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities } from '../../lib/capabilities';
import {
  MINE_AREA,
  MINE_LABEL,
  buildPrefsIndex,
  buildSettingsIndex,
  plainDescription,
  reloadSettingsCatalog,
  searchSettings,
  textOf,
  useSearchOptions,
  useSettingsCatalog,
  valueWords,
  type Locale,
  type SettingEntryView,
  type SettingValue,
  type SettingsAreaEntry,
  type SettingsCatalog,
  type SettingsIndexEntry,
} from '../../lib/settings-index';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SettingColumns, SettingGroup, SettingRow } from '../../components/SettingRow';
import { usePref, usePrefsCatalog, type PrefView } from '../../lib/prefs';
import { useKeyboardOptional } from '../../app/keyboard';
import { MySettingsGroups, PrefRow } from '../MySettings/MySettings';
import { IconButton } from '../../components/IconButton';
import { Tooltip, TooltipPortalContext } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons';
import { ErrorBanner, NoWorkspaceState, Skeleton, refusalText } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { NavIcon } from '../../app/nav-icons';
import type { NavIconName } from '../../app/nav';
import { NotFound } from '../../app/NotFound';
import { useSeatNames } from '../../app/useSeatNames';
import { PageViewMenu } from '../../components/PageViewMenu';
import { SettingControl } from './SettingControl';
import { NUMBER_START_PREFIX, numberRangeExtras, useNumberRanges, type NumberRange } from './NumberRanges';
import { PaymentDials } from './PaymentDials';
import { RateCards } from '../Time/RateCards';
import './Settings.css';

const TOAST_MS = 8000;
/** D220 point 3: the view choices of the settings pages themselves, in the gear of their header. */
const SETTINGS_VIEW_KEYS = ['settings.choice_style', 'settings.layout', 'settings.screen_model', 'settings.menu_entry', 'settings.scope_mark'] as const;
/** Where the gear's «Alle Einstellungen» lands: the settings pages' own group in Meine Einstellungen. */
const SETTINGS_VIEW_ALL = '/my-settings?area=settings';
const SearchGlyph = VOCABULARY.search.glyph;
/**
 * The controls a hit or a deep link focuses: the row's control, never its label and never the reset or history
 * glyphs that sit beside it in the same column (D214 rules).
 */
const CONTROL = [
  '.setting-row-control > button:not(:disabled)',
  '.setting-row-control > input:not(:disabled)',
  '.setting-row-control > :not(.setting-row-tools) button:not(:disabled)',
  '.setting-row-control > :not(.setting-row-tools) input:not(:disabled)',
].join(', ');

let keySeq = 0;
const newKey = () => `settings-${Date.now().toString(36)}-${(keySeq += 1)}`;

/** One change as `settings_history` answers it. */
interface ChangeView {
  id: string;
  key: string;
  kind: 'set' | 'reset';
  oldValue: SettingValue | null;
  newValue: SettingValue | null;
  actor: string;
  seat: string | null;
  via: string | null;
  approvedBy: string | null;
  proposedBy: string | null;
  at: string;
}

interface Toast {
  label: string;
  undo: (() => void) | null;
}

/** `reason`: the audited reason a rule asked for (`reason_required`, e.g. a start number after a migration). */
type Write = (s: SettingEntryView, next: SettingValue | null, isUndo?: boolean, reason?: string) => Promise<void>;

/** The route's area id: `/settings` is null (the first area shows), `/settings/bank` the Bank area. */
function areaFromPath(pathname: string): string | null {
  const m = /^\/settings\/([a-z]+)\/?$/.exec(pathname);
  return m === null ? null : (m[1] ?? null);
}

export function Settings() {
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

/**
 * `/settings` opens on the first area that holds a setting (D214 rules, the audit's S1: Firma holds only two
 * page links and was a dead end), or on the first area when none does.
 */
function firstArea(catalog: SettingsCatalog): SettingsAreaEntry | null {
  return catalog.areas.find((a) => catalog.settings.some((s) => s.section === a.id)) ?? catalog.areas[0] ?? null;
}

/** Saving on change: the value in flight, the refusals per row, the toast with Rückgängig. */
function useSettingWrites(workspaceId: string | null, locale: Locale) {
  const client = useClient();
  const [pending, setPending] = useState<Record<string, SettingValue>>({});
  const [errors, setErrors] = useState<Record<string, Err>>({});
  const [toast, setToast] = useState<Toast | null>(null);
  // The value a row last tried to save (null for a reset), so a `reason_required` answer is retried with its reason.
  const [attempted, setAttempted] = useState<Record<string, SettingValue | null>>({});

  useEffect(() => {
    setPending({});
    setErrors({});
    setAttempted({});
    setToast(null);
  }, [workspaceId]);
  useEffect(() => {
    if (toast === null) return;
    const id = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(id);
  }, [toast]);

  const write: Write = useCallback(
    async (s, next, isUndo = false, reason) => {
      if (workspaceId === null) return;
      const before = { overridden: s.overridden, value: s.value };
      setAttempted((a) => ({ ...a, [s.key]: next }));
      setPending((p) => ({ ...p, [s.key]: next ?? s.default }));
      setErrors((e) => {
        const { [s.key]: _drop, ...rest } = e;
        return rest;
      });
      const why = reason !== undefined && reason.trim() !== '' ? { reason: reason.trim() } : {};
      const { body } =
        next === null
          ? await client.call('settings_reset', { workspaceId, key: s.key, idempotencyKey: newKey(), ...why })
          : await client.call('settings_set', { workspaceId, key: s.key, value: next, idempotencyKey: newKey(), ...why });
      setPending((p) => {
        const { [s.key]: _drop, ...rest } = p;
        return rest;
      });
      if (isErr(body)) {
        setErrors((e) => ({ ...e, [s.key]: body }));
        return;
      }
      reloadSettingsCatalog();
      setToast({
        label: textOf(s.presentation.label, locale),
        undo: isUndo ? null : () => void write({ ...s, overridden: true }, before.overridden ? before.value : null, true),
      });
    },
    [client, workspaceId, locale],
  );
  return { pending, errors, toast, setToast, write, attempted };
}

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

/**
 * Every matching setting, preference and page, under its area's name, best area first (D216 W1: the person's
 * preferences under Meine Einstellungen). Nothing found offers the whole Studio's search and the agent.
 */
function SearchResults({
  catalog,
  prefs,
  index,
  query,
  rows,
  typos,
  layout,
}: {
  catalog: SettingsCatalog | null;
  prefs: readonly PrefView[];
  index: readonly SettingsIndexEntry[];
  query: string;
  rows: (list: readonly SettingEntryView[]) => ReactNode;
  typos: boolean;
  layout: string;
}) {
  const { t, locale } = useI18n();
  // D220 point 4: the person's own rows beside the workspace's carry a mark on their group (`settings.scope_mark`).
  const [scopeMark] = usePref<string>('settings.scope_mark');
  const hits = searchSettings(index, query, { typos });
  if (hits.length === 0) return <NoMatch query={query.trim()} />;
  const groups: { id: string; title: string; entries: SettingsIndexEntry[] }[] = [];
  for (const { entry } of hits) {
    const id = entry.scope === 'person' ? `${MINE_AREA}:${entry.subgroup}` : entry.area;
    const title = entry.scope === 'person' && scopeMark === 'word' ? `${entry.areaLabel} · ${entry.subgroup}` : entry.scope === 'person' ? entry.subgroup : entry.areaLabel;
    const g = groups.find((x) => x.id === id);
    if (g === undefined) groups.push({ id, title, entries: [entry] });
    else g.entries.push(entry);
  }
  const columns = groups.map((g) => {
    const area = catalog?.areas.find((a) => a.id === g.id);
    const settings = g.entries.flatMap((e) => (e.kind === 'setting' && e.scope !== 'person' ? (catalog?.settings ?? []).filter((s) => s.key === e.id) : []));
    const mineRows = g.entries.flatMap((e) => (e.scope === 'person' ? prefs.filter((p) => p.key === e.id) : []));
    const pages = g.entries.flatMap((e) => (e.kind === 'page' && area !== undefined ? area.pages.filter((p) => p.id === e.id) : []));
    return {
      key: g.id,
      rows: settings.length + mineRows.length + pages.length,
      node: (
        <SettingGroup title={g.id.startsWith(`${MINE_AREA}:`) && scopeMark === 'icon' ? <MineMark title={g.title} /> : g.title} dataKey={g.id}>
          {rows(settings)}
          {mineRows.map((p) => (
            <PrefRow key={p.key} pref={p} />
          ))}
          {pages.map((p) => (
            <PageRow key={p.id} label={textOf(p.label, locale as Locale)} id={p.id} route={p.route} />
          ))}
        </SettingGroup>
      ),
    };
  });
  return (
    <div className="settings-groups" role="region" aria-label={t('settingsHub.search.results')}>
      <SettingColumns groups={columns} layout={layout} />
    </div>
  );
}

/** D216 W1 (D212 phase A): an empty search is no dead end: the whole Studio's search, or the agent, on the same words. */
function NoMatch({ query }: { query: string }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const keyboard = useKeyboardOptional();
  return (
    <div className="settings-none-block">
      <p className="settings-none">{t('settingsHub.search.none', { query })}</p>
      <div className="settings-none-acts">
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => navigate(`/search?q=${encodeURIComponent(query)}`)}>
          {t('settingsHub.search.wholeStudio')}
        </button>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => keyboard?.openPalette(query)} disabled={keyboard === null}>
          {t('settingsHub.search.askAgent')}
        </button>
      </div>
    </div>
  );
}

/** D220 point 4: a person glyph before the group of the person's own settings, its words on hover and focus. */
function MineMark({ title }: { title: string }) {
  const { t, locale } = useI18n();
  const words = `${textOf(MINE_LABEL, locale as Locale)}: ${t('settingsHub.mineOnly')}`;
  return (
    <span className="settings-mine">
      <Tooltip content={words} align="start">
        <span className="settings-mine-mark" tabIndex={0} aria-label={words}>
          <NavIcon name="personal" size={16} />
        </span>
      </Tooltip>
      {title}
    </span>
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

/**
 * D220 (judge, 21.11.2026): a page of Meine Einstellungen whose name is also a workspace area ("Bank") is called
 * "Seite Bank" in the docked column and the title, so two entries never say the same word.
 */
function subName(label: { en: string; 'de-CH': string }, catalog: SettingsCatalog | null, locale: Locale): string {
  const name = textOf(label, locale);
  const clash = (catalog?.areas ?? []).some((a) => textOf(a.label, locale) === name);
  return clash ? (locale === 'en' ? `${name} page` : `Seite ${name}`) : name;
}

/** True below 768px, where the Studio's menu is a drawer (false in jsdom without matchMedia). */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 767px)');
    const update = (): void => setNarrow(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return narrow;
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

// --- the chosen area ----------------------------------------------------------------------------------

function AreaRows({
  catalog,
  area,
  locale,
  rows,
  layout,
}: {
  catalog: SettingsCatalog;
  area: SettingsAreaEntry;
  locale: Locale;
  rows: (list: readonly SettingEntryView[]) => ReactNode;
  layout: string;
}) {
  const { t } = useI18n();
  const groups: { label: string; rows: SettingEntryView[] }[] = [];
  for (const s of catalog.settings.filter((x) => x.section === area.id)) {
    const label = textOf(s.presentation.subgroup, locale);
    const g = groups.find((x) => x.label === label);
    if (g === undefined) groups.push({ label, rows: [s] });
    else g.rows.push(s);
  }
  // D216 E1: the groups in the settings columns, the pages of the area as their last group.
  const columns = groups.map((g) => ({
    key: g.label,
    rows: g.rows.length,
    node: <SettingGroup title={g.label}>{rows(g.rows)}</SettingGroup>,
  }));
  // US-A21.6 and US-A14.12: the QR auto-apply dial and the write-off threshold, settings of their own verbs.
  if (area.id === 'bank') {
    columns.push({ key: '__payment_dials', rows: 2, node: <PaymentDials /> });
  }
  // UI pass 25.11.2026 (Projekte und Zeit, pick A): the Tarife moved off the Zeit page to the Zeit settings (T20).
  if (area.id === 'verkauf') {
    columns.push({ key: '__time_rates', rows: 4, node: <RateCards /> });
  }
  if (area.pages.length > 0) {
    columns.push({
      key: '__pages',
      rows: area.pages.length,
      node: (
        <SettingGroup title={t('settingsHub.pages')}>
          {area.pages.map((p) => (
            <PageRow key={p.id} label={textOf(p.label, locale)} id={p.id} route={p.route} />
          ))}
        </SettingGroup>
      ),
    });
  }
  return (
    <div className="settings-groups" data-area={area.id}>
      <SettingColumns groups={columns} layout={layout} />
    </div>
  );
}

/**
 * A settings page of the area: the word itself is the link, the whole row its target (D214 rules, the owner's
 * "1990s button" finding S2). No Öffnen glyph in the control column and no hover tint.
 */
function PageRow({ label, id, route }: { label: string; id: string; route: string }) {
  return (
    <SettingRow
      label={
        <Link className="settings-page-link" to={route}>
          {label}
        </Link>
      }
      dataKey={`page:${id}`}
    >
      {null}
    </SettingRow>
  );
}

function Row({
  setting: s,
  areas,
  workspaceId,
  locale,
  value,
  error,
  range,
  onChange,
  onReset,
  onReason,
}: {
  setting: SettingEntryView;
  areas: readonly SettingsAreaEntry[];
  workspaceId: string;
  locale: Locale;
  value: SettingValue;
  error: Err | null;
  /** A10 US-A10.15: the series a start-number row sets, from `list_number_ranges`. */
  range?: NumberRange | undefined;
  onChange: (next: SettingValue) => void;
  onReset: () => void;
  /** Retry the refused change with the reason its rule asked for (`reason_required`). */
  onReason: (reason: string) => void;
}) {
  const { t } = useI18n();
  const { can } = useCapabilities();
  const labelId = useId();
  const [historyOpen, setHistoryOpen] = useState(false);
  const allowed = can(s.owningCapability);
  const label = textOf(s.presentation.label, locale);
  const description = plainDescription(s, locale);
  // A41 ask-first, unanswered: the row's dot in the warn ink and these words first on the label's tip; the
  // answer is the row's own "Vorschlag übernehmen" (or any pick in the control), never a line under the row.
  const open = s.askFirst && !s.answered;
  const question = open ? t('settingsHub.question', { value: valueWords(s, s.default, locale, areas) }) : '';
  const numbers = numberRangeExtras(range, value, t, !allowed, onChange);
  const tip =
    description === '' && !s.humanOnly && !open && numbers.tip === null ? undefined : (
      <>
        {open && <span className="settings-tip-line">{question}</span>}
        {numbers.tip}
        {description !== '' && <span className="settings-tip-line">{description}</span>}
        {s.humanOnly && <span className="settings-tip-line">{t('settingsHub.humanOnly')}</span>}
      </>
    );
  return (
    <SettingRow
      label={label}
      labelId={labelId}
      dataKey={s.key}
      {...(tip !== undefined ? { description: tip } : {})}
      changed={s.overridden}
      open={open}
      reset={allowed && (s.overridden || s.stale === true) ? { defaultLabel: valueWords(s, s.default, locale, areas), onReset } : undefined}
      tools={
        <>
          {open && allowed && (
            <IconButton icon="done" small name={t('settingsHub.accept')} context={question} onClick={() => onChange(s.default)} />
          )}
          {numbers.tools}
          <IconButton icon="history" small context={label} aria-expanded={historyOpen} onClick={() => setHistoryOpen((o) => !o)} />
        </>
      }
      mark={
        allowed ? undefined : (
          <Tooltip content={t('settingsHub.lock.noRight')}>
            <span className="settings-lock" tabIndex={0} aria-label={t('settingsHub.lock.noRight')}>
              <LockGlyph size={14} />
            </span>
          </Tooltip>
        )
      }
      status={
        <>
          {error !== null && (
            <p className="status-line status-error" role="alert">
              {refusalText(t, error, { own: 'settingsHub.refusal', params: refusalParams(error) })}
            </p>
          )}
          {error !== null && error.error === 'reason_required' && allowed && <ReasonField context={label} onSubmit={onReason} />}
          {historyOpen && <History setting={s} areas={areas} workspaceId={workspaceId} locale={locale} />}
        </>
      }
    >
      <SettingControl setting={s} value={value} areas={areas} labelId={labelId} disabled={!allowed} locale={locale} onChange={onChange} />
    </SettingRow>
  );
}

/** The refusal's own words for its message placeholders (`{minimum}`, `{highestNumber}`, `{display}`, ...). */
function refusalParams(error: Err): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(error)) {
    if (typeof v === 'string' || typeof v === 'number') params[k] = String(v);
  }
  return params;
}

/**
 * A rule asked for a reason (`reason_required`): one text field on the row's status line and a check that saves
 * the same change again with it. The reason lands in the row's Änderungen (D172, an audited override).
 */
function ReasonField({ context, onSubmit }: { context: string; onSubmit: (reason: string) => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const ready = reason.trim() !== '';
  return (
    <form
      className="settings-reason"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSubmit(reason);
      }}
    >
      <input
        className="field settings-text"
        value={reason}
        aria-label={t('settingsHub.reason.label')}
        placeholder={t('settingsHub.reason.label')}
        onChange={(e) => setReason(e.target.value)}
      />
      <IconButton icon="done" small type="submit" name={t('settingsHub.reason.save')} context={context} disabled={!ready} />
    </form>
  );
}

// --- the row's Änderungen -----------------------------------------------------------------------------

type NameOf = (id: string) => string;

function who(c: ChangeView, t: (key: string, p?: Record<string, string>) => string, nameOf: NameOf): string {
  if (c.via === 'vorschlag') return t('settingsHub.history.viaProposal', { person: seatName(c.approvedBy ?? c.actor, t, nameOf) });
  if (c.via === 'standing') return t('settingsHub.history.viaStanding');
  // Re-check L3: a plugin's change says a plugin made it, under whose installation (the plugin runs as them).
  if (c.seat === 'plugin') return t('settingsHub.history.plugin', { person: seatName(c.actor, t, nameOf) });
  if (c.seat === 'agent') return t('settingsHub.history.agent');
  return seatName(c.actor, t, nameOf);
}

/** Critic L4: a person by the name the roster knows (`useSeatNames`), never the raw member id. */
function seatName(actor: string, t: (key: string) => string, nameOf: NameOf): string {
  if (actor === 'studio') return t('settingsHub.history.you');
  if (actor === 'agent') return t('settingsHub.history.agent');
  return nameOf(actor);
}

/** The roster's names for the history lines. */
function useNameOf(): NameOf {
  const names = useSeatNames();
  return (id: string) => names(id).label;
}

/** The day of a change in the person's own date format (`appearance.date_format`, D195), like every date. */
function when(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at;
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return formatDate(day);
}

/** The row's Änderungen: who, from what, to what, when, how. */
function History({ setting: s, areas, workspaceId, locale }: { setting: SettingEntryView; areas: readonly SettingsAreaEntry[]; workspaceId: string; locale: Locale }) {
  const { t } = useI18n();
  const client = useClient();
  const nameOf = useNameOf();
  const [changes, setChanges] = useState<ChangeView[] | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const { body } = await client.call('settings_history', { workspaceId, key: s.key, limit: 10 });
      if (live) setChanges(isErr(body) ? [] : ((body as { changes?: ChangeView[] }).changes ?? []));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, s.key, s.value]);
  if (changes === null) return null;
  if (changes.length === 0) return <p className="settings-history-empty">{t('settingsHub.history.none')}</p>;
  const words = (v: SettingValue | null) => valueWords(s, v ?? s.default, locale, areas);
  return (
    <ul className="settings-history" aria-label={t('settingsHub.history.name')}>
      {changes.map((c) => (
        <li key={c.id}>
          <span className="t-num">{when(c.at)}</span> {words(c.oldValue)} → {c.kind === 'reset' ? t('settingsHub.history.default') : words(c.newValue)} · {who(c, t, nameOf)}
        </li>
      ))}
    </ul>
  );
}
