/**
 * D236 ek-price-item: the item page shows its suppliers, each with the supplier article number, today's
 * price and the lead time, in the item's supplier order (rank 1 first). One read
 * (`supplier_price_list` for the item, its `current` rows). Self-contained, mounted with one line by the
 * item page; an item without a supplier price renders nothing.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useT, formatMoney } from '../../../i18n';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';

interface CurrentRow {
  id: string;
  supplierContactId: string;
  supplierSku: string | null;
  priceRappen: number;
  currency: string;
  leadTimeDays: number | null;
  rank: number | null;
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
  const cols: DataTableColumn<CurrentRow>[] = [
    { key: 'supplier', header: t('po.field.supplier'), render: (r) => names.get(r.supplierContactId) ?? r.supplierContactId },
    { key: 'sku', header: t('sup.field.sku'), render: (r) => r.supplierSku ?? '' },
    { key: 'price', header: t('po.field.price'), numeric: true, render: (r) => formatMoney(r.priceRappen, r.currency) },
    { key: 'lead', header: t('po.field.leadTime'), numeric: true, render: (r) => r.leadTimeDays ?? '' },
  ];
  return (
    <section className="item-suppliers" aria-label={t('sup.item.title')}>
      <h3>{t('sup.item.title')}</h3>
      <DataTable columns={cols} rows={rows} rowKey={(r) => r.id} caption={t('sup.item.title')} />
    </section>
  );
}

export default ItemSuppliers;
