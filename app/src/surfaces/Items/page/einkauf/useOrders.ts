import { useCallback } from 'react';

import { useAllRows, type AllRows, type RowPage } from '../../../../components/TableList';
import type { Err } from '../../../../lib/client';
import { useKeptRows } from '../../../../lib/useDesk';
import { useVersion } from '../parts/ItemRoom';
import { refused, useCall } from '../parts/useCall';
import { orderRows, type OrderRow, type Po, type PoLine, type Receipt } from './model';

/** So many orders are read together; the rest follows page by page. */
const AT_ONCE = 12;

type Body = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const lineOf = (l: Body): PoLine => ({
  id: String(l.id),
  itemId: text(l.itemId),
  qtyMilli: Number(l.qtyMilli ?? 0),
  unitPriceMicro: typeof l.unitPriceMicro === 'number' ? l.unitPriceMicro : null,
  priceUnit: Number(l.priceUnit ?? 1),
  purchaseUnit: text(l.purchaseUnit),
  purchaseFactor: typeof l.purchaseFactor === 'number' ? l.purchaseFactor : null,
  received: Number(l.receivedQty ?? 0),
  expectedOn: text(l.expectedOn),
});

/**
 * The orders of one supplier with this item, each read from the order itself, and the days their goods came from the lines of
 * the receipts. A receipt names one order in its head but can hold lines of several (`goods_receipts.multi_po`), so with that
 * setting on every receipt of the supplier since the oldest order read is looked at.
 */
export function useOrders(itemId: string, supplierId: string, numbers: readonly string[], manyPerReceipt: boolean): AllRows<OrderRow> & { failed: Err | null } {
  const call = useCall();
  const all = numbers.join('\n');
  const version = useVersion();
  const read = useCallback(
    async ({ cursor }: { cursor: string | null }): Promise<RowPage<OrderRow> | Err> => {
      void version;
      const from = Number(cursor ?? '0');
      const wanted = all.split('\n').slice(from, from + AT_ONCE);
      const [orders, receipts] = await Promise.all([call('po_list', { supplierContactId: supplierId }), call('goods_receipt_list', { supplierContactId: supplierId })]);
      const failed = [orders, receipts].find((b): b is Err => refused(b));
      if (failed !== undefined) return failed;
      const heads = ((orders as { pos?: Body[] }).pos ?? []).filter((p) => wanted.includes(String(p.number)));
      const full = await Promise.all(heads.map((p) => call('po_get', { poId: p.id })));
      const lost = full.find((b): b is Err => refused(b));
      if (lost !== undefined) return lost;
      const pos = full.map((b, i): Po => {
        const po = (b as { po?: Body }).po ?? {};
        return {
          id: String(heads[i]!.id),
          number: String(po.number ?? heads[i]!.number),
          kind: String(po.kind ?? 'order'),
          status: String(po.status ?? ''),
          currency: String(po.currency ?? ''),
          orderDate: String(po.orderDate ?? ''),
          expectedOn: text(po.expectedOn),
          lines: ((b as { lines?: Body[] }).lines ?? []).map(lineOf),
        };
      });
      const oldest = pos.map((p) => p.orderDate).sort()[0] ?? '';
      const came = ((receipts as { goodsReceipts?: Body[] }).goodsReceipts ?? []).filter((r) => r.status === 'posted' && (pos.some((p) => p.id === r.poId) || (manyPerReceipt && String(r.receivedAt ?? '') >= oldest)));
      const docs = await Promise.all(came.map((r) => call('goods_receipt_get', { grId: r.id })));
      const gone = docs.find((b): b is Err => refused(b));
      if (gone !== undefined) return gone;
      const rows = orderRows(
        itemId,
        pos,
        docs.map((d, i): Receipt => ({ status: 'posted', receivedAt: String(came[i]!.receivedAt ?? ''), lines: (((d as { goodsReceipt?: { lines?: Body[] } }).goodsReceipt?.lines ?? []) as Body[]).map((l) => ({ poLineId: text(l.poLineId), waits: l.inspectionStatus === 'pending' ? Number(l.qty ?? 0) : 0 })) })),
      );
      const next = from + AT_ONCE;
      return { rows, cursor: next < all.split('\n').length ? String(next) : null };
    },
    [call, itemId, supplierId, all, manyPerReceipt, version],
  );
  return useKeptRows(useAllRows(read));
}
