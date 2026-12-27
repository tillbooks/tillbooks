/**
 * D344 part 2 (US-A16.23) in the reminder run: `dunning.held_back`.
 *
 * `demand` (default): an invoice is reminded with everything open, as before. `leave_out`: it is left out while nothing
 * but the held back part is open. An invoice with more open is reminded for ALL of it: a letter that asked for less
 * would no longer agree with its payment part and the open item. An amount ended as accepted still counts until a credit
 * note or a write-off has taken it off: the company let it go, so nobody is reminded of it with a fee. Like the due day,
 * this asks what is known NOW, also for a run dated in the past: the letter goes out now. `knownOn` is for a letter
 * that left on an earlier day (`mark_dunning_letter_posted`).
 */

import type { WorkspaceContext } from '../context.js';
import type { OpenItem } from '../debtors/index.js';
import { acceptedNotBooked, heldBackByInvoice, openOnInvoice } from '../debtors/heldBackRead.js';
import { getSetting } from '../settings/settings.js';

export type HeldBackWhy = 'held_back' | 'accepted_not_booked';

export const leavesHeldBackOut = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'dunning.held_back') === 'leave_out';

/** `items` are chaseable invoices; the ones only the held back part is open on are returned apart, each with why. */
export function splitHeldBack<T extends OpenItem>(
  ctx: WorkspaceContext,
  items: readonly T[],
  knownOn?: string,
): { chased: T[]; leftOut: { item: T; why: HeldBackWhy }[] } {
  if (!leavesHeldBackOut(ctx)) return { chased: [...items], leftOut: [] };
  const held = heldBackByInvoice(ctx, knownOn);
  const openById = new Map(items.map((i) => [i.documentId as string, openOnInvoice(i)]));
  const accepted = acceptedNotBooked(ctx, (id) => openById.get(id) ?? 0, knownOn);
  const chased: T[] = [];
  const leftOut: { item: T; why: HeldBackWhy }[] = [];
  for (const item of items) {
    const id = item.documentId as string;
    const open = openOnInvoice(item);
    const waiting = held.get(id) ?? 0;
    if (waiting >= open) leftOut.push({ item, why: 'held_back' });
    else if (waiting + (accepted.get(id) ?? 0) >= open) leftOut.push({ item, why: 'accepted_not_booked' });
    else chased.push(item);
  }
  return { chased, leftOut };
}
