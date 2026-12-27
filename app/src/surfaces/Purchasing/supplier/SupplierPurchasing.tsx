/**
 * D236 ek-list-contact and ek-perf-contact: the purchasing section of a supplier's contact page.
 *
 * Self-contained, mounted with one line by the contact screen. It reads the supplier's orders (`po_list`),
 * goods receipts (`goods_receipt_list`) and open quantities (`po_open_lines`), each filtered by the
 * supplier, and shows its scorecard (the I05 tab component with the supplier fixed). A supplier with no
 * order and no receipt shows only its terms: the minimum order value and the yearly bonus.
 */
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useT, formatDate } from '../../../i18n';
import { DataTable } from '../../../components/DataTable';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { SignedAmount } from '../../../components/SignedAmount';
import { Tabs } from '../../../components/Tabs';
import { Status, type StatusKind } from '../../../components/Status';
import { SupplierScorecard } from '../SupplierScorecard';
import { SupplierBonus } from './SupplierBonus';
import { SupplierMinimum } from './SupplierMinimum';

interface PoRow {
  id: string;
  number: string;
  status: string;
  currency: string;
  totalRappen: number;
  /** Lines nobody has a price for: the total is not known then. */
  unpricedLines?: number;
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

/** Each tab is a list of its own, mounted while it shows: the page's gear offers the columns of that one. */
function SupplierOrders({ rows: pos }: { rows: readonly PoRow[] }) {
  const t = useT();
  const columns = useMemo<TableColumn<PoRow>[]>(
    () => [
      { key: 'number', name: true, header: t('po.field.number') },
      { key: 'status', header: t('po.field.status'), kind: 'status', value: (p) => t(`po.status.${p.status}`), render: (p) => <Status kind={KIND[p.status] ?? 'neutral'} label={t(`po.status.${p.status}`)} /> },
      { key: 'expected', header: t('po.field.expectedOn'), kind: 'date', value: (p) => p.expectedOn, render: (p) => (p.expectedOn === null ? '' : formatDate(p.expectedOn)) },
      {
        key: 'total',
        header: t('po.field.price'),
        kind: 'amount',
        value: (p) => ((p.unpricedLines ?? 0) > 0 ? null : { minor: p.totalRappen, currency: p.currency }),
        render: (p) => ((p.unpricedLines ?? 0) > 0 ? t('states.priceMissing') : <SignedAmount minor={p.totalRappen} currency={p.currency} plus={false} spaced />),
      },
    ],
    [t],
  );
  const list = useTableList<PoRow>({ id: 'supplier-orders', name: t('sup.contact.orders'), columns, rows: pos, rowKey: (p) => p.id, loads: 'all' });
  return <DataTable list={list} caption={t('sup.contact.orders')} />;
}

function SupplierReceipts({ rows: receipts }: { rows: readonly ReceiptRow[] }) {
  const t = useT();
  const columns = useMemo<TableColumn<ReceiptRow>[]>(
    () => [
      { key: 'number', name: true, header: t('sup.contact.receipts') },
      { key: 'po', header: t('po.field.number'), value: (r) => r.poNumber },
      { key: 'date', header: t('po.field.received'), kind: 'date', value: (r) => r.receivedAt, render: (r) => formatDate(r.receivedAt) },
    ],
    [t],
  );
  const list = useTableList<ReceiptRow>({ id: 'supplier-receipts', name: t('sup.contact.receipts'), columns, rows: receipts, rowKey: (r) => r.id, loads: 'all' });
  return <DataTable list={list} caption={t('sup.contact.receipts')} />;
}

function SupplierOpenLines({ rows: open }: { rows: readonly OpenLine[] }) {
  const t = useT();
  const columns = useMemo<TableColumn<OpenLine>[]>(
    () => [
      { key: 'po', name: true, header: t('po.field.number'), value: (l) => l.poNumber },
      { key: 'ordered', header: t('po.field.ordered'), kind: 'number', value: (l) => l.qty },
      { key: 'received', header: t('po.field.received'), kind: 'number', value: (l) => l.receivedQty },
      { key: 'open', header: t('po.field.open'), kind: 'number', value: (l) => l.openQty },
    ],
    [t],
  );
  const list = useTableList<OpenLine>({ id: 'supplier-open-lines', name: t('sup.contact.open'), columns, rows: open, rowKey: (l) => l.lineId, loads: 'all' });
  return <DataTable list={list} caption={t('sup.contact.open')} />;
}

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

  if (pos === null) return null;
  const terms = (
    <>
      <SupplierMinimum workspaceId={workspaceId} contactId={contactId} />
      <SupplierBonus workspaceId={workspaceId} contactId={contactId} />
    </>
  );
  // Before the first order there are only the supplier's terms to know (D352, D354).
  if (pos.length === 0 && receipts.length === 0) return terms;

  return (
    <section className="ct-subsection sup-contact" aria-label={t('sup.contact.title')}>
      <h3>{t('sup.contact.title')}</h3>
      {terms}
      <Tabs
        label={t('sup.contact.title')}
        tabs={(['orders', 'receipts', 'open', 'scorecard'] as Tab[]).map((id) => ({ id, label: t(`sup.contact.${id}`) }))}
        activeId={tab}
        onChange={(id) => setTab(id as Tab)}
      >
        {tab === 'orders' ? (
          <SupplierOrders rows={pos} />
        ) : tab === 'receipts' ? (
          <SupplierReceipts rows={receipts} />
        ) : tab === 'open' ? (
          <SupplierOpenLines rows={open} />
        ) : (
          <SupplierScorecard contacts={new Map([[contactId, contactName ?? t('states.nameMissing')]])} fixedSupplierId={contactId} />
        )}
      </Tabs>
    </section>
  );
}

export default SupplierPurchasing;
