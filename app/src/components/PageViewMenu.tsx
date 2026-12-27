/**
 * D220 point 3 (and the pilot's gear, owner 21.11.2026): «Ansicht anpassen», the gear in a page header. One click
 * opens a menu BELOW the gear with one segmented control per view choice of that page (each a person setting, the
 * owner's pick its default), «Zurück auf Standard» and the way to all of them in Meine Einstellungen, where the same
 * keys are findable by their own words (D212). A choice applies at once: it is the person's own look, never a booking.
 *
 * Generic over the keys: a page passes its enum preference keys and the Meine Einstellungen link. The menu is a
 * non-modal disclosure in the overlay layer (the overflow menu's classes, a portal fixed under the trigger,
 * right-aligned): Escape closes it and returns focus to the gear, a press outside closes it.
 *
 * The one gear of every page: Pendenzen (D218), Bank (D224) and the Übersicht (D219) moved onto it from their own
 * copies (08.12.2026, a refactor with no visible change). Their looks stay theirs through `layout`, `fill`, `words`,
 * `glyphs`, `small` and `fit`; the Übersicht's switch «Nach Fragen ordnen» comes in through `head`.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import { useI18n } from '../i18n';
import { useKeepInView } from '../lib/useKeepInView';
import { useMountedLists } from '../lib/columnLayout';
import { usePref, usePrefsStore } from '../lib/prefs';
import { ColumnWidthsReset } from './ColumnWidthsReset';
import { IconButton } from './IconButton';
import { Segmented } from './Segmented';
import { TableColumnsMenu } from './TableList/TableColumnsMenu';
import { TableViewName, TableViewsMenu } from './TableList/TableViewsMenu';
import { VOCABULARY } from './icons';
import { prefDef } from '../../../src/core/customization/prefDefs/index.js';
import './OverflowMenu.css';
import './PageViewMenu.css';

type Localised = { en: string; 'de-CH': string };
const ResetGlyph = VOCABULARY.reset.glyph;
const SettingsGlyph = VOCABULARY.settings.glyph;

function ViewChoice({ prefKey, locale, label }: { prefKey: string; locale: string; label?: string | undefined }) {
  const [value, setValue] = usePref<string>(prefKey);
  const labelId = useId();
  const def = prefDef(prefKey);
  if (def === undefined || def.schema.type !== 'enum') return null;
  const words = (text: Localised) => (locale === 'en' ? text.en : text['de-CH']);
  const labels = def.valueLabels ?? {};
  return (
    <div className="page-view__choice" data-pref={prefKey}>
      <span className="page-view__label" id={labelId}>
        {label ?? words(def.label)}
      </span>
      <Segmented
        labelledBy={labelId}
        value={value ?? def.default}
        options={def.schema.values.map((v) => ({ value: v, label: labels[v] !== undefined ? words(labels[v] as Localised) : v }))}
        onChange={(v) => void setValue(v)}
      />
    </div>
  );
}

/**
 * D222: the menu's own view settings use the same menu from the rail head. `align` keeps the panel's left edge on
 * the trigger's (the rail sits at the screen's left edge), `icon` and `name` say it adjusts the menu, and `extra`
 * adds one more action to the foot ("Reihenfolge ändern", the menu editor).
 */
