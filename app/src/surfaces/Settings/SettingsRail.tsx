/**
 * D260 point 1 (Aufbau A, owner, 03.12.2026): THE SETTINGS LIST IN THE MENU'S PLACE. On a settings route the Shell
 * swaps the side column's contents for this list, in the same column, so there are never two side columns:
 *
 *   ‹ <last page>                «      back to the page the person came from (focus restored); fold to icons
 *                                       (the menu's own « toggle; folded, the strip keeps a "‹" back)
 *   Einstellungen
 *   [ Einstellung suchen      / ]       the one settings search (`/` or Cmd/Ctrl F focus it, Escape clears)
 *   (• Geändert)                        only rows that differ from their default, alone or with a query
 *   Allgemein ... Zugriff und Daten     the topics (or D216's split), Seiten with one entry per page
 *
 * While the search has text or "Geändert" is on (`settings.search_mode = filter`, the default), the list keeps only
 * the entries with a hit, each with its count, the searched words marked; `results` keeps the list whole. Folded
 * (`settings.nav_folded`), the list is its icons, their words on hover. Arrow keys move through the list.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { NavIcon } from '../../app/nav-icons';
import { Tooltip, TooltipPortalContext } from '../../components/Tooltip';
import { ChevronDownGlyph, ChevronRightGlyph, VOCABULARY } from '../../components/icons';
import { IconButton } from '../../components/IconButton';
import { useSettingsNav } from './SettingsNav';
import { useSettingsModel, type NavEntry } from './useSettingsModel';
import { markWords } from '../../components/markWords';
import { CONTROL } from './SettingsParts';
import './Settings.css';

const SearchGlyph = VOCABULARY.search.glyph;

/** Move focus through the list's links with the arrow keys, Home and End. */
function moveFocus(list: HTMLElement | null, from: Element | null, step: 1 | -1 | 'first' | 'last'): boolean {
  if (list === null) return false;
  const items = [...list.querySelectorAll<HTMLElement>('a.settings-nav-item')];
  if (items.length === 0) return false;
  const at = from === null ? -1 : items.indexOf(from as HTMLElement);
  const next = step === 'first' ? 0 : step === 'last' ? items.length - 1 : at < 0 ? (step === 1 ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, at + step));
  items[next]?.focus();
  return true;
}

/**
 * The list in the Shell's side column (Aufbau A): the back row and the fold above the search. `fold` is the Shell's own
 * « toggle (the one the menu folds with), so the two columns fold with one glyph.
 */
export function SettingsRail({ folded, fold }: { folded: boolean; fold: ReactNode }) {
  return <SettingsList variant="rail" folded={folded} fold={fold} />;
}

/**
 * Fix round: on "Menü und Bereiche" the side column holds the real menu, and this row heads it: "‹ Einstellungen" back
 * to the settings list.
 */
export function SettingsMenuHead() {
  const { t } = useI18n();
  const name = t('settingsHub.backTo', { page: t('settingsHub.title') });
  return (
    <TooltipPortalContext.Provider value={true}>
      <div className="settings-nav-head settings-menu-head">
        <Tooltip content={name} quiet placement="bottom" align="start">
          <Link className="settings-nav-back" to="/settings" aria-label={name}>
            <ChevronRightGlyph size={16} className="settings-nav-back-glyph" />
            <span className="settings-nav-back-name">{t('settingsHub.title')}</span>
          </Link>
        </Tooltip>
      </div>
    </TooltipPortalContext.Provider>
  );
}

/**
 * The settings list. `rail`: in the side column, with the back row, the fold and the title. `page`: on the page itself
 * (the phone's first level, or beside the rows while the side column shows the menu editor), the search and the list.
 */
