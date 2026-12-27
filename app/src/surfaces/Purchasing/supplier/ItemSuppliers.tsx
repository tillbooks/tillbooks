/**
 * D236 ek-price-item: the item page shows its suppliers, each with the supplier article number, today's
 * price and the lead time, in the item's supplier order (rank 1 first). One read
 * (`supplier_price_list` for the item, its `current` rows). Self-contained, mounted with one line by the
 * item page; an item without a supplier price renders nothing.
 */
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useT } from '../../../i18n';
import { DataTable } from '../../../components/DataTable';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { SignedAmount } from '../../../components/SignedAmount';

interface CurrentRow {
  id: string;
  supplierContactId: string;
  supplierSku: string | null;
  priceRappen: number;
  currency: string;
  leadTimeDays: number | null;
  rank: number | null;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
}

export function ItemSuppliers({ workspaceId, itemId }: { workspaceId: string; itemId: string }) {
  const t = useT();
  const client = useClient();
  const [rows, setRows] = useState<CurrentRow[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    let live = true;
    void Promise.all([client.call('supplier_price_list', { workspaceId, itemId }), client.call('list_contacts', { workspaceId })]).then(([prices, contacts]) => {
      if (!live) return;
      const cur = !isErr(prices.body) ? (prices.body as { current?: unknown }).current : [];
      setRows(Array.isArray(cur) ? (cur as CurrentRow[]) : []);
      const cs = !isErr(contacts.body) ? (contacts.body as { contacts?: unknown }).contacts : [];
      setNames(new Map((Array.isArray(cs) ? (cs as { id: string; name: string }[]) : []).map((c) => [c.id, c.name])));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, itemId]);

  if (rows.length === 0) return null;
  return (
    <section className="item-suppliers" aria-label={t('sup.item.title')}>
      <h3>{t('sup.item.title')}</h3>
      <SupplierList rows={rows} names={names} />
    </section>
  );
}

/** The item's suppliers in the item's own order (rank 1 first), until a head sorts them. */
function SupplierList({ rows, names }: { rows: readonly CurrentRow[]; names: ReadonlyMap<string, string> }) {
  const t = useT();
  const columns = useMemo<TableColumn<CurrentRow>[]>(
    () => [
      { key: 'supplier', name: true, header: t('po.field.supplier'), value: (r) => names.get(r.supplierContactId) ?? t('states.nameMissing') },
      { key: 'sku', header: t('sup.field.sku'), value: (r) => r.supplierSku },
      {
        key: 'price',
        header: t('po.field.price'),
        kind: 'amount',
        value: (r) => ({ minor: r.priceRappen, currency: r.currency }),
        render: (r) => (
          <>
            <SignedAmount minor={r.priceRappen} currency={r.currency} plus={false} spaced />
            {r.purchaseUnit ? ` / ${r.purchaseUnit} (${r.purchaseFactor ?? 1})` : ''}
          </>
        ),
      },
      { key: 'lead', header: t('po.field.leadTime'), kind: 'number', value: (r) => r.leadTimeDays },
    ],
    [t, names],
  );
  const list = useTableList<CurrentRow>({ id: 'item-suppliers', name: t('sup.item.title'), columns, rows, rowKey: (r) => r.id, loads: 'all' });
  return <DataTable list={list} caption={t('sup.item.title')} />;
}

export default ItemSuppliers;
