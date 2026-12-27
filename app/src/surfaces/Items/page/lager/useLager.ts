import { useCallback } from 'react';

import { allLots } from '../../../../lib/lotPages';
import { useWorkspaceId } from '../../../../app/workspace';
import { bookToday } from '../../../../lib/bookDay';
import { isErr, type Err, type TillClient } from '../../../../lib/client';
import { useClient } from '../../../../lib/client-context';
import { useDeskRead, type DeskRead } from '../../../../lib/useDesk';
import { useItemRoom } from '../parts/ItemRoom';
import { binsOf, lotsToday, readItemStock, serialsToday, type AheadMove, type Bin, type ItemStock, type Location, type Lot, type LotRow, type SerialRow, type Warehouse } from './model';

export interface LagerData {
  stock: ItemStock;
  warehouses: Warehouse[];
  locations: Location[];
  lots: LotRow[];
  serials: SerialRow[];
  /** Every lot the item ever had. */
  known: Lot[];
  /** What is booked for a later day. */
  ahead: AheadMove[];
}
const PAGE = 500;
const dayAfter = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

const rows = (body: unknown, key: string): Record<string, unknown>[] => {
  const v = (body as Record<string, unknown>)[key];
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
};
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The movements booked for a later day, every page of them. */
async function readAhead(client: TillClient, workspaceId: string, itemId: string, today: string): Promise<AheadMove[] | Err> {
  const out: AheadMove[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const res = await client.call('inventory_movement_list', { workspaceId, itemId, fromDate: dayAfter(today), limit: PAGE, offset });
    if (isErr(res.body)) return res.body;
    const page = rows(res.body, 'items');
    out.push(...page.map((m) => ({ locationId: String(m.locationId), lotId: text(m.lotId), serialId: text(m.serialId), qty: Number(m.qty ?? 0) })));
    if (page.length < PAGE) return out;
  }
}

/** Everything the tab «Lager» shows of one item, read together: for the page, and by an act that looks at the shelf before it books. */
export async function readLager(client: TillClient, workspaceId: string, itemId: string): Promise<LagerData | Err> {
  const today = bookToday();
  const [stock, wh, loc, lots, serials, known, ahead] = await Promise.all([
    client.call('item_stock', { workspaceId, itemId, on: today }),
    client.call('warehouse_list', { workspaceId }),
    client.call('location_list', { workspaceId }),
    client.call('inventory_on_hand_by_lot', { workspaceId, itemId, includeZero: true }),
    client.call('serial_list', { workspaceId, itemId }),
    allLots(client, { workspaceId, itemId, includeArchived: true }),
    readAhead(client, workspaceId, itemId, today),
  ]);
  // One part missing would show a place without its lots, or a sum that does not add up: then nothing new is shown.
  const failed = [stock.body, wh.body, loc.body, lots.body, serials.body, known.body].find(isErr) ?? (Array.isArray(ahead) ? undefined : ahead);
  if (failed !== undefined) return failed;
  const moves = ahead as AheadMove[];
  return {
    stock: readItemStock(stock.body as unknown as Record<string, unknown>),
    warehouses: rows(wh.body, 'warehouses').map((w) => ({ id: String(w.id), name: String(w.name ?? '') })),
    locations: rows(loc.body, 'locations').map((l) => ({ id: String(l.id), name: String(l.name ?? ''), warehouseId: text(l.warehouseId), active: l.active !== false })),
    lots: lotsToday(rows(lots.body, 'rows').map((l) => ({
      lotId: String(l.lotId),
      lotNumber: String(l.lotNumber ?? ''),
      locationId: String(l.locationId),
      expiryDate: text(l.expiryDate),
      status: String(l.status ?? ''),
      qty: Number(l.qty ?? 0),
    })), moves),
    serials: serialsToday(rows(serials.body, 'serials').map((s) => ({ id: String(s.id), number: String(s.number ?? ''), locationId: text(s.currentLocationId), status: String(s.status ?? ''), lotId: text(s.lotId) })), moves),
    known: rows(known.body, 'lots').map((l) => ({ id: String(l.id), number: String(l.number ?? ''), expiry: text(l.expiryDate) })),
    ahead: moves,
  };
}

export function useLager(itemId: string): DeskRead<LagerData> {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { desk } = useItemRoom();
  return useDeskRead<LagerData>(desk, workspaceId === null ? null : JSON.stringify(['lager', itemId, bookToday()]), () => readLager(client, workspaceId!, itemId));
}

/** What lies there now, asked by an act itself: a page can be older than the shelf. 'gone' when nothing does, null when it could not be read. */
export type LookAgain = (bin: Pick<Bin, 'key'>) => Promise<number | 'gone' | null>;
export function useLookAgain(itemId: string): LookAgain {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  return useCallback(
    async (bin) => {
      const now = await readLager(client, workspaceId ?? '', itemId);
      return 'ok' in now ? null : (binsOf(now.stock, now.lots, now.serials, now.locations, now.known).find((b) => b.key === bin.key)?.qty ?? 'gone');
    },
    [client, workspaceId, itemId],
  );
}
