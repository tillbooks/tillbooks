/**
 * «Ansicht anpassen» of the Artikel list (D228 point 8): the shared page gear (`PageViewMenu`) with one segmented
 * control per view choice (how an item opens, the variants, the margin, the period of the figures), the
 * list's named views and columns (the shared table's own, `items.list_columns`), «Formular anpassen» (the workspace's item form) and the shared foot:
 * the sort is the heads'; while they are switched off (`tables.header_filter`) the gear carries it (`items.list_sort`),
 * what the menu, the columns and the rows do where the list has little room (`nav.narrow_page`, `tables.column_room`, `tables.narrow_rows`),
 * where the names of the views and the categories stand (`tables.view_names`, `items.categories_place`), on a phone how
 * a row is drawn (`tables.phone_rows`), «Zurück auf Standard» and the way to every setting in Meine Einstellungen, where each is found by its own label.
 */
import { Link } from 'react-router-dom';

import { useT } from '../../i18n';
import { PageViewMenu } from '../../components/PageViewMenu';
import { usePref } from '../../lib/prefs';
import { PHONE, useMedia } from '../../lib/useMedia';
import { ITEM_LIST_COLUMNS, ITEM_LIST_COLUMNS_BEFORE } from '../../../../src/core/customization/prefDefs/items.js';

export { ITEM_LIST_COLUMNS, ITEM_LIST_COLUMNS_BEFORE };

/** The gear's keys: each draws a control, and «zurücksetzen» puts back these and no other. */
export const ITEMS_VIEW_KEYS = [
  'tables.view_names',
  'items.categories_place',
  'items.record_open',
  'items.page_layout',
  'items.variants_view',
  'items.margin_view',
  'items.stats_period',
  'nav.narrow_page',
  'tables.column_room',
  'tables.narrow_rows',
] as const;

/** What a list does in a narrow window: a phone has its own rows. */
const NARROW_WINDOW: ReadonlySet<string> = new Set(['nav.narrow_page', 'tables.column_room', 'tables.narrow_rows']);

export function ItemsGear({ costsHidden = false }: { /** This person sees no margin, so nothing asks how one reads. */ costsHidden?: boolean }) {
  const t = useT();
  const [heads] = usePref<string>('tables.header_filter');
  const phone = useMedia(PHONE);
  const keys = [...ITEMS_VIEW_KEYS.filter((key) => !(costsHidden && key === 'items.margin_view') && !(phone && NARROW_WINDOW.has(key))), ...(phone ? ['tables.phone_rows'] : []), ...(heads === 'off' ? ['items.list_sort'] : [])];
  return (
    <PageViewMenu
      keys={keys}
      allHref="/my-settings?area=items"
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
