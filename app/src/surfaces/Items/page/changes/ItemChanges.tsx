/**
 * WHO CHANGED WHAT (D00 US-D00.25), docked beside the item: every change of the record, or those of one field from the clock beside it.
 * The list and putting a value back are the form's own (`../../ItemHistory`).
 */
import { useState } from 'react';

import { DockedPanel } from '../../../../components/workspace/DockedPanel';
import { VOCABULARY } from '../../../../components/icons';
import { ErrorBanner } from '../../../../components/states';
import { useT } from '../../../../i18n';
import type { Err } from '../../../../lib/client';
import { ItemHistory } from '../../ItemHistory';
import type { Account, Category, Item } from '../../model';
import { fieldLabel } from '../FieldValue';

const Clock = VOCABULARY.history.glyph;

/** What a field of the page is called in the history; two where it shows both in one. A field without a line here is worked out or kept elsewhere. */
export const CHANGES_OF: Readonly<Record<string, string | readonly string[]>> = {
  'base.name': 'name',
  'base.number': 'sku',
  'base.sales_text': 'description',
  'base.note': 'note',
  'base.type': 'kind',
  'base.category': 'categoryId',
  'base.stock_kept': 'stockType',
  'base.draft': ['status', 'archived'],
  'base.variant_parent': 'variantOfId',
  'pack.main_unit': 'unit',
  'sales.list_price': 'defaultUnitPriceMinor',
  'sales.price_currency': 'currency',
  'sales.vat_code': 'defaultTaxCode',
  'sales.revenue_account': 'revenueAccountId',
  'sales.is_sold': 'isSold',
  'sales.block': 'saleBlock',
  'sales.block_reason': 'saleBlockReason',
  'cost.typed_cost': 'costPriceMinor',
  'base.is_purchased': 'isPurchased',
  'own.reorder_point': 'reorderPointQty',
};

const FIELD_OF: ReadonlyMap<string, string> = new Map(Object.entries(CHANGES_OF).flatMap(([id, known]) => (typeof known === 'string' ? [[known, id] as const] : [])));

export interface ItemChangesProps {
  workspaceId: string;
  item: Item;
  book: { items: Item[]; accounts: Account[]; categories: Category[] };
  /** The page's field it is about; null is the whole item. */
  about: string | null;
  canEdit: boolean;
  onRestored: () => void;
  onClose: () => void;
}

export function ItemChanges({ workspaceId, item, book, about, canEdit, onRestored, onClose }: ItemChangesProps) {
  const t = useT();
  const [failed, setFailed] = useState<Err | null>(null);
  return (
    <DockedPanel title={t('itemPage.changes')} icon={<Clock size={16} />} sub={about === null ? [item.sku, item.name].filter(Boolean).join(' ') : fieldLabel(t, about)} onClose={onClose}>
      {failed === null ? null : <ErrorBanner error={failed} />}
      <ItemHistory
        workspaceId={workspaceId}
        item={item}
        items={book.items}
        accounts={book.accounts}
        categories={book.categories}
        canManage={canEdit}
        nameOf={(field) => (FIELD_OF.has(field) ? fieldLabel(t, FIELD_OF.get(field)!) : undefined)}
        {...(about === null ? {} : { fields: [CHANGES_OF[about]!].flat() })}
        onRestored={onRestored}
        onError={setFailed}
      />
    </DockedPanel>
  );
}
