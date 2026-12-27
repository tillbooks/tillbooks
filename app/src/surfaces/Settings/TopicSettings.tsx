/**
 * D260 point 1 to 4 (owner's pick, 03.12.2026): THE EINSTELLUNGEN BY TOPIC (`settings.screen_model = replace`, the
 * default). The list of topics takes the menu's place in the side column (`SettingsRail`, mounted by the Shell); this
 * page is the rows of the chosen topic, in one column (`settings.layout = one_column`), label left, control right, the
 * group headings sticky under the page header.
 *
 * - The topics are a presentation layer (`topics.ts`): the workspace areas, their keys and `agent.settings_sections`
 *   stay as they are. "Seiten" holds every page's view preferences, one entry per page ("Seiten › Bank").
 * - The search and "Geändert" (`settings.search_mode = filter`) narrow the list to the topics with a hit and the page
 *   to the hit rows, grouped "Topic › Group", the searched words marked. Nothing found offers the whole Studio's
 *   search and the agent. `/` and Cmd/Ctrl F focus the search.
 * - A row's hover tools: copy its `?focus=` link, its reset (only while changed), its Änderungen. A group's reset puts
 *   every changed row back, with Rückgängig; the page gear puts all of the person's own settings back the same way.
 * - Person rows carry the person mark (`settings.scope_mark`) on every row.
 * - The phone (<768px) drills in: the list of topics, then a topic with "‹ Einstellungen".
 * - Without the Shell's list (a page rendered alone, or while the side column holds the menu editor) the list stands
 *   on the page beside the rows.
 */
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { useRailOptional } from '../../app/nav-prefs';
import { NavIcon } from '../../app/nav-icons';
import { NotFound } from '../../app/NotFound';
import { useCapabilities } from '../../lib/capabilities';
import { textOf, useSettingsCatalog, type Locale, type SettingEntryView, type SettingsCatalog } from '../../lib/settings-index';
import { usePref, usePrefsCatalog, type PrefValue, type PrefView, type PrefsStore } from '../../lib/prefs';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SettingColumns, SettingGroup, type ColumnGroup } from '../../components/SettingRow';
import { IconButton } from '../../components/IconButton';
import { Tooltip, TooltipPortalContext } from '../../components/Tooltip';
import { ErrorBanner, NoWorkspaceState, Skeleton, isRightRefusal } from '../../components/states';
import { PageViewMenu } from '../../components/PageViewMenu';
import { PrefRow } from '../MySettings/MySettings';
import { RateCards } from '../Time/RateCards';
import { NUMBER_START_PREFIX, useNumberRanges } from './NumberRanges';
import { PaymentDials } from './PaymentDials';
import { ApiTokens } from './ApiTokens';
import { KonzernDepthRow } from '../Konzern/KonzernDepthRow';
import { markWords } from '../../components/markWords';
import { CONTROL, NoMatch, PageRow, Row, copyText, useNarrow, useSettingWrites, type Write } from './SettingsParts';
import { SettingsNavProvider, useHasSettingsNav, useSettingsNav } from './SettingsNav';
import { ChangedChip, NavSearch, SettingsList } from './SettingsRail';
import { useSettingsModel, type NavEntry, type PlacedHit, type SettingsModel } from './useSettingsModel';
import { isPagePrefArea, membersOf, selectionPath, topicOf, type TopicSelection } from './topics';
import { MenuAreasPanel } from '../../app/MenuAreasPanel';
import './Settings.css';
import { takesTyping } from '../../lib/typing';

/** D260 point 4: the page gear (Aufbau, Zeilen, Gliederung, Suche, Zeichen für deine), with "Zurück auf Standard". */
export const TOPIC_VIEW_KEYS = ['settings.screen_model', 'settings.layout', 'settings.grouping', 'settings.search_mode', 'settings.scope_mark'] as const;

