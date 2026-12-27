/**
 * «Spaltenbreiten zurücksetzen» in a page gear (the owner's ask of 21.12.2026): forgets the column widths the person
 * set on the tables of this page, so each takes its own widths again. Shown only while the switch is on and one of the
 * tables on screen holds a stored width; a page with nothing to reset shows nothing. The gear's other reset («Zurück
 * auf Standard») leaves the widths alone, and Meine Einstellungen › Tabellen resets every table at once.
 */
import { useT } from '../i18n';
import { usePref, type PrefValue } from '../lib/prefs';
import { COLUMN_RESIZE_PREF, COLUMN_WIDTHS_PREF, hasStoredWidths, useMountedStores, useMountedTables, withoutTables } from '../lib/columnWidths';
import { VOCABULARY } from './icons';

const ResetGlyph = VOCABULARY.reset.glyph;

export function ColumnWidthsReset({ glyph = true, onDone }: { glyph?: boolean; onDone?: () => void }) {
  const t = useT();
  const tables = useMountedTables();
  const views = useMountedStores().filter((of) => Object.keys(of.widths).length > 0);
  const [on] = usePref<boolean>(COLUMN_RESIZE_PREF);
  const [all, save] = usePref<PrefValue>(COLUMN_WIDTHS_PREF);
  const stored = hasStoredWidths(all, tables);
  if (on === false || (!stored && views.length === 0)) return null;
  return (
    <button
      type="button"
      className="btn btn--ghost btn--sm"
      onClick={() => {
        if (stored) void save((now) => withoutTables(now, tables) as PrefValue);
        for (const of of views) of.set({});
        onDone?.();
      }}
    >
      {glyph && <ResetGlyph size={16} />}
      {t('dataTable.resetWidths')}
    </button>
  );
}
