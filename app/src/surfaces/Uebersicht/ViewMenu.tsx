/**
 * D219 (owner, 22.11.2026): "Ansicht anpassen", the gear on the Übersicht header. One click opens a menu BELOW the gear.
 * It leads with the switch "Nach Fragen ordnen" (the owner: settings are made right on the page, not found on the
 * settings screen): on, the page reorders at once into Zu tun, Geld and Geschäft (`overview.layout = sections`); off,
 * back to the arrangement the person had before (the grid by default). Under it one segmented control per view choice
 * of the page, "Zurück auf Standard" and the way to every setting (Meine Einstellungen, where the same keys are
 * findable by their own words, D212). A choice applies at once: it is the person's own look, never a booking.
 *
 * The same pattern as the Pendenzen gear of the UI pilot (`claude/ui-pilot-line`, `Attention/ViewMenu.tsx`); once
 * both are on develop they can share one component.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { usePrefsStore, usePref } from '../../lib/prefs';
import { IconButton } from '../../components/IconButton';
import { Segmented } from '../../components/Segmented';
import { prefDef } from '../../../../src/core/customization/prefDefs/index.js';
import '../../components/OverflowMenu.css';
import './ViewMenu.css';

/**
 * The view choices under the switch, in the mockup's order. Everything else stays on the settings screen. D261: how
 * the Vorschläge show leads them ("Zahnrad, ganz oben" in the 03.12.2026 mockup).
 */
export const VIEW_PREF_KEYS = [
  'overview.suggestions_layout',
  'overview.item_height',
  'overview.tile_date',
  'overview.figure_trend',
  'overview.suggestion_rows',
  'overview.open_in_card',
  // D261: the opened bank line's layout, the same switch as on Pendenzen and Bank.
  'lines.open_layout',
  'overview.bank_tile',
  'overview.card_tools',
] as const;

/** The value of `overview.layout` the switch turns on. */
export const BY_QUESTION = 'sections';

type Localised = { en: string; 'de-CH': string };

function ViewChoice({ prefKey, locale }: { prefKey: (typeof VIEW_PREF_KEYS)[number]; locale: string }) {
  const [value, setValue] = usePref<string>(prefKey);
  const labelId = useId();
  const def = prefDef(prefKey);
  if (def === undefined || def.schema.type !== 'enum') return null;
  const words = (text: Localised) => (locale === 'en' ? text.en : text['de-CH']);
  const labels = def.valueLabels ?? {};
  return (
    <div className="ueb-view__choice" data-pref={prefKey}>
      <span className="ueb-view__label" id={labelId}>
        {words(def.label)}
      </span>
      <Segmented
        labelledBy={labelId}
        value={value}
        options={def.schema.values.map((v) => ({ value: v, label: labels[v] !== undefined ? words(labels[v] as Localised) : v }))}
        onChange={(v) => void setValue(v)}
      />
    </div>
  );
}

/** The switch "Nach Fragen ordnen": `sections` on, the arrangement before it (or the grid) off. */
function ByQuestionSwitch() {
  const { t } = useI18n();
  const [layout, setLayout] = usePref<string>('overview.layout');
  // The arrangement to return to: the one the person had when the switch went on (zones or the strip stay theirs).
  const before = useRef<string>(layout !== BY_QUESTION && typeof layout === 'string' ? layout : 'grid');
  if (layout !== BY_QUESTION && typeof layout === 'string') before.current = layout;
  const on = layout === BY_QUESTION;
  const labelId = useId();
  return (
    <div className="ueb-view__switch-row">
      <span className="ueb-view__switch-label" id={labelId}>
        {t('dashboard.gear.byQuestion')}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={labelId}
        className="ueb-view__switch"
        data-by-question=""
        onClick={() => void setLayout(on ? before.current : BY_QUESTION)}
      >
        <span aria-hidden="true" />
      </button>
    </div>
  );
}

export function ViewMenu() {
  const { t, locale } = useI18n();
  const store = usePrefsStore();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const trigger = () => wrapRef.current?.querySelector<HTMLButtonElement>('button') ?? null;
  const panelRef = useRef<HTMLDivElement | null>(null);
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
    const place = () => {
      const rect = trigger()?.getBoundingClientRect();
      if (rect === undefined) return;
      setPlace({ position: 'fixed', top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right), left: 'auto' });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (open && place !== null) panelRef.current?.querySelector<HTMLElement>('[role="switch"]')?.focus();
  }, [open, place]);

  const resetAll = () => {
    if (store === null) return;
    void store.reset('overview.layout');
    for (const key of VIEW_PREF_KEYS) void store.reset(key);
  };

  return (
    <span className="ueb-view" ref={wrapRef}>
      <IconButton
        icon="settings"
        name={t('dashboard.gear.open')}
        context=""
        className="ueb-view__trigger"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="true"
        data-view-gear=""
        onClick={() => (open ? close(false) : setOpen(true))}
      />
      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={panelId}
            className="overflow-menu-list overflow-menu-list--portal ueb-view__panel"
            role="group"
            aria-labelledby={titleId}
            style={place ?? { position: 'fixed', visibility: 'hidden' }}
          >
            <span id={titleId} className="visually-hidden">
              {t('dashboard.gear.label')}
            </span>
            <ByQuestionSwitch />
            {VIEW_PREF_KEYS.map((k) => (
              <ViewChoice key={k} prefKey={k} locale={locale} />
            ))}
            <div className="ueb-view__foot">
              <button type="button" className="btn btn--ghost btn--sm" onClick={resetAll}>
                {t('dashboard.gear.reset')}
              </button>
              <Link className="btn btn--ghost btn--sm ueb-view__all" to="/my-settings" onClick={() => close(false)}>
                {t('dashboard.gear.all')}
              </Link>
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}
