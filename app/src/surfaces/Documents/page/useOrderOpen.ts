/**
 * What is still open of the order line a position bills, counted in the unit of the position. The engine names it in
 * the ORDER line's unit (`line.source.openMilli`) without saying which that is, so the order is read once for its units.
 * Exact; where two lines of the order hold the same article in different units nothing is said rather than something wrong.
 */
import { useEffect, useMemo, useState } from 'react';

import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { pauseBefore } from './draftStore';
import type { PageLine } from './draftTypes';

interface OrderLine {
  itemId: string | null;
  unitNum?: number | null;
  unitDen?: number | null;
}
export interface OpenOf {
  /** In thousandths of the position's own unit, rounded down. */
  openMilli: number;
  than: 'over' | 'under' | 'same';
}

const factor = (l: { unitNum?: number | null; unitDen?: number | null }): [bigint, bigint] => [BigInt(l.unitNum ?? 1), BigInt(l.unitDen ?? 1)];

/** Null: it cannot be said. `order`: undefined while the order was not read. */
export function openInUnit(line: PageLine, order: readonly OrderLine[] | undefined): OpenOf | null {
  const open = line.source?.openMilli ?? null;
  if (open === null || order === undefined) return null;
  const units = new Set(order.filter((o) => o.itemId === line.itemId).map((o) => factor(o).join('/')));
  if (units.size !== 1) return null;
  const [orderNum, orderDen] = ([...units][0] as string).split('/').map(BigInt) as [bigint, bigint];
  const [num, den] = factor(line);
  const allowed = BigInt(open) * orderNum * den;
  const billed = BigInt(line.quantityMilli) * num * orderDen;
  return { openMilli: Number(allowed / (orderDen * num)), than: billed > allowed ? 'over' : billed < allowed ? 'under' : 'same' };
}

export function useOrderOpen(workspaceId: string, lines: readonly PageLine[]): (line: PageLine) => OpenOf | null {
  const client = useClient();
  const [orders, setOrders] = useState<Readonly<Record<string, readonly OrderLine[]>>>({});
  const wanted = [...new Set(lines.flatMap((l) => (l.source?.kind === 'order' && l.source.id !== null && l.source.openMilli !== null ? [l.source.id] : [])))].sort().join(' ');
  useEffect(() => {
    let live = true;
    // An order whose answer was lost is asked for again, a little later each time; one this person may not read is not.
    const waiting = new Map<string, ReturnType<typeof setTimeout>>();
    const ask = async (salesOrderId: string, lost: number) => {
      waiting.delete(salesOrderId);
      const { body } = await client.call('sales_order_get', { workspaceId, salesOrderId });
      if (!live) return;
      if (!isErr(body)) setOrders((was) => ({ ...was, [salesOrderId]: (body.lines as OrderLine[] | undefined) ?? [] }));
      else if (body.error !== 'permission_denied' && body.error !== 'not_found') waiting.set(salesOrderId, setTimeout(() => void ask(salesOrderId, lost + 1), pauseBefore(lost)));
    };
    const now = () => {
      for (const [id, timer] of [...waiting]) {
        clearTimeout(timer);
        void ask(id, 0);
      }
    };
    for (const id of wanted.split(' ')) if (id !== '') void ask(id, 0);
    window.addEventListener('online', now);
    return () => {
      live = false;
      for (const timer of waiting.values()) clearTimeout(timer);
      window.removeEventListener('online', now);
    };
  }, [client, workspaceId, wanted]);
  return useMemo(() => (line) => openInUnit(line, orders[line.source?.id ?? '']), [orders]);
}