export function SettingsList({
  variant,
  folded = false,
  fold = null,
  drill = false,
  hideSearch = false,
}: {
  variant: 'rail' | 'page';
  folded?: boolean;
  /** The side column's fold toggle (rail only). */
  fold?: ReactNode;
  /** The phone's first level: a list to drill into, so no entry is lit. */
  drill?: boolean;
  /** The search and the chip stand above the list already (the phone's page head). */
  hideSearch?: boolean;
}) {
  const { t } = useI18n();
  const nav = useSettingsNav();
  const model = useSettingsModel();
  const [searchMode] = usePref<string>('settings.search_mode');
  const narrowList = searchMode !== 'results' && model.filtering;
  const listRef = useRef<HTMLUListElement | null>(null);
  const titleId = useId();
  const backName = t('settingsHub.backTo', { page: nav.from?.label ?? '' });
  // Round 3: while searching no entry is lit, not even by a pointer that merely rests where the narrowed list moved an
  // entry under it. The hover shade returns once the pointer moves over the list; the keyboard's focus always shows.
  const [pointerMoved, setPointerMoved] = useState(false);
  useEffect(() => setPointerMoved(false), [nav.query, nav.changedOnly]);

  const onListKey = (event: KeyboardEvent<HTMLUListElement>) => {
    const keys: Record<string, 1 | -1 | 'first' | 'last'> = { ArrowDown: 1, ArrowUp: -1, Home: 'first', End: 'last' };
    const step = keys[event.key];
    if (step === undefined) return;
    if (moveFocus(listRef.current, document.activeElement, step)) event.preventDefault();
  };

  const clearOnPick = () => {
    nav.setQuery('');
    nav.setChangedOnly(false);
  };

  const query = nav.query.trim();
  const label = (text: string) => (narrowList && query !== '' ? markWords(text, query) : text);
  // The phone's first level lights nothing; beside the rows, the entry the page shows. While searching nothing stays
  // lit: the page shows the hits, not that topic (fix round).
  const shown = drill || model.filtering ? null : model.shown;
  const isCurrent = (e: NavEntry) => shown === e.id;
  const inside = (e: NavEntry) => (e.subs ?? []).some((s) => s.id === shown);

  const item = (e: NavEntry, sub: boolean, open: boolean | null = null) => {
    const n = narrowList ? model.count(e.id) : 0;
    // The phone's first level: every topic row leads on (›); an entry with pages says whether they show (› or ⌄).
    const caret = open !== null ? open : drill && !sub ? false : null;
    const link = (
      <Link
        className={sub ? 'settings-nav-item settings-nav-item--sub' : 'settings-nav-item'}
        to={e.to}
        aria-current={isCurrent(e) ? 'page' : inside(e) ? 'true' : undefined}
        data-entry={e.id}
        onClick={clearOnPick}
        {...(folded ? { 'aria-label': e.label } : {})}
      >
        {!sub && e.icon !== null && <NavIcon name={e.icon} size={16} />}
        {!folded && <span className="settings-nav-name">{label(e.label)}</span>}
        {!folded && n > 0 && (
          <span className="settings-nav-count">
            {n}
            <span className="visually-hidden"> {t('settingsHub.search.results')}</span>
          </span>
        )}
        {/* An entry with pages (Seiten) says whether they show, like the menu's groups. */}
        {!folded && caret !== null && n === 0 && (
          <span className="settings-nav-caret" aria-hidden="true">
            {caret ? <ChevronDownGlyph size={14} /> : <ChevronRightGlyph size={14} />}
          </span>
        )}
      </Link>
    );
    return folded ? (
      <Tooltip content={n > 0 ? `${e.label} · ${n}` : e.label} align="start">
        {link}
      </Tooltip>
    ) : (
      link
    );
  };

  const rows: ReactNode[] = [];
  for (const e of model.entries) {
    const n = model.count(e.id);
    const subsHit = narrowList ? (e.subs ?? []).filter((s) => model.count(s.id) > 0) : [];
    if (narrowList && n === 0 && subsHit.length === 0) continue;
    const subs = folded || e.subs === undefined ? [] : narrowList ? subsHit : isCurrent(e) || inside(e) ? e.subs : [];
    rows.push(
      <li key={e.id}>
        {item(e, false, e.subs === undefined || e.subs.length === 0 ? null : subs.length > 0)}
        {subs.length > 0 && (
          // The pages of an open entry hang on a guide line, as an open group's pages do in the menu.
          <ul className="settings-nav-subs">
            {subs.map((s) => (
              <li key={s.id}>{item(s, true)}</li>
            ))}
          </ul>
        )}
      </li>,
    );
  }
  const backLink = (
    <Tooltip content={backName} quiet placement="bottom" align="start">
      <Link
        className="settings-nav-back settings-nav-back--icon"
        to={nav.from?.path ?? '/overview'}
        aria-label={backName}
        onClick={(event) => {
          event.preventDefault();
          nav.back();
        }}
      >
        <ChevronRightGlyph size={16} className="settings-nav-back-glyph" />
      </Link>
    </Tooltip>
  );

  return (
    <TooltipPortalContext.Provider value={true}>
      <div
        className={['settings-nav', folded ? 'settings-nav--folded' : '', variant === 'page' ? 'settings-nav--page' : ''].filter(Boolean).join(' ')}
        role="navigation"
        aria-labelledby={titleId}
        data-resting={model.filtering && !pointerMoved ? '' : undefined}
        onPointerMove={() => {
          if (!pointerMoved) setPointerMoved(true);
        }}
      >
        {variant === 'rail' && (
        <div className="settings-nav-head">
          {folded ? (
            <>
              {fold}
              {backLink}
            </>
          ) : (
            <>
              <Tooltip content={backName} quiet placement="bottom" align="start">
                <button type="button" className="settings-nav-back" aria-label={backName} onClick={nav.back}>
                  <ChevronRightGlyph size={16} className="settings-nav-back-glyph" />
                  <span className="settings-nav-back-name">{nav.from?.label ?? ''}</span>
                </button>
              </Tooltip>
              <span className="settings-nav-spacer" />
              {fold}
            </>
          )}
        </div>
        )}
        <p className={folded || variant === 'page' ? 'visually-hidden' : 'settings-nav-title'} id={titleId}>
          {t('settingsHub.title')}
        </p>
        {!folded && !hideSearch && (
          <>
            <NavSearch onFirst={() => moveFocus(listRef.current, null, 'first')} />
            <div className="settings-nav-chips">
              <ChangedChip />
            </div>
          </>
        )}
        <ul className="settings-nav-list" ref={listRef} onKeyDown={onListKey}>
          {rows}
        </ul>
        {/* Nothing found says so in the list too, not only on the page (fix round). */}
        {!folded && narrowList && rows.length === 0 && <p className="settings-nav-none">{t('settingsHub.search.nothing')}</p>}
      </div>
    </TooltipPortalContext.Provider>
  );
}