/**
 * D260 point 3: THE SLOT FOR THE MENU'S AREAS PANEL (`MenuAreasPanel`: which areas the menu shows, their order). The
 * fix round put it at the TOP of the topic "Menü und Bereiche", over the menu's view preferences ("Ansicht des Menüs").
 */
export function MenuAreasPanelSlot(): ReactNode {
  // The panel edits the live menu, so it needs the Shell's rail state; a page mounted without the Shell shows the rows only.
  const rail = useRailOptional();
  return rail === null ? null : <MenuAreasPanel />;
}

/** One group of rows on the page. */
interface Block {
  key: string;
  title: string;
  settings: SettingEntryView[];
  prefs: PrefView[];
  pages: { id: string; label: string; route: string; why?: string }[];
  /** A group drawn by its own component (the payment dials, the rate cards). */
  node?: ReactNode;
  /** An act of the whole group beside its heading ("Menü bearbeiten"). */
  action?: ReactNode;
}

const block = (key: string, title: string, rest: Partial<Block> = {}): Block => ({ key, title, settings: [], prefs: [], pages: [], ...rest });

/** A workspace area's groups: its settings by subgroup, its own extra groups, then its pages. */
function areaBlocks(catalog: SettingsCatalog, areaId: string, locale: Locale, pagesWord: string): Block[] {
  const area = catalog.areas.find((a) => a.id === areaId);
  if (area === undefined) return [];
  const out: Block[] = [];
  for (const s of catalog.settings.filter((x) => x.section === area.id)) {
    const title = textOf(s.presentation.subgroup, locale);
    const key = `${area.id}:${title}`;
    const b = out.find((x) => x.key === key) ?? out[out.push(block(key, title)) - 1];
    b?.settings.push(s);
  }
  // US-A21.6 and US-A14.12: the QR auto-apply dial and the write-off threshold, settings of their own verbs.
  if (area.id === 'bank') out.push(block('__payment_dials', '', { node: <PaymentDials /> }));
  // D264: the person's own API tokens, served instances only (the block renders nothing locally).
  if (area.id === 'agent') out.push(block('__api_tokens', '', { node: <ApiTokens /> }));
  // A46 K2 (US-A46.1): the Konzern depth, shown only in a company of a group to a reader the group names.
  if (area.id === 'bereiche') out.push(block('__konzern', '', { node: <KonzernDepthRow /> }));
  // UI pass 25.11.2026: the Tarife live with the Verkauf settings.
  if (area.id === 'verkauf') out.push(block('__time_rates', '', { node: <RateCards /> }));
  if (area.pages.length > 0) {
    out.push(
      // D260 fix round: outside search a heading is the group's name only, never a path.
      block(`${area.id}:__pages`, pagesWord, {
        pages: area.pages.map((p) => ({ id: p.id, label: textOf(p.label, locale), route: p.route })),
      }),
    );
  }
  return out;
}

function prefBlock(prefs: readonly PrefView[], areaId: string, locale: Locale): Block | null {
  const mine = prefs.filter((p) => p.area.id === areaId);
  const first = mine[0];
  if (first === undefined) return null;
  return block(`pref:${areaId}`, textOf(first.area.label, locale), { prefs: mine });
}

/** The preference areas whose view a person sets per page, in registry order. */
function pageAreas(prefs: readonly PrefView[]): string[] {
  const out: string[] = [];
  for (const p of prefs) if (isPagePrefArea(p.area.id) && !out.includes(p.area.id)) out.push(p.area.id);
  return out;
}

/** The groups of a topic (or of one page under Seiten). */
function topicBlocks(sel: TopicSelection, catalog: SettingsCatalog | null, prefs: readonly PrefView[], locale: Locale, pagesWord: string): Block[] {
  if (sel.topic === 'seiten') {
    const ids = sel.page !== null ? [sel.page] : pageAreas(prefs);
    return ids.map((id) => prefBlock(prefs, id, locale)).filter((b): b is Block => b !== null);
  }
  return membersOf(sel.topic).flatMap((m) => {
    if (m.kind === 'pref') {
      const b = prefBlock(prefs, m.id, locale);
      return b === null ? [] : [b];
    }
    return catalog === null ? [] : areaBlocks(catalog, m.id, locale, pagesWord);
  });
}

