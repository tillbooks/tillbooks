/**
 * D236 ek-list-contact and ek-perf-contact: the purchasing section of a supplier's contact page.
 *
 * Self-contained, mounted with one line by the contact screen. It reads the supplier's orders (`po_list`),
 * goods receipts (`goods_receipt_list`) and open quantities (`po_open_lines`), each filtered by the
 * supplier, and shows its scorecard (the I05 tab component with the supplier fixed). A supplier with no
 * order and no receipt renders nothing, so a customer-like vendor page stays as it was. Reads only.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useT, formatMoney, formatDate } from '../../../i18n';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Tabs } from '../../../components/Tabs';
import { Status, type StatusKind } from '../../../components/Status';
import { SupplierScorecard } from '../SupplierScorecard';

interface PoRow {
  id: string;
  number: string;
  status: string;
  currency: string;
  totalRappen: number;
  expectedOn: string | null;
}
interface ReceiptRow {
  id: string;
  number: string;
  poNumber: string;
  receivedAt: string;
  status: string;
}
interface OpenLine {
  lineId: string;
  poNumber: string;
  itemId: string | null;
  qty: number;
  receivedQty: number;
  openQty: number;
}

const KIND: Record<string, StatusKind> = { draft: 'neutral', sent: 'pending', received: 'success', closed: 'inactive', cancelled: 'inactive', posted: 'success', reversed: 'inactive' };

function rows<T>(body: Parameters<typeof isErr>[0], key: string): T[] {
  if (isErr(body) || body === null || typeof body !== 'object') return [];
  const v = (body as Record<string, unknown>)[key];
  return Array.isArray(v) ? (v as T[]) : [];
}

type Tab = 'orders' | 'receipts' | 'open' | 'scorecard';

export function SupplierPurchasing({ workspaceId, contactId, contactName }: { workspaceId: string; contactId: string; contactName?: string }) {
  const t = useT();
  const client = useClient();
  const [pos, setPos] = useState<PoRow[] | null>(null);
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [open, setOpen] = useState<OpenLine[]>([]);
  const [tab, setTab] = useState<Tab>('orders');

  useEffect(() => {
    let live = true;
    void Promise.all([
      client.call('po_list', { workspaceId, supplierContactId: contactId }),
      client.call('goods_receipt_list', { workspaceId, supplierContactId: contactId }),
      client.call('po_open_lines', { workspaceId, supplierContactId: contactId }),
    ]).then(([p, r, o]) => {
      if (!live) return;
      setPos(rows<PoRow>(p.body, 'pos'));
      setReceipts(rows<ReceiptRow>(r.body, 'goodsReceipts'));
      setOpen(rows<OpenLine>(o.body, 'lines'));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, contactId]);

  if (pos === null || (pos.length === 0 && receipts.length === 0)) return null;

  const status = (s: string) => <Status kind={KIND[s] ?? 'neutral'} label={t(`po.status.${s}`)} />;
  const poCols: DataTableColumn<PoRow>[] = [
    { key: 'number', header: t('po.field.number'), render: (p) => p.number },
    { key: 'status', header: t('po.field.status'), render: (p) => status(p.status) },
    { key: 'expected', header: t('po.field.expectedOn'), render: (p) => (p.expectedOn === null ? '' : formatDate(p.expectedOn)) },
    { key: 'total', header: t('po.field.price'), numeric: true, render: (p) => formatMoney(p.totalRappen, p.currency) },
  ];
  const rcCols: DataTableColumn<ReceiptRow>[] = [
    { key: 'number', header: t('sup.contact.receipts'), render: (r) => r.number },
    { key: 'po', header: t('po.field.number'), render: (r) => r.poNumber },
    { key: 'date', header: t('po.field.received'), render: (r) => formatDate(r.receivedAt) },
  ];
  const openCols: DataTableColumn<OpenLine>[] = [
    { key: 'po', header: t('po.field.number'), render: (l) => l.poNumber },
    { key: 'ordered', header: t('po.field.ordered'), numeric: true, render: (l) => l.qty },
    { key: 'received', header: t('po.field.received'), numeric: true, render: (l) => l.receivedQty },
    { key: 'open', header: t('po.field.open'), numeric: true, render: (l) => l.openQty },
  ];

  return (
    <section className="ct-subsection sup-contact" aria-label={t('sup.contact.title')}>
      <h3>{t('sup.contact.title')}</h3>
      <Tabs
        label={t('sup.contact.title')}
        tabs={(['orders', 'receipts', 'open', 'scorecard'] as Tab[]).map((id) => ({ id, label: t(`sup.contact.${id}`) }))}
        activeId={tab}
        onChange={(id) => setTab(id as Tab)}
      >
        {tab === 'orders' ? (
          <DataTable columns={poCols} rows={pos} rowKey={(p) => p.id} caption={t('sup.contact.orders')} />
        ) : tab === 'receipts' ? (
          <DataTable columns={rcCols} rows={receipts} rowKey={(r) => r.id} caption={t('sup.contact.receipts')} />
        ) : tab === 'open' ? (
          <DataTable columns={openCols} rows={open} rowKey={(l) => l.lineId} caption={t('sup.contact.open')} />
        ) : (
          <SupplierScorecard contacts={new Map([[contactId, contactName ?? contactId]])} fixedSupplierId={contactId} />
        )}
      </Tabs>
    </section>
  );
}

export default SupplierPurchasing;
