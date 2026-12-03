/**
 * «Ansicht anpassen» of the Artikel list (D228 point 8): the shared page gear (`PageViewMenu`) with one segmented
 * control per view choice (how an item opens, the sort, the variants, the margin, the period of the figures), the
 * column chips (`items.list_columns`), «Formular anpassen» (the workspace's item form) and the shared foot:
 * «Zurück auf Standard» and the way to every setting in Meine Einstellungen, where each is found by its own label.
 */
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { ITEM_LIST_COLUMNS, ITEM_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/items.js';

export { ITEM_LIST_COLUMNS };

/** The gear's keys: the enum ones draw a control, the list ones are reset with them. */
export const ITEMS_VIEW_KEYS = [
  'items.record_open',
  'items.list_sort',
  'items.variants_view',
  'items.margin_view',
  'items.stats_period',
  'items.list_columns',
  'items.list_view',
] as const;

/** The columns a stored list names, known ones only, in the fixed order (an unknown member is ignored). */
export function visibleColumns(stored: unknown): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [...ITEM_LIST_COLUMNS_DEFAULT];
  return ITEM_LIST_COLUMNS.filter((c) => list.includes(c));
}

const COLUMN_WORDS: Record<string, { en: string; 'de-CH': string }> = {
  sku: { en: 'Item number', 'de-CH': 'Artikelnummer' },
  category: { en: 'Category', 'de-CH': 'Kategorie' },
  unit: { en: 'Unit', 'de-CH': 'Einheit' },
  stock: { en: 'Stock', 'de-CH': 'Bestand' },
  margin: { en: 'Margin', 'de-CH': 'Marge' },
  quantity: { en: 'Quantity', 'de-CH': 'Menge' },
  turnover: { en: 'Turnover', 'de-CH': 'Umsatz' },
  price: { en: 'Price', 'de-CH': 'Preis' },
  tax_code: { en: 'VAT', 'de-CH': 'MWST' },
};

function ColumnChips() {
  const { t, locale } = useI18n();
  const [stored, setStored] = usePref<string[]>('items.list_columns');
  const on = visibleColumns(stored);
  return (
    <div className="page-view__choice" data-pref="items.list_columns">
      <span className="page-view__label" id="items-cols-label">
        {t('item.gear.columns')}
      </span>
      <div className="item-colchips" role="group" aria-labelledby="items-cols-label">
        {ITEM_LIST_COLUMNS.map((c) => {
          const pressed = on.includes(c);
          const words = COLUMN_WORDS[c] as { en: string; 'de-CH': string };
          return (
            <button
              key={c}
              type="button"
              className="btn btn--ghost btn--sm item-colchip"
              aria-pressed={pressed}
              onClick={() => void setStored(pressed ? on.filter((x) => x !== c) : ITEM_LIST_COLUMNS.filter((x) => x === c || on.includes(x)))}
            >
              {locale === 'en' ? words.en : words['de-CH']}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ItemsGear() {
  const { t } = useI18n();
  return (
    <PageViewMenu
      keys={ITEMS_VIEW_KEYS}
      allHref="/my-settings?area=items"
      lead={<ColumnChips />}
      extra={(close) => (
        <>
          <Link className="btn btn--ghost btn--sm" to="/forms" onClick={close}>
            {t('item.gear.form')}
          </Link>
        </>
      )}
    />
  );
}
