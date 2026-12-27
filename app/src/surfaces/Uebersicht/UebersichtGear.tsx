/**
 * D219 (owner, 22.11.2026): "Ansicht anpassen", the gear on the Übersicht header. One click opens a menu BELOW the gear.
 * It leads with the switch "Nach Fragen ordnen" (the owner: settings are made right on the page, not found on the
 * settings screen): on, the page reorders at once into Zu tun, Geld and Geschäft (`overview.layout = sections`); off,
 * back to the arrangement the person had before (the grid by default). Under it one segmented control per view choice
 * of the page, "Zurück auf Standard" and the way to every setting (Meine Einstellungen, where the same keys are
 * findable by their own words, D212). A choice applies at once: it is the person's own look, never a booking.
 *
 * The shared page gear (`PageViewMenu`) in the Übersicht's look: the full-size trigger, the switch as its `head`, each
 * choice's words above a control as wide as the menu, no glyphs at the foot.
 */
import { useId, useRef } from 'react';

import { useI18n } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import './UebersichtGear.css';

/**
 * The view choices under the switch, in the mockup's order. Everything else stays on the settings screen. D261: how
 * the Vorschläge show leads them ("Zahnrad, ganz oben" in the 03.12.2026 mockup).
 */
export const VIEW_PREF_KEYS = [
  'overview.suggestions_layout',
  'overview.item_height',
  'overview.tile_date',
  'overview.figure_trend',
  'overview.figure_motion',
  'overview.agent_booked_row',
  'overview.agent_booked_since',
  'overview.agent_booked_undo',
  'overview.suggestion_rows',
  'overview.open_in_card',
  'overview.figure_open',
  // D261: the opened bank line's layout, the same switch as on Pendenzen and Bank.
  'lines.open_layout',
  'overview.bank_tile',
  'overview.card_tools',
] as const;

/** The key the switch sets, reset with the view choices by "Zurück auf Standard". */
export const LAYOUT_KEY = 'overview.layout';

/** The value of `overview.layout` the switch turns on. */
export const BY_QUESTION = 'sections';

/** The switch "Nach Fragen ordnen": `sections` on, the arrangement before it (or the grid) off. */
function ByQuestionSwitch() {
  const { t } = useI18n();
  const [layout, setLayout] = usePref<string>(LAYOUT_KEY);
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

/** `mandates`: the page shows the companies, so how it shows them is a choice of this page. */
const WITH_MANDATES = [...VIEW_PREF_KEYS, 'overview.mandates'] as const;

export function UebersichtGear({ mandates = false }: { mandates?: boolean }) {
  const { t } = useI18n();
  return (
    <PageViewMenu
      keys={mandates ? WITH_MANDATES : VIEW_PREF_KEYS}
      allHref="/my-settings"
      head={<ByQuestionSwitch />}
      resetAlso={[LAYOUT_KEY]}
      layout="above"
      fill
      small={false}
      name={t('dashboard.gear.open')}
      words={{ title: t('dashboard.gear.label'), reset: t('dashboard.gear.reset'), all: t('dashboard.gear.all') }}
      glyphs={{}}
    />
  );
}
