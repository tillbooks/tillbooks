/**
 * WHAT ONE MAIN UNIT OF THE ITEM COSTS A BUYER AND THE COMPANY TODAY, and which unit its list price is for: one round of answers, read
 * together with the item it is about, for the version of its desk. Field, box and tab draw from this one; none asks or works out its
 * own. No figure stands while the round is read again after something was written, nor beside an item it was not read for (a price
 * just typed, other parts of a set).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { bookToday } from '../../../../lib/bookDay';
import { isErr, type Err } from '../../../../lib/client';
import { useClient } from '../../../../lib/client-context';
import { useDeskRead } from '../../../../lib/useDesk';
import { settingValueOf, useSettingsEpoch } from '../../../../lib/useSetting';
import type { Item } from '../../model';
import { useReadingDesk } from '../parts/ItemRoom';
import { rows, type Read } from '../useRead';

/** What one main unit cost, in the company's currency: the goods in stock, the last ones when they are sold out, the item's standard cost while there are none, or what is typed on the item. */
export interface Cost {
  minor: number;
  currency: string;
  from: 'goods' | 'last' | 'standard' | 'typed';
}
/** What the item's own stock is worth (`inventory_valuation_preview`). */
export interface Worth {
  method: string;
  qty: number;
  costedQty: number;
  uncostedQty: number;
  unitMinor: number | null;
  totalMinor: number;
  /** Why the engine valued nothing, in its own word; null when it did. */
  reason: string | null;
  /** Taken off because the goods are worth less than they cost. */
  writeDownMinor: number;
  /** The receipts still on the shelf, where the method keeps them apart. */
  layers: { day: string; qty: number; unitMinor: number; minor: number }[];
}
/** What one main unit costs a buyer today. */
export interface UnitPrice {
  minor: number;
  currency: string;
}
export interface Figures {
  /** The unit the list price is for; `ok` with null for an item without one. */
  priceUnit: Read<string | null>;
  /** Null where the engine has no price for it (its unit does not work out, a set without one). */
  unitPrice: Read<UnitPrice | null>;
  /** Null where nothing says one. Waits while nobody may see it. */
  cost: Read<Cost | null>;
  /** Null for an item without stock of its own. Waits while nobody may see it. */
  worth: Read<Worth | null>;
  /** The company's currency, in which goods are costed. Waits while nobody may see a cost. */
  currency: Read<string>;
  again: () => void;
}

type Body = Record<string, unknown>;
interface Round {
  /** What of the item the figures rest on, and its parts. */
  of: string;
  parts: string;
  priceUnit: string | null | Err;
  unitPrice: UnitPrice | null | Err;
  cost: Cost | null | Err;
  worth: Worth | null | Err;
  currency: string | Err;
}

const WAIT = { at: 'wait' } as const;
const NONE = {};
const UNLIKE: Err = { ok: false, error: 'read_again', retryable: true };
const failed = (error: Err): { at: 'denied' } | { at: 'error'; error: Err } => (error.error === 'permission_denied' ? { at: 'denied' } : { at: 'error', error });
const known = <T,>(part: T | Err): Read<T> => (part !== null && typeof part === 'object' && 'ok' in part && isErr(part as Err) ? failed(part as Err) : { at: 'ok', value: part as T, stale: null });

export const isKept = (item: Pick<Item, 'stockType' | 'trackStock'>): boolean => item.stockType === 'stocked' || (item.stockType === undefined && item.trackStock === true);
const restsOn = (i: Item): string => JSON.stringify([i.defaultUnitPriceMinor, i.currency ?? null, i.unit ?? null, i.unitPrice || null, i.costPriceMinor ?? null, isKept(i)]);

const priceOf = (body: Body): UnitPrice | null => {
  const cell = rows<{ cells?: { priceMinor?: number; currency?: string }[] }>(body.rows)[0]?.cells?.[0];
  return typeof cell?.priceMinor === 'number' && typeof cell.currency === 'string' ? { minor: cell.priceMinor, currency: cell.currency } : null;
};

interface RawWorth {
  method: string;
  qtyOnHand: number;
  costedQty: number;
  uncostedQty: number;
  unitCostMinor?: number | null;
  reason?: string | null;
  totalValueMinor: number;
  writeDownMinor?: number;
  layers?: { receiptDate?: string; remainingQty: number; unitCostMinor: number; valueMinor?: number }[];
}
const worthOf = (body: Body): Worth | null => {
  const v = rows<RawWorth>(body.items)[0];
  if (v === undefined) return null;
  return {
    method: v.method,
    qty: v.qtyOnHand,
    costedQty: v.costedQty,
    uncostedQty: v.uncostedQty,
    unitMinor: v.unitCostMinor ?? null,
    totalMinor: v.totalValueMinor,
    reason: v.reason ?? null,
    writeDownMinor: v.writeDownMinor ?? 0,
    layers: (v.layers ?? []).map((l) => ({ day: l.receiptDate ?? '', qty: l.remainingQty, unitMinor: l.unitCostMinor, minor: l.valueMinor ?? l.remainingQty * l.unitCostMinor })),
  };
};
const costOf = (worth: Worth | null, item: Item, currency: string): Cost | null =>
  worth !== null && worth.unitMinor !== null
    ? { minor: worth.unitMinor, currency, from: worth.costedQty > 0 ? 'goods' : worth.method === 'standard_cost' ? 'standard' : 'last' }
    : typeof item.costPriceMinor === 'number' ? { minor: item.costPriceMinor, currency, from: 'typed' } : null;

