import { useCallback } from 'react';

import { bookToday } from '../../../../lib/bookDay';
import type { End, Say, Writes } from '../../../../lib/desk';
import { useT } from '../../../../i18n';
import { useItemRoom } from '../parts/ItemRoom';
import { lost, refused, useCall } from '../parts/useCall';
import type { Bin } from './model';
import { useLookAgain } from './useLager';

type Body = Record<string, unknown>;

/** One booking on the goods at one place. */
export interface Booking {
  verb: 'inventory_transfer' | 'inventory_adjust';
  /** The input of the verb without its key. */
  input: Body;
  key: string;
  /** Says what was booked, with its way back, from the engine's answer. */
  say: (body: Body) => Say;
}
/** The last booking whose answer was lost, kept at the item's desk. `over`: the ledger said that it never arrived. */
interface Open {
  booking: Booking;
  question: string;
  over: boolean;
}
const OPEN = 'booking';

/** The key the ledger keeps with the movement of a booking (`stock/movements.ts`, `inventory/adjust.ts`). */
const markOf = (b: Booking): string => (b.verb === 'inventory_adjust' ? `adj:${b.key}` : b.key);
/** One question: what is booked, and against which stock the person saw. */
const asks = (b: Booking, seen: number): string => JSON.stringify([b.verb, b.input, seen]);

const PAGE = 500;
const UNSURE: End = { refused: { ok: false, error: 'unsure' } };

/**
 * THE ONE WAY GOODS ARE BOOKED FROM THIS PAGE (Umlagern, Korrigieren), as an act of the desk. A page can be older than the
 * shelf and an answer can get lost, so nothing here is taken for granted:
 *   1. an earlier try without an answer is settled first, whatever is asked now and in whatever form: when it was booked after
 *      all, that is said and nothing new goes out, and a form that asks something else stays open;
 *   2. what lies there is read again, and only the figure the person saw is booked against;
 *   3. the booking goes out once. Without an answer the ledger is asked whether it holds it, by its key: when it does, the
 *      same question answers what was booked (a replay books nothing); when it does not, nothing was booked and it says so.
 *      Asked again, it goes out under the same key, so a request that arrives late after all books nothing twice.
 */
export function useBook(itemId: string, bin: Bin): (with_: Writes, booking: Booking) => Promise<End> {
  const t = useT();
  const call = useCall();
  const { desk } = useItemRoom();
  const lookAgain = useLookAgain(itemId);

  const inLedger = useCallback(
    async (b: Booking): Promise<boolean | null> => {
      const mark = markOf(b);
      for (let offset = 0; ; offset += PAGE) {
        const res = await call('inventory_movement_list', { itemId, fromDate: b.input.effectiveDate, limit: PAGE, offset });
        if (refused(res)) return null;
        const items = (res.items as { idempotencyKey?: string }[] | undefined) ?? [];
        if (items.some((m) => m.idempotencyKey === mark)) return true;
        if (items.length < PAGE) return false;
      }
    },
    [call, itemId],
  );

  const settle = useCallback(
    async ({ write }: Writes, { booking: b, question }: Open): Promise<'not_booked' | End> => {
      const there = await inLedger(b);
      if (there === null) return UNSURE;
      if (!there) {
        desk.open.set(OPEN, { booking: b, question, over: true } satisfies Open);
        return 'not_booked';
      }
      const body = await write(b.verb, { ...b.input, idempotencyKey: b.key });
      if (lost(body)) return UNSURE;
      desk.open.delete(OPEN);
      return refused(body) ? { refused: body } : { done: b.say(body) };
    },
    [desk, inLedger],
  );

  return useCallback(
    async (with_, asked) => {
      const open = desk.open.get(OPEN) as Open | undefined;
      const question = asks(asked, bin.qty);
      const same = open !== undefined && open.question === question;
      // A question of its own asks again even when the ledger had said no: the older one may have come in since.
      if (open !== undefined && (!open.over || !same)) {
        const before = await settle(with_, open);
        if (before !== 'not_booked') return 'done' in before && !same ? { ...before, stays: true, left: t('itemLager.count.notBooked') } : before;
      }
      const b = same ? { ...asked, key: open.booking.key } : asked;
      const now = await lookAgain(bin);
      if (now === null) return { refused: { ok: false, error: 'not_read' } };
      if (now === 'gone') return { done: { text: t('itemLager.errors.gone', { place: bin.location }), bad: true } };
      if (now !== bin.qty) return { refused: { ok: false, error: 'stock_changed', now } };
      const body = await with_.write(b.verb, { ...b.input, idempotencyKey: b.key });
      if (lost(body)) {
        const lostOne: Open = { booking: b, question, over: false };
        desk.open.set(OPEN, lostOne);
        const after = await settle(with_, lostOne);
        return after === 'not_booked' ? { refused: { ok: false, error: 'not_booked' } } : after;
      }
      if (refused(body)) return { refused: body };
      desk.open.delete(OPEN);
      return { done: b.say(body) };
    },
    [bin, desk, lookAgain, settle, t],
  );
}

/** Everything of the item that a booking here names. */
export const goodsOf = (itemId: string, bin: Bin): Body => ({
  itemId,
  ...(bin.lotId === null ? {} : { lotId: bin.lotId }),
  ...(bin.serialId === null ? {} : { serialId: bin.serialId }),
  effectiveDate: bookToday(),
});