/** D216's split: Meine Einstellungen (or one of its pages), or one workspace area. */
function splitBlocks(shown: string | null, catalog: SettingsCatalog | null, prefs: readonly PrefView[], locale: Locale, pagesWord: string): Block[] {
  if (shown === 'mine') {
    const ids: string[] = [];
    for (const p of prefs) if (!ids.includes(p.area.id)) ids.push(p.area.id);
    return ids.map((id) => prefBlock(prefs, id, locale)).filter((b): b is Block => b !== null);
  }
  if (shown?.startsWith('mine:') === true) {
    const b = prefBlock(prefs, shown.slice('mine:'.length), locale);
    return b === null ? [] : [b];
  }
  if (shown?.startsWith('area:') === true && catalog !== null) return areaBlocks(catalog, shown.slice('area:'.length), locale, pagesWord);
  return [];
}

/** The hits, grouped "Topic › Group" in the list's order. */
function hitBlocks(hits: readonly PlacedHit[], entries: readonly NavEntry[], catalog: SettingsCatalog | null, prefs: readonly PrefView[], locale: Locale, pagesWord: string): Block[] {
  const order = new Map(entries.map((e, i) => [e.id, i]));
  const subs = new Map(entries.flatMap((e) => (e.subs ?? []).map((s) => [s.id, s.label] as const)));
  const sorted = [...hits].sort((a, b) => (order.get(a.place) ?? 99) - (order.get(b.place) ?? 99));
  const out: Block[] = [];
  for (const h of sorted) {
    const place = entries.find((e) => e.id === h.place)?.label ?? '';
    const e = h.entry;
    let key: string;
    let group: string;
    const into = (k: string, title: string): Block => out.find((x) => x.key === k) ?? (out[out.push(block(k, title)) - 1] as Block);
    if (e.scope === 'person') {
      const p = prefs.find((x) => x.key === e.id);
      if (p === undefined) continue;
      group = h.sub !== null ? (subs.get(h.sub) ?? textOf(p.area.label, locale)) : textOf(p.area.label, locale);
      key = `${h.place}|pref:${p.area.id}`;
      into(key, `${place} › ${group}`).prefs.push(p);
    } else if (e.kind === 'page') {
      const area = catalog?.areas.find((a) => a.id === e.area);
      const page = area?.pages.find((x) => x.id === e.id);
      if (area === undefined || page === undefined) continue;
      key = `${h.place}|${area.id}:__pages`;
      into(key, `${place} › ${pagesWord}`).pages.push({ id: page.id, label: textOf(page.label, locale), route: page.route, ...(h.why !== undefined ? { why: h.why } : {}) });
    } else {
      const s = catalog?.settings.find((x) => x.key === e.id);
      if (s === undefined) continue;
      group = textOf(s.presentation.subgroup, locale);
      key = `${h.place}|${s.section}:${group}`;
      into(key, `${place} › ${group}`).settings.push(s);
    }
  }
  return out;
}

/** The link a copied row opens: one form that every grouping reads (`/settings/<area>`, `/my-settings?area=`). */
function focusPath(key: string, catalog: SettingsCatalog | null, prefs: readonly PrefView[]): string | null {
  const p = prefs.find((x) => x.key === key);
  if (p !== undefined) return `/my-settings?area=${encodeURIComponent(p.area.id)}&focus=${encodeURIComponent(key)}`;
  const s = catalog?.settings.find((x) => x.key === key);
  if (s !== undefined) return `/settings/${encodeURIComponent(s.section)}?focus=${encodeURIComponent(key)}`;
  return null;
}

