/** What the tab reads: the item's units with every size by day (`item_unit_list`), and what moves on one planned day (`item_unit_moves`). */
import { useRef } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { bookToday } from '../../../../lib/bookDay';
import type { Desk } from '../../../../lib/desk';
import { useDeskRead, type DeskRead } from '../../../../lib/useDesk';
import { useSettingsEpoch } from '../../../../lib/useSetting';
import { refused, useCall } from '../parts/useCall';
import { same, type Size, type Unit } from './model';

export interface Units {
  /** The unit everything is counted in; null: the item has none yet. */
  stock: string | null;
  units: readonly Unit[];
  /** The unit a new sales line starts in, and the one the item's own price is for; null: the main unit. */
  sells: string | null;
  priced: string | null;
}
export const unitsOf = (body: Record<string, unknown>): Units => {
  const { unitSales = null, unitPrice = null } = (body.pointers ?? {}) as Record<string, string | null>;
  return { stock: (body.stockUnit as string | null) ?? null, units: (body.units as Unit[]) ?? [], sells: unitSales, priced: unitPrice };
};

/** `itemId` null asks nothing. `waits`: an act on the page is over only once this is read again. */
export function useUnits(desk: Desk, itemId: string | null, waits = true): DeskRead<Units> {
  const call = useCall();
  const epoch = useSettingsEpoch('settings', useWorkspaceId());
  // A unit read again with the version it had is the same reading: its fields and their acts go on (`acts.ts`).
  const last = useRef<readonly Unit[]>([]);
  return useDeskRead(
    desk,
    itemId === null ? null : JSON.stringify(['einheiten', itemId, bookToday(), epoch]),
    async () => {
      const body = await call('item_unit_list', { itemId });
      if (refused(body)) return body;
      const read = unitsOf(body);
      last.current = read.units.map((u) => last.current.find((x) => x.unit === u.unit && x.version === u.version && same(x, u)) ?? u);
      return { ...read, units: last.current };
    },
    waits,
  );
}

type Source = 'item' | 'credit' | 'list' | 'group';
export interface Side {
  priceMinor: number | null;
  currency: string | null;
  /** Null on a refused side that is not of a list. */
  by: Source | null;
  priceListId?: string;
  stated?: { minor: number; unit: string | null };
}
export interface PriceMove {
  source: Source;
  name?: string;
  priceGroup?: string;
  segments?: string[];
  unit: string | null;
  from: Side;
  to: Side;
  fromQtyMilli?: number;
  belowQtyMilli?: number;
  workedOutFrom?: string;
}
export interface PackMove {
  supplierContactId: string;
  supplierName: string | null;
  unit: string;
  factor: number;
  follows: boolean;
}
export interface Written extends Size {
  kind: 'document' | 'sales_order' | 'sales_agreement' | 'recurring_schedule' | 'requisition';
  id: string;
  type?: string;
  /** Of a Serie: monthly, quarterly, yearly, custom. */
  interval?: string;
  number: string | null;
  contactName: string | null;
  /** The day of the record, as the engine names it. */
  date: string | null;
  unit: string;
  quantityMilli: number;
}
export interface Moves {
  day: string;
  units: { unit: string; from: Size; to: Size }[];
  prices: PriceMove[];
  payersLeft: number;
  packs: PackMove[];
  written: Written[];
  writtenCount: number;
  withheld?: string;
  sets: { itemId: string; name: string }[];
  onHand: number;
}
/** `day` null asks nothing: no size is planned. No act waits for it: the table says itself what was stored. */
export function useMoves(desk: Desk, itemId: string, day: string | null): DeskRead<Moves> {
  const call = useCall();
  const epoch = useSettingsEpoch('settings', useWorkspaceId());
  return useDeskRead(
    desk,
    day === null ? null : JSON.stringify(['einheiten-tag', itemId, day, bookToday(), epoch]),
    async () => {
      const body = await call('item_unit_moves', { itemId, day });
      return refused(body) ? body : (body as unknown as Moves);
    },
    false,
  );
}