/**
 * `id` null asks nothing. `shown`: the item as it stands on the page, stored; null where a tab is drawn without its page. `parts`: what
 * its set is made of, null while that is not known. `costs`: this person may see what goods cost.
 */
export function useFigures(workspaceId: string, id: string | null, shown: Item | null, parts: readonly unknown[] | null, costs: boolean): Figures {
  const client = useClient();
  const desk = useReadingDesk();
  const epoch = useSettingsEpoch('settings', workspaceId);
  const today = bookToday();
  const own = shown?.unit ?? null;
  // Only a price for another unit asks whether the company keeps several, only goods in stock what they cost.
  const isOther = (i: Item) => (i.unitPrice || (i.unit ?? null)) !== (i.unit ?? null);
  const other = shown === null || isOther(shown);
  const question = id === null ? null : JSON.stringify(['figures', id, today, costs, shown === null ? null : [other, isKept(shown)], epoch]);
  const { value, error, reading } = useDeskRead<Round>(desk, question, async () => {
    const bodyOf = async (answer: Promise<{ body: unknown }> | null): Promise<Body | Err | null> => (answer === null ? null : ((await answer).body as Body | Err));
    const read = bodyOf(client.call('get_item', { workspaceId, itemId: id }));
    const first = shown === null ? await read : null;
    if (first !== null && isErr(first as Err)) return first as Err;
    const like = shown ?? ((first as Body).item as Item);
    const [got, setting, sheet, goods, company] = await Promise.all([
      read,
      bodyOf(isOther(like) ? client.call('settings_get', { workspaceId, key: 'items.units' }) : null),
      bodyOf(client.call('price_sheet', { workspaceId, items: [id], columns: [{ at: today }] })),
      bodyOf(costs && isKept(like) ? client.call('inventory_valuation_preview', { workspaceId, itemIds: [id], asOf: today }) : null),
      bodyOf(costs ? client.call('get_company_profile', { workspaceId }) : null),
    ]);
    if (isErr(got as Err)) return got as Err;
    const item = (got as Body).item as Item;
    const worth = goods === null ? null : isErr(goods as Err) ? (goods as Err) : worthOf(goods as Body);
    const currency = company === null ? '' : isErr(company as Err) ? (company as Err) : (((company as Body).profile as { baseCurrency?: string | null } | undefined)?.baseCurrency ?? '');
    return {
      of: restsOn(item),
      parts: JSON.stringify(rows((got as Body).components)),
      priceUnit: setting === null ? (item.unit ?? null) : isErr(setting as Err) ? (setting as Err) : settingValueOf(setting, 'items.units') === 'on' ? item.unitPrice || (item.unit ?? null) : (item.unit ?? null),
      unitPrice: isErr(sheet as Err) ? (sheet as Err) : setting !== null && isErr(setting as Err) ? (setting as Err) : priceOf(sheet as Body),
      worth,
      currency,
      // The company's currency could not be read: the amount stands without one, never with a guess, and there is no margin on it.
      cost: worth !== null && isErr(worth as Err) ? (worth as Err) : costOf(worth as Worth | null, item, typeof currency === 'string' ? currency : ''),
    };
  });

  const now = shown === null ? '' : restsOn(shown);
  const set = parts === null ? null : JSON.stringify(parts);
  const differs = shown !== null && value !== null && (value.of !== now || (set !== null && value.parts !== set));
  // Changed elsewhere between the two reads: the page is read once more, so that item and figures tell of one moment.
  const pair = differs && !reading && error === null && desk.typed.over('item', NONE) === NONE ? JSON.stringify([question, now, set, value]) : null;
  const tried = useRef('');
  const [stuck, setStuck] = useState('');
  useEffect(() => {
    if (pair === null || tried.current === pair) return;
    tried.current = pair;
    void desk.raise().then(() => setStuck(pair));
  }, [pair, desk]);

  const again = useCallback(() => {
    tried.current = '';
    setStuck('');
    void desk.raise();
  }, [desk]);
  return useMemo(() => {
    const plain: Read<string | null> = { at: 'ok', value: own, stale: null };
    // Read twice and still not the same: said, with the way to ask again, instead of waiting for ever.
    const none: Read<never> | null = reading ? WAIT : error !== null ? failed(error) : value === null ? WAIT : !differs ? null : pair !== null && pair === stuck ? failed(UNLIKE) : WAIT;
    if (none !== null || value === null) return { priceUnit: other ? (none ?? WAIT) : plain, unitPrice: none ?? WAIT, cost: costs ? (none ?? WAIT) : WAIT, worth: costs ? (none ?? WAIT) : WAIT, currency: costs ? (none ?? WAIT) : WAIT, again };
    return { priceUnit: other ? known(value.priceUnit) : plain, unitPrice: known(value.unitPrice), cost: costs ? known(value.cost) : WAIT, worth: costs ? known(value.worth) : WAIT, currency: costs ? known(value.currency) : WAIT, again };
  }, [value, reading, differs, pair, stuck, error, costs, other, own, again]);
}
