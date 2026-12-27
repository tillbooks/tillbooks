/** One question, one whole answer. The answer before it stays in place, marked as old, until the new one is in: nothing jumps. */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import type { Item } from '../Items/model';
import { hasPrice } from '../Items/page/itemFields';
import { askPrice, type Answer } from './facts';
import type { Question, UnitOf } from './question';

export interface Priced {
  answer: Answer;
  /** The units the item can be asked in, the main one first (an item without a unit has one empty one). */
  units: UnitOf[];
  /** The unit that was asked. */
  unit: string | null;
  itemId: string;
}

/** What the engine says of somebody it does not have. It answers a price for an unknown customer; the page does not. */
const GONE: Err = { ok: false, error: 'not_found' };

/** `known` false: the customer or the item that is asked for is not in the lists of the page. */
export function usePrice(workspaceId: string, q: Question, item: Item | undefined, segments: readonly string[], known = true): { priced: Priced | null; old: boolean; again: () => void } {
  const client = useClient();
  const [turn, setTurn] = useState(0);
  const [held, setHeld] = useState<{ key: string; priced: Priced } | null>(null);
  // Texts, so that a list read again with the same content asks nothing again.
  const groups = JSON.stringify(segments);
  const itemId = q.item;
  const mainUnit = item?.unit ?? null;
  const own = item === undefined || hasPrice(item);
  const key = useMemo(() => JSON.stringify([q, groups, mainUnit, own, known, turn]), [q, groups, mainUnit, own, known, turn]);
  useEffect(() => {
    if (itemId === null) return undefined;
    let live = true;
    void (async () => {
      const said = (await client.call('item_unit_list', { workspaceId, itemId, ...(q.at !== null ? { at: q.at } : {}) })).body;
      const list = isErr(said) ? null : (said as unknown as { units?: UnitOf[]; pointers?: { unitSales?: string | null } });
      const units: UnitOf[] = [{ unit: mainUnit ?? '', num: 1, den: 1 }, ...(list?.units ?? [])];
      const unit = q.unit ?? list?.pointers?.unitSales ?? mainUnit;
      const answer: Answer = isErr(said) ? { ok: false, error: said } : !known ? { ok: false, error: GONE } : await askPrice((action, input) => client.call(action, input), workspaceId, { ...q, item: itemId, unit: unit === mainUnit ? null : unit }, units, JSON.parse(groups) as string[], own);
      if (live) setHeld({ key, priced: { answer, units, unit, itemId } });
    })();
    return () => {
      live = false;
    };
    // `key` holds every part of the question.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, key]);
  return { priced: itemId === null ? null : (held?.priced ?? null), old: held?.key !== key, again: useCallback(() => setTurn((n) => n + 1), []) };
}
