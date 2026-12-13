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
import { usePref, usePrefsStore } from '../lib/prefs';
import { IconButton } from './IconButton';
import { Segmented } from './Segmented';
import { VOCABULARY } from './icons';
import { prefDef } from '../../../src/core/customization/prefDefs/index.js';
import './OverflowMenu.css';
import './PageViewMenu.css';

type Localised = { en: string; 'de-CH': string };
const ResetGlyph = VOCABULARY.reset.glyph;
const SettingsGlyph = VOCABULARY.settings.glyph;

function ViewChoice({ prefKey, locale }: { prefKey: string; locale: string }) {
  const [value, setValue] = usePref<string>(prefKey);
  const labelId = useId();
  const def = prefDef(prefKey);
  if (def === undefined || def.schema.type !== 'enum') return null;
  const words = (text: Localised) => (locale === 'en' ? text.en : text['de-CH']);
  const labels = def.valueLabels ?? {};
  return (
    <div className="page-view__choice" data-pref={prefKey}>
      <span className="page-view__label" id={labelId}>
        {words(def.label)}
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
}: {
  keys: readonly string[];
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
  /** Right-aligned, never wider than the room left of the gear's right edge (Pendenzen side-by-side round 1, item 2). */
  fit?: boolean;
  /** An older class prefix the trigger also carries (`<hook>__trigger`), so the page's tests and flows still find it. */
  hook?: string;
}) {
  const { t, locale } = useI18n();
  const store = usePrefsStore();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const trigger = () => wrapRef.current?.querySelector<HTMLButtonElement>('button') ?? null;
  const panelRef = useRef<HTMLDivElement | null>(null);
  useKeepInView(panelRef, open && place !== null, wrapRef);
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
      close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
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
      return undefined;
    }
    const at = () => {
      const rect = trigger()?.getBoundingClientRect();
      if (rect === undefined) return;
      if (align === 'left') {
        setPlace({ position: 'fixed', top: rect.bottom + 4, left: Math.max(8, rect.left), right: 'auto' });
        return;
      }
      const right = Math.max(8, window.innerWidth - rect.right);
      setPlace(
        fit
          ? { position: 'fixed', top: rect.bottom + 4, right, left: 'auto', maxWidth: Math.max(200, window.innerWidth - right - 8) }
          : { position: 'fixed', top: rect.bottom + 4, right, left: 'auto' },
      );
    };
    at();
    window.addEventListener('resize', at);
    return () => window.removeEventListener('resize', at);
  }, [open, align, fit]);

  // The first control takes the focus: the head's switch when there is one, else the first choice's chosen segment.
  const hasHead = head !== undefined && head !== null;
  useEffect(() => {
    if (!open || place === null) return;
    const first = hasHead ? '[role="switch"], [role="radio"][tabindex="0"]' : '[role="radio"][tabindex="0"]';
    panelRef.current?.querySelector<HTMLElement>(first)?.focus();
  }, [open, place, hasHead]);

  const resetAll = () => {
    if (store === null) return;
    for (const key of resetAlso) void store.reset(key);
    for (const key of keys) void store.reset(key);
  };

  const panelClass = [
    'overflow-menu-list overflow-menu-list--portal page-view__panel',
    layout === 'above' ? 'page-view__panel--above' : '',
    layout === 'above' && fill ? 'page-view__panel--fill' : '',
  ]
    .filter((c) => c !== '')
    .join(' ');

  return (
    <span className="page-view" ref={wrapRef}>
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
            {head}
            {keys.map((k) => (
              <ViewChoice key={k} prefKey={k} locale={locale} />
            ))}
            {lead}
            <div className="page-view__foot">
              {extra?.(() => close(false))}
              {reset && (
                <button type="button" className="btn btn--ghost btn--sm" onClick={resetAll}>
                  {glyphs.reset === true && <ResetGlyph size={16} />}
                  {words?.reset ?? t('pageView.reset')}
                </button>
              )}
              {allHref !== undefined && (
                <Link className="btn btn--ghost btn--sm page-view__all" to={allHref} onClick={() => close(false)}>
                  {glyphs.all === true && <SettingsGlyph size={16} />}
                  {words?.all ?? t('pageView.all')}
                </Link>
              )}
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}