export function PageViewMenu({
  keys,
  allHref,
  align = 'right',
  icon = 'settings',
  name,
  extra,
  lead,
  reset = true,
  head,
  resetAlso = [],
  layout = 'beside',
  fill = false,
  words,
  glyphs = { reset: true, all: true },
  small = true,
  fit = false,
  hook,
  tables = true,
  labels = {},
  roomy = false,
}: {
  keys: readonly string[];
  /** A shorter name for a choice where the page around it says the rest («Ansicht»), by its key. */
  labels?: Readonly<Record<string, string>>;
  /** Controls as high as a field (36px) and quiet names, as the owner picked them for «Wiederholungen» and «Gebinde» (26.12.2026). */
  roomy?: boolean;
  /** Where «Alle Einstellungen» leads; omitted (on the settings page itself), the foot has no such link. */
  allHref?: string;
  /** «Zurück auf Standard» for these choices; off where `extra` already resets more (the settings page's one reset). */
  reset?: boolean;
  align?: 'right' | 'left';
  icon?: 'settings' | 'customize';
  name?: string;
  extra?: (close: () => void) => ReactNode;
  /** A page's own view control that is not one enum (the Artikel column chips), drawn after the choices. */
  lead?: ReactNode;
  /** One control drawn BEFORE the choices (the Übersicht's switch «Nach Fragen ordnen»); it takes the first focus. */
  head?: ReactNode;
  /** Keys «Zurück auf Standard» resets besides `keys`, first (the Übersicht's `overview.layout`, the switch's key). */
  resetAlso?: readonly string[];
  /** Each choice's words beside its control (D220, the default) or above it in the dim ink (the D218 and D219 gears). */
  layout?: 'beside' | 'above';
  /** With `above`: each control as wide as the menu (the Übersicht) rather than as wide as its choices, wrapping. */
  fill?: boolean;
  /** A page's own words for the hidden title, the reset and the link (the trigger's is `name`). */
  words?: { title?: string; reset?: string; all?: string };
  /** The glyphs before the foot's words. */
  glyphs?: { reset?: boolean; all?: boolean };
  /** The small icon button (every gear but the Übersicht's). */
  small?: boolean;
  /** The room is the window's, not the page's: a gear that stands outside of `main`, or a page without the main menu beside it. */
  fit?: boolean;
  /** An older class prefix the trigger also carries (`<hook>__trigger`), so the page's tests and flows still find it. */
  hook?: string;
  /**
   * «Spalten» for every list on the page (D311), and «Spaltenbreiten zurücksetzen» while one of its tables holds a width
   * the person set (on by default; off where the gear is not a page's, the menu's own in the rail).
   */
  tables?: boolean;
}) {
  const { t, locale } = useI18n();
  const store = usePrefsStore();
  const lists = useMountedLists();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const trigger = () => wrapRef.current?.querySelector<HTMLButtonElement>('.page-view__trigger') ?? null;
  const panelRef = useRef<HTMLDivElement | null>(null);
  useKeepInView(panelRef, open && place !== null, wrapRef);
  /** The panel's own width, before the page's room holds it. */
  const wanted = useRef(0);
  const panelId = useId();
  const titleId = useId();

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger()?.focus();
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) === true || wrapRef.current?.contains(target) === true) return;
      // A column's own menu opens in the overlay layer, over this one: a press on it is not outside.
      if (target instanceof Element && target.closest('.overflow-menu-list--portal') !== null) return;
      close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        close(true);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

  // Below the gear, its right edge on the gear's (the menu never covers the gear it came from).
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      wanted.current = 0;
      return undefined;
    }
    const at = () => {
      const rect = trigger()?.getBoundingClientRect();
      if (rect === undefined) return;
      if (align === 'left') {
        setPlace({ position: 'fixed', top: rect.bottom + 4, left: Math.max(8, rect.left), right: 'auto' });
        return;
      }
      // Whole at every width: its right edge on the gear's, moved right where the page has too little room on the left. It
      // never lies over the main menu, and its choices wrap in what the page has.
      const main = wrapRef.current?.closest('main')?.getBoundingClientRect();
      const start = (fit || main === undefined || main.width === 0 ? 0 : main.left) + 8;
      // Rounded up: a part of a pixel less, and the widest choice breaks onto a second line.
      wanted.current = Math.max(wanted.current, Math.ceil(panelRef.current?.getBoundingClientRect().width ?? 0));
      const beside = Math.max(8, window.innerWidth - rect.right);
      const right = Math.max(8, Math.min(beside, window.innerWidth - start - wanted.current));
      setPlace({ position: 'fixed', top: rect.bottom + 4, right, left: 'auto', maxWidth: Math.max(200, window.innerWidth - right - start) });
    };
    at();
    window.addEventListener('resize', at);
    // The head grows a line when its count or the open view's name arrives: the menu goes with the gear, never over it.
    const headOf = wrapRef.current?.closest('.surface-header') ?? null;
    const observer = headOf === null || typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(at);
    if (headOf !== null) observer?.observe(headOf);
    return () => {
      window.removeEventListener('resize', at);
      observer?.disconnect();
    };
  }, [open, align, fit]);

  // The first control takes the focus: the head's switch when there is one, else the first choice's chosen segment.
  const hasHead = head !== undefined && head !== null;
  useEffect(() => {
    if (!open || place === null) return;
    const first = hasHead ? '[role="switch"], [role="radio"][tabindex="0"]' : '[role="radio"][tabindex="0"]';
    panelRef.current?.querySelector<HTMLElement>(first)?.focus();
  }, [open, place, hasHead]);

  // A list with views goes back in the views' own part («Änderung zurücknehmen»), and there «Standard» is the name of a view.
  const loose = lists.filter((list) => list.api.changed && (list.views ?? null) === null);
  const hasViews = tables && lists.some((list) => (list.views ?? null) !== null);
  // While a change waits over a shared view, «Änderung zurücknehmen» puts its widths back too: one way, not two.
  const waits = lists.some((list) => list.views?.waits === true);
  const resetAll = () => {
    if (store === null) return;
    for (const key of resetAlso) void store.reset(key);
    for (const key of keys) void store.reset(key);
    if (tables) for (const list of loose) list.api.reset();
  };
  // A gear that only carries the lists of its page has nothing to put back until a column was changed.
  const canReset = keys.length > 0 || resetAlso.length > 0 || loose.length > 0;

  const panelClass = [
    'overflow-menu-list overflow-menu-list--portal page-view__panel',
    roomy ? 'page-view__panel--roomy' : '',
    layout === 'above' ? 'page-view__panel--above' : '',
    layout === 'above' && fill ? 'page-view__panel--fill' : '',
  ]
    .filter((c) => c !== '')
    .join(' ');

  return (
    <span className="page-view" ref={wrapRef}>
      {tables && <TableViewName onOpen={() => (open ? close(false) : setOpen(true))} controls={{ 'aria-expanded': open, ...(open ? { 'aria-controls': panelId } : {}) }} />}
      <IconButton
        icon={icon}
        small={small}
        name={name ?? t('pageView.open')}
        context=""
        className={hook === undefined ? 'page-view__trigger' : `page-view__trigger ${hook}__trigger`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="true"
        onClick={() => (open ? close(false) : setOpen(true))}
      />
      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={panelId}
            className={panelClass}
            role="group"
            aria-labelledby={titleId}
            style={place ?? { position: 'fixed', visibility: 'hidden' }}
          >
            <span id={titleId} className="visually-hidden">
              {words?.title ?? t('pageView.open')}
            </span>
            {/* What the table shows comes first: that is what the gear beside a list is opened for. */}
            {tables && <TableViewsMenu />}
            {tables && <TableColumnsMenu />}
            {tables && lists.length > 0 && (keys.length > 0 || lead !== undefined) && <hr className="page-view__rule" />}
            {head}
            {keys.map((k) => (
              <ViewChoice key={k} prefKey={k} locale={locale} label={labels[k]} />
            ))}
            {lead}
            {(extra !== undefined || tables || (reset && canReset) || allHref !== undefined) && (
              <div className="page-view__foot">
                {extra?.(() => close(false))}
                {tables && !waits && <ColumnWidthsReset glyph={glyphs.reset === true} />}
                {/* A gear that puts nothing back itself still gives its lists their own columns back. */}
                {tables && !reset && loose.length > 0 && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => loose.forEach((list) => list.api.reset())}>
                    {glyphs.reset === true && <ResetGlyph size={16} />}
                    {t('dataTable.resetColumns')}
                  </button>
                )}
                {reset && canReset && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={resetAll}>
                    {glyphs.reset === true && <ResetGlyph size={16} />}
                    {words?.reset ?? t(hasViews ? 'pageView.resetSettings' : 'pageView.reset')}
                  </button>
                )}
                {allHref !== undefined && (
                  <Link className="btn btn--ghost btn--sm page-view__all" to={allHref} onClick={() => close(false)}>
                    {glyphs.all === true && <SettingsGlyph size={16} />}
                    {words?.all ?? t('pageView.all')}
                  </Link>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