/** Where a key stands in the topics: its topic, and its page under Seiten. */
function selectionFor(key: string, catalog: SettingsCatalog | null, prefs: readonly PrefView[]): TopicSelection | null {
  const p = prefs.find((x) => x.key === key);
  if (p !== undefined) return isPagePrefArea(p.area.id) ? { topic: 'seiten', page: p.area.id } : { topic: topicOf('pref', p.area.id), page: null };
  const s = catalog?.settings.find((x) => x.key === key);
  return s === undefined ? null : { topic: topicOf('area', s.section), page: null };
}

export function TopicSettings() {
  // The Shell mounts the provider (its list in the side column reads the same state); a page alone mounts its own.
  if (!useHasSettingsNav()) {
    return (
      <SettingsNavProvider>
        <TopicPage standalone />
      </SettingsNavProvider>
    );
  }
  return <TopicPage standalone={false} />;
}

/** The person sign before a person row (`settings.scope_mark = icon`), its words on hover. */
function PersonMark({ words }: { words: string }) {
  return (
    <Tooltip content={words} align="start">
      <span className="settings-mine-mark" role="img" aria-label={words}>
        <NavIcon name="self" size={16} />
      </span>
    </Tooltip>
  );
}

function TopicPage({ standalone }: { standalone: boolean }) {
  const { t, locale: rawLocale } = useI18n();
  const locale = rawLocale as Locale;
  const workspaceId = useWorkspaceId();
  const nav = useSettingsNav();
  const model: SettingsModel = useSettingsModel();
  const rail = useRailOptional();
  const narrow = useNarrow();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const focus = params.get('focus');
  const titleId = useId();
  const { can } = useCapabilities();
  const { catalog } = model;
  const { status: prefsStatus, error: prefsError, prefs: prefsOrNull, reload: reloadPrefs, store } = usePrefsCatalog();
  const prefs = prefsOrNull ?? [];
  // The model reads the same shared catalog; its read error and retry are the page's.
  const catalogState = useSettingsCatalog(workspaceId);
  const { pending, errors, toast, setToast, write, attempted } = useSettingWrites(workspaceId, locale);
  const numberRanges = useNumberRanges(workspaceId, catalog?.settings.some((s) => s.key.startsWith(NUMBER_START_PREFIX)) ?? false, catalog);
  const [layout] = usePref<string>('settings.layout');
  const [scopeMark] = usePref<string>('settings.scope_mark');
  const query = nav.query.trim();
  const pagesWord = t('settingsHub.pages');
  const mineWords = t('settingsHub.mineOnly');

  // `/` and Cmd/Ctrl F: the settings search, wherever it stands (the side column, or the page on a phone).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const find = (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f';
      const slash = event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !takesTyping(event.target);
      if (!find && !slash) return;
      const field = document.querySelector<HTMLInputElement>('.settings-search-field');
      if (field === null) return;
      event.preventDefault();
      event.stopPropagation();
      field.focus();
      field.select();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  // A deep link whose key stands elsewhere (`/settings?focus=`, `/my-settings?focus=`) moves to the key's own topic.
  useEffect(() => {
    if (!model.topics || focus === null || (catalog === null && prefsOrNull === null)) return;
    const target = selectionFor(focus, catalog, prefs);
    if (target === null) return;
    const here = model.selection;
    if (here !== null && here.topic === target.topic && here.page === target.page) return;
    navigate(`${selectionPath(target)}?focus=${encodeURIComponent(focus)}`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, catalog, prefsOrNull === null, model.topics, model.selection?.topic, model.selection?.page]);

  // `?focus=<key>`: scroll to the row and focus its control, once per deep link (D152 rule 5's precedent).
  const focused = useRef<string | null>(null);
  useEffect(() => {
    const target = focus === null ? null : `${pathname}?${focus}`;
    if (target === null || focused.current === target) return;
    const row = document.querySelector(`.setting-row[data-key="${CSS.escape(focus ?? '')}"]`);
    if (row === null) return;
    focused.current = target;
    (row as HTMLElement).scrollIntoView?.({ block: 'center' });
    (row.querySelector(CONTROL) as HTMLElement | null)?.focus();
  });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (model.selected === 'not_found') return <NotFound />;

  // --- what the page shows ---------------------------------------------------------------------------
  const drillList = narrow && model.selected === null;
  const filtering = model.filtering;
  let blocks: Block[] = [];
  let needsCatalog = false;
  let needsPrefs = false;
  // What stands over the groups, full width (the menu's areas panel).
  let lead: ReactNode = null;
  let menuTopic = false;
  if (filtering) {
    blocks = hitBlocks(model.hits ?? [], model.entries, catalog, prefs, locale, pagesWord);
    needsCatalog = true;
    needsPrefs = true;
  } else if (!drillList && model.topics) {
    const sel = model.selection ?? { topic: 'allgemein' as const, page: null };
    blocks = topicBlocks(sel, catalog, prefs, locale, pagesWord);
    const members = sel.topic === 'seiten' ? [] : membersOf(sel.topic);
    needsCatalog = members.some((m) => m.kind === 'area');
    needsPrefs = sel.topic === 'seiten' || members.some((m) => m.kind === 'pref');
    if (sel.topic === 'menue') {
      // Round 3: the areas card at the top and the editor ARE the menu editor here, so no second door to it below
      // them (no «Menü bearbeiten» beside the group, no «Bearbeiten» on the menu's structured rows).
      const navBlock = blocks.find((b) => b.key === 'pref:nav');
      if (navBlock !== undefined) navBlock.title = t('settingsHub.menuView');
      lead = <MenuAreasPanelSlot />;
      menuTopic = true;
    }
  } else if (!drillList) {
    const shown = model.shown;
    blocks = splitBlocks(shown, catalog, prefs, locale, pagesWord);
    needsCatalog = shown?.startsWith('area:') === true || shown === null;
    needsPrefs = shown?.startsWith('mine') === true;
  }

  // Fix round: with the person sign on (`settings.scope_mark = icon`), every row of every topic keeps the sign's column,
  // so the names stand at one edge on every page (Bank und Zahlungen too, which holds no person row).
  const leadOn = scopeMark === 'icon' && model.topics;
  const mark = (text: string): ReactNode => (filtering && query !== '' ? markWords(text, query) : text);
  const personName = (text: string): ReactNode =>
    scopeMark === 'word' ? (
      <>
        {mark(text)}
        <span className="settings-mine-word"> · {mineWords}</span>
      </>
    ) : (
      mark(text)
    );

  const copyLink = (key: string) => {
    const path = focusPath(key, catalog, prefs);
    if (path === null) return;
    const url = `${window.location.origin}${path}`;
    void copyText(url).then((ok) => setToast({ label: '', undo: null, text: ok ? t('settingsHub.linkCopied') : url }));
  };

  const settingRow = (s: SettingEntryView) =>
    catalog === null ? null : (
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
        {...(leadOn ? { lead: null } : {})}
        marked={mark}
        onCopyLink={() => copyLink(s.key)}
      />
    );
  const prefRow = (p: PrefView) => {
    const person = p.scope === 'person';
    return (
      <PrefRow
        key={p.key}
        pref={p}
        {...(leadOn ? { lead: person ? <PersonMark words={mineWords} /> : null } : {})}
        marked={person ? personName : mark}
        onCopyLink={() => copyLink(p.key)}
        noEditor={menuTopic}
      />
    );
  };

  const groupReset = (b: Block): ReactNode => {
    const settings = b.settings.filter((s) => s.overridden && can(s.owningCapability));
    const changedPrefs = b.prefs.filter((p) => !p.isDefault);
    if (settings.length === 0 && changedPrefs.length === 0) return null;
    const title = b.title;
    return (
      <IconButton
        icon="reset"
        small
        name={t('settingsHub.groupReset')}
        context={title}
        onClick={() => void resetGroup(settings, changedPrefs, write, store, (undo) => setToast({ label: title, undo, text: t('settingsHub.groupResetDone', { group: title }) }))}
      />
    );
  };

  const columns: ColumnGroup[] = blocks.map((b) =>
    b.node !== undefined
      ? { key: b.key, rows: 2, node: b.node }
      : {
          key: b.key,
          rows: b.settings.length + b.prefs.length + b.pages.length,
          node: (
            <>
              <SettingGroup
                title={b.title}
                dataKey={b.key}
                action={
                  b.action === undefined && groupReset(b) === null ? undefined : (
                    <span className="settings-group-acts">
                      {b.action}
                      {groupReset(b)}
                    </span>
                  )
                }
              >
                {b.settings.map(settingRow)}
                {b.prefs.map(prefRow)}
                {b.pages.map((p) => (
                  <PageRow key={p.id} label={mark(p.label)} id={p.id} route={p.route} {...(p.why !== undefined ? { why: mark(p.why) } : {})} />
                ))}
              </SettingGroup>
            </>
          ),
        },
  );

  // --- the states ------------------------------------------------------------------------------------
  let rows: ReactNode;
  // The company's settings refused for a missing right: the person's own rows on the page stay hers to set (ui87, A5).
  const catalogRefused = needsCatalog && catalog === null && isRightRefusal(catalogState.error);
  const catalogMissing = needsCatalog && catalog === null && !catalogRefused;
  const prefsMissing = needsPrefs && prefsOrNull === null;
  // Fix round: a failed read says so on the first load ("Die Einstellungen liessen sich nicht laden", "Erneut
  // versuchen"), and over the rows it still holds from before.
  const catalogFailed = needsCatalog && catalogState.error !== null;
  const prefsFailed = needsPrefs && prefsStatus === 'error';
  const failed = catalogFailed ? (
    <ErrorBanner context="read" message={t('settingsHub.loadFailed')} error={catalogState.error ?? undefined} onRetry={catalogState.reload} />
  ) : prefsFailed ? (
    <ErrorBanner context="read" message={t('settingsHub.loadFailed')} error={prefsError ?? undefined} onRetry={() => void reloadPrefs()} />
  ) : null;
  if (drillList && !filtering) rows = null;
  else if (catalogRefused && blocks.length === 0 && !prefsMissing) rows = failed;
  else if ((catalogMissing && catalogFailed) || (prefsFailed && prefsOrNull === null)) rows = failed;
  else if ((catalogMissing && !filtering) || (prefsMissing && !filtering) || (filtering && catalog === null && prefsOrNull === null)) rows = <Skeleton rows={6} labelKey="settingsHub.loading" />;
  else if (filtering && blocks.length === 0) rows = <NoMatch query={query} text={t('settingsHub.search.nothing')} />;
  else
    rows = (
      <>
      {!catalogRefused && failed}
      <div className="settings-groups" {...(filtering ? { role: 'region', 'aria-label': t('settingsHub.search.results') } : {})}>
        {lead !== null && <div className="settings-lead">{lead}</div>}
        <SettingColumns groups={columns} layout={layout} />
      </div>
      {catalogRefused && failed}
      </>
    );
  // The phone: the search and "Geändert" head every level (the topics and a topic's page, fix round); while searching
  // the page shows the matching ROWS grouped "Topic › Group", the topics list stepping aside.
  const body = narrow ? (
    <>
      <div className="settings-phone-search">
        <NavSearch />
        <div className="settings-nav-chips">
          <ChangedChip />
        </div>
      </div>
      {drillList && !filtering && <SettingsList variant="page" drill hideSearch />}
      {rows}
    </>
  ) : (
    rows
  );

  // --- the title ---------------------------------------------------------------------------------------
  let title: string;
  if (filtering) title = query !== '' ? t('settingsHub.search.heading') : t('settingsHub.changed');
  else if (drillList) title = t('settingsHub.title');
  else {
    const shown = model.shown;
    const entry = model.entries.find((e) => e.id === shown);
    const parent = model.entries.find((e) => (e.subs ?? []).some((s) => s.id === shown));
    const sub = parent?.subs?.find((s) => s.id === shown);
    title = sub !== undefined && parent !== undefined ? `${parent.label} › ${sub.label}` : (entry?.label ?? t('settingsHub.title'));
  }

  const allMine = (close: () => void) => {
    const changed = prefs.filter((p) => p.scope === 'person' && !p.isDefault);
    return (
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        disabled={changed.length === 0 || store === null}
        onClick={() => {
          close();
          void resetAllMine(changed, store, (undo) => setToast({ label: '', undo, text: t('settingsHub.allMineDone') }));
        }}
      >
        {t('settingsHub.allMine')}
      </button>
    );
  };
  // Fix round: on the settings page the gear keeps «Alle meine Einstellungen auf Standard», never «Alle Einstellungen».
  // Round 3: ONE reset in the gear. «Alle meine Einstellungen auf Standard» already covers the gear's own choices (they
  // are the person's), so the gear's «Zurück auf Standard» stays off here.
  const gear = <PageViewMenu keys={TOPIC_VIEW_KEYS} extra={allMine} reset={false} />;
  const hitCount = filtering ? blocks.reduce((n, b) => n + b.settings.length + b.prefs.length + b.pages.length, 0) : 0;
  const countAside = filtering ? <span className="settings-hit-count">{t('settingsHub.search.count', { count: hitCount })}</span> : undefined;
  // The phone's topic page goes back to the list; the list itself goes back to the page the person came from.
  const back = !narrow ? false : drillList ? (nav.from === null ? false : { path: nav.from.path, label: nav.from.label }) : { path: '/settings', label: t('settingsHub.title') };
  // Beside the rows only when no list stands in the side column: a page alone, or the side column holds the editor.
  const inlineList = !narrow && (standalone || rail?.customising === true);

  const main = (
    <div className="settings-main">
      <SurfaceHeader title={title} titleId={titleId} help={<SurfaceHelp surface="Settings" />} titleAside={countAside} actions={gear} back={back} />
      {body}
    </div>
  );

  return (
    <section className="settings-surface settings-topics" aria-labelledby={titleId} data-topics={model.topics ? '' : undefined} data-lead={leadOn ? '' : undefined}>
      <TooltipPortalContext.Provider value={true}>
        {inlineList ? (
          <div className="settings-layout settings-layout--topics">
            <SettingsList variant="page" />
            {main}
          </div>
        ) : (
          main
        )}
      </TooltipPortalContext.Provider>
      {toast !== null && (
        <div className="settings-toast" role="status">
          <span>{toast.text ?? t('settingsHub.saved', { setting: toast.label })}</span>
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

// --- the resets with Rückgängig --------------------------------------------------------------------------

/** A group back to its defaults: every changed row, then one toast whose Rückgängig sets them all back. */
async function resetGroup(
  settings: readonly SettingEntryView[],
  changedPrefs: readonly PrefView[],
  write: Write,
  store: PrefsStore | null,
  withUndo: (undo: () => void) => void,
): Promise<void> {
  const before = settings.map((s) => ({ s, value: s.value }));
  const prefsBefore = changedPrefs.map((p) => ({ key: p.key, value: p.value }));
  for (const s of settings) await write(s, null, true);
  for (const p of changedPrefs) await store?.reset(p.key);
  withUndo(() => {
    for (const { s, value } of before) void write({ ...s, overridden: false }, value, true);
    for (const { key, value } of prefsBefore) void store?.set(key, value);
  });
}

/** Every one of the person's own settings back to its default, with one Rückgängig. */
async function resetAllMine(changed: readonly PrefView[], store: PrefsStore | null, withUndo: (undo: () => void) => void): Promise<void> {
  if (store === null) return;
  const before: { key: string; value: PrefValue }[] = changed.map((p) => ({ key: p.key, value: p.value }));
  for (const p of changed) await store.reset(p.key);
  withUndo(() => {
    for (const { key, value } of before) void store.set(key, value);
  });
}

export default TopicSettings;
