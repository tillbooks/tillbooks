import { useCallback, useMemo } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { bookToday } from '../../../../lib/bookDay';
import type { Err } from '../../../../lib/client';
import { useDeskRead, type DeskRead } from '../../../../lib/useDesk';
import { useSetting } from '../../../../lib/useSetting';
import { useItemRoom } from '../parts/ItemRoom';
import { refused, useCall, type Call } from '../parts/useCall';
import { heldUntil, suppliersOf, type PriceRow, type Supplier, type TrendSeries } from './model';

interface Read {
  prices: PriceRow[];
  current: PriceRow[];
  series: TrendSeries[];
  today: string;
}
async function readEinkauf(call: Call, itemId: string): Promise<Read | Err> {
  const today = bookToday();
  const [prices, trend] = await Promise.all([call('supplier_price_list', { itemId, at: today }), call('procurement_item_price_trend', { itemId })]);
  if (refused(prices)) return prices;
  if (refused(trend)) return trend;
  const p = prices as { prices?: PriceRow[]; current?: PriceRow[] };
  return { prices: p.prices ?? [], current: p.current ?? [], series: (trend as { series?: TrendSeries[] }).series ?? [], today };
}

/** The suppliers of one item with their prices and the numbers of their orders. Asks for nothing while `on` is false (no right to see costs). */
export function useEinkauf(itemId: string, on: boolean): Omit<DeskRead<unknown>, 'value'> & { data: Supplier[] | null } {
  const call = useCall();
  const { desk } = useItemRoom();
  const ends = useSetting(useWorkspaceId(), 'purchasing.price_valid_to') === 'on';
  const { value: read, ...rest } = useDeskRead<Read>(desk, on ? JSON.stringify(['einkauf', itemId, bookToday()]) : null, () => readEinkauf(call, itemId));
  const data = useMemo<Supplier[] | null>(() => (read === null ? null : suppliersOf({ ...read, prices: heldUntil(read.prices, ends), current: heldUntil(read.current, ends) })), [read, ends]);
  return { data, ...rest };
}

/** The suppliers as they stand now, asked by an act itself: the page can be older than their order. */
export function useSuppliersNow(itemId: string): () => Promise<Supplier[] | Err> {
  const call = useCall();
  return useCallback(async () => {
    const now = await readEinkauf(call, itemId);
    return 'ok' in now ? now : suppliersOf(now);
  }, [call, itemId]);
}
