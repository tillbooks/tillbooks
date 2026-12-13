/**
 * UI pilot (owner, 21.11.2026, round 3): "Ansicht anpassen", the gear on the Pendenzen header, and since D224 on the
 * Bank header with Bank's own keys around the same line keys. One click opens a menu BELOW the gear with one segmented
 * control per view choice of the bank lines, each choice's words above it, "Zurück auf Standard" and the way to every
 * setting (Meine Einstellungen, where the same keys are findable by their own words). A choice applies at once: it is
 * the person's own look, never a booking.
 *
 * The shared page gear (`PageViewMenu`) in the lines' look: words above the control, no glyph on the reset, the gear
 * glyph before "Alle Einstellungen", never wider than the room left of the gear. The trigger keeps `att-view__trigger`
 * for the D224 test and the side-by-side flow.
 */
import { useI18n } from '../../i18n';
import { PageViewMenu } from '../../components/PageViewMenu';
import { VIEW_PREF_KEYS } from './viewKeys';

export function LinesGear({ keys = VIEW_PREF_KEYS }: { keys?: readonly string[] } = {}) {
  const { t } = useI18n();
  return (
    <PageViewMenu
      keys={keys}
      allHref="/my-settings"
      layout="above"
      fit
      name={t('lines.view.open')}
      words={{ title: t('lines.view.label'), reset: t('lines.view.reset'), all: t('lines.view.all') }}
      glyphs={{ all: true }}
      hook="att-view"
    />
  );
}
