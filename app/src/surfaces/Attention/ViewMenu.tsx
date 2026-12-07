/**
 * UI pilot (owner, 21.11.2026, round 3): "Ansicht anpassen", the gear on the Pendenzen header. One click opens a menu
 * BELOW the gear with one segmented control per view choice of the bank lines (each a person setting, the owner's pick
 * its default), "Zurück auf Standard" and the way to every setting (Meine Einstellungen, where the same keys are
 * findable by their own words). A choice applies at once: it is the person's own look, never a booking.
 *
 * The menu is a non-modal disclosure in the overlay layer (the overflow menu's classes, a portal fixed under the
 * trigger, right-aligned): Escape closes it and returns focus to the gear, a press outside closes it.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { usePrefsStore, usePref } from '../../lib/prefs';
import { IconButton } from '../../components/IconButton';
import { Segmented } from '../../components/Segmented';
import { VOCABULARY } from '../../components/icons';
import { prefDef } from '../../../../src/core/customization/prefDefs/index.js';
import '../../components/OverflowMenu.css';
import './ViewMenu.css';

/**
 * The view choices the gear holds, in the mockup's order. `lines.bank_text` lives on the settings screen only. D261: the
 * opened line's layout first (the owner: a layout he keeps is one switch at the top of the page's own gear).
 */
export const VIEW_PREF_KEYS = ['lines.open_layout', 'lines.multi_view','lines.multi_start', 'lines.part_fields', 'lines.vat_mark', 'lines.account_names', 'lines.details_place'] as const;

type Localised = { en: string; 'de-CH': string };

const SettingsGlyph = VOCABULARY.settings.glyph;

function ViewChoice({ prefKey, locale }: { prefKey: string; locale: string }) {
  const [value, setValue] = usePref<string>(prefKey);
  const labelId = useId();
  const def = prefDef(prefKey);
  if (def === undefined || def.schema.type !== 'enum') return null;
  const words = (text: Localised) => (locale === 'en' ? text.en : text['de-CH']);
  const labels = def.valueLabels ?? {};
  return (
    <div className="att-view__choice" data-pref={prefKey}>
      <span className="att-view__label" id={labelId}>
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

/**
 * D224: the page's view keys. Pendenzen holds the D218 keys (the default); Bank adds its own (`bank.line_view`,
 * `bank.receipt_filter`, `bank.status_chip`) around the same line keys, so both pages share one gear.
 */
export function ViewMenu({ keys = VIEW_PREF_KEYS }: { keys?: readonly string[] } = {}) {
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
      // Side-by-side round 1, item 2: never wider than the room left of the gear's right edge (a phone cut it at the left).
      const right = Math.max(8, window.innerWidth - rect.right);
      setPlace({ position: 'fixed', top: rect.bottom + 4, right, left: 'auto', maxWidth: Math.max(200, window.innerWidth - right - 8) });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (open && place !== null) panelRef.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]')?.focus();
  }, [open, place]);

  const resetAll = () => {
    if (store === null) return;
    for (const key of keys) void store.reset(key);
  };

  return (
    <span className="att-view" ref={wrapRef}>
      <IconButton
        icon="settings"
        small
        name={t('lines.view.open')}
        context=""
        className="att-view__trigger"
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
            className="overflow-menu-list overflow-menu-list--portal att-view__panel"
            role="group"
            aria-labelledby={titleId}
            style={place ?? { position: 'fixed', visibility: 'hidden' }}
          >
            <span id={titleId} className="visually-hidden">
              {t('lines.view.label')}
            </span>
            {keys.map((k) => (
              <ViewChoice key={k} prefKey={k} locale={locale} />
            ))}
            <div className="att-view__foot">
              <button type="button" className="btn btn--ghost btn--sm" onClick={resetAll}>
                {t('lines.view.reset')}
              </button>
              <Link className="btn btn--ghost btn--sm att-view__all" to="/my-settings" onClick={() => close(false)}>
                {/* Side-by-side round 1 (item 10): the gear before the words, as the pick draws it. */}
                <SettingsGlyph size={16} aria-hidden="true" />
                {t('lines.view.all')}
              </Link>
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}
