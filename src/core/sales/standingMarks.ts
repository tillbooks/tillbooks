/**
 * What stands about the customers of the open items list, beside the list (the column «Stand» of Offene Posten, the
 * owner's pick «In der Tabelle» of 25.12.2026): blocked, paused or ended, over the limit, and who pays for them.
 *
 * READS ONLY, and only what the reader could ask one by one: the state and the limit are `contacts_standing`, over the
 * limit is `contacts_exposure` against it (both on `read_sales`, the right of the list itself); who pays is a fact of the
 * contact (`get_contact`), so it is named only to somebody who may read master data. §H-TENANT on every read under it.
 * A customer with nothing to say gets no row.
 *
 * ALWAYS OF TODAY, also on a list of a past day (`asOf`): a block has no history to read back. `standingAsOf` says the day.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { err } from '../result.js';
import { bookToday } from '../time/day.js';
import type { ListOpenItemsInput, OpenItem } from '../debtors/openItems.js';
import { listOpenItems, openItemsToday } from '../debtors/openItems.js';
import { exposureOf } from './customerExposure.js';
import { readStanding, standingView } from './customerStanding.js';
import { headOfficeView } from './headOffice.js';

export interface StandingMark {
  customerId: string;
  state: 'active' | 'blocked' | 'inactive' | 'paused';
  /** The day the block was set (the book's timestamp), null without a block. */
  blockedAt: string | null;
  pausedTo: string | null;
  activeUntil: string | null;
  creditLimitMinor: number | null;
  /** What they owe and have on order is above the limit. Null when there is a limit and the figure could not be worked out whole. */
  overLimit: boolean | null;
  /** The head office that pays this customer's invoices; null when they pay themselves, or the reader may not read contacts. */
  paidBy: { contactId: string; name: string } | null;
}

/** The marks of these customers, in the order given; a customer with nothing to say is left out. */
export function standingMarksOf(ctx: WorkspaceContext, customerIds: readonly string[]): StandingMark[] {
  const today = bookToday(ctx);
  const mayReadContacts = ctx.capabilities.assert('read_master_data').ok;
  const out: StandingMark[] = [];
  // Collected once for all of them, and only when somebody has a limit: collecting again for each customer is quadratic.
  let open: ReturnType<typeof openItemsToday> | undefined;
  for (const customerId of new Set(customerIds)) {
    const view = standingView(readStanding(ctx, customerId), today) as { state: StandingMark['state']; block: { at: string | null } | null; pausedTo: string | null; activeUntil: string | null; creditLimitMinor: number | null };
    let overLimit: boolean | null = false;
    if (view.creditLimitMinor !== null) {
      const exposure = exposureOf(ctx, customerId, undefined, (open ??= openItemsToday(ctx)));
      overLimit = 'ok' in exposure ? null : exposure.totalMinor > view.creditLimitMinor ? true : exposure.complete ? false : null;
    }
    const head = mayReadContacts ? headOfficeView(ctx, customerId).headOffice : null;
    const paidBy = head !== null && head.pays ? { contactId: head.contactId, name: head.name } : null;
    if (view.state === 'active' && overLimit !== true && paidBy === null) continue;
    out.push({
      customerId,
      state: view.state,
      blockedAt: view.block?.at ?? null,
      pausedTo: view.state === 'paused' ? view.pausedTo : null,
      activeUntil: view.activeUntil,
      creditLimitMinor: view.creditLimitMinor,
      overLimit,
      paidBy,
    });
  }
  return out;
}

/** `list_open_items`, with `standing: true` also what stands about each customer on the list. */
export function listOpenItemsWithStanding(ctx: WorkspaceContext, input: ListOpenItemsInput & { standing?: boolean }): Result {
  const { standing, ...rest } = input;
  if (standing !== undefined && typeof standing !== 'boolean') return err('invalid_input', { field: 'standing' });
  const list = listOpenItems(ctx, rest);
  if (!list.ok || standing !== true) return list;
  const customers = (list.items as OpenItem[]).flatMap((i) => (i.customerId === null ? [] : [i.customerId]));
  return { ...list, standing: standingMarksOf(ctx, customers), standingAsOf: bookToday(ctx) };
}