/** The settings search: `/` hint while empty, the clear cross while not; Escape clears, ArrowDown enters the list. */
export function NavSearch({ onFirst }: { onFirst?: () => void }) {
  const { t } = useI18n();
  const nav = useSettingsNav();
  return (
    <div className="settings-nav-search" role="search">
      <span className="settings-search-glyph" aria-hidden="true">
        <SearchGlyph size={16} />
      </span>
      <input
        type="search"
        className="field settings-search-field"
        aria-label={t('settingsHub.search.label')}
        placeholder={t('settingsHub.search.placeholder')}
        aria-keyshortcuts="/"
        value={nav.query}
        onChange={(e) => nav.setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && nav.query !== '') {
            e.preventDefault();
            nav.setQuery('');
          }
          if (e.key === 'ArrowDown' && onFirst !== undefined) {
            e.preventDefault();
            onFirst();
          }
          if (e.key === 'Enter') {
            const first = document.querySelector<HTMLElement>(CONTROL.split(', ').map((c) => `.settings-main ${c}`).join(', '));
            if (first !== null) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
      />
      {/* One clear cross, inside the field (the browser's own is hidden): the field keeps its width. */}
      <span className="settings-nav-trail">
        {nav.query === '' ? (
          <kbd className="settings-nav-kbd" aria-hidden="true">
            /
          </kbd>
        ) : (
          <IconButton icon="close" small name={t('settingsHub.search.clear')} context="" className="settings-nav-clear" onClick={() => nav.setQuery('')} />
        )}
      </span>
    </div>
  );
}

/** "Geändert": only the rows that differ from their default, alone or with a query. */
export function ChangedChip() {
  const { t } = useI18n();
  const nav = useSettingsNav();
  return (
    <Tooltip content={t('settingsHub.changedOnly')} placement="bottom" align="start">
      <button type="button" className="settings-chip" aria-pressed={nav.changedOnly} onClick={() => nav.setChangedOnly(!nav.changedOnly)}>
        <span className="settings-chip-dot" aria-hidden="true" />
        {t('settingsHub.changed')}
      </button>
    </Tooltip>
  );
}
