/**
 * D344 part 2: what a person deciding on a run has to know beside it, so that nothing is left out silently.
 *  - `notReminded`: the overdue invoices a run would remind now and does not, with why: `dunning.held_back` leaves them
 *    out (US-A16.23), or the letter of the level before is held and never left (US-A16.22, `earlier_letter_waits`);
 *  - `waitingLetters` (US-A16.22): every invoice on a held letter, late or not, with the run of that letter.
 * Both say the way out of a held letter in words. Both keys are absent when there is nothing to say.
 */

import type { WorkspaceContext } from '../context.js';
import type { OpenItem } from '../debtors/index.js';
import { withDueDayAgreedNow } from '../debtors/dueDay.js';
import { resolveContactRef } from '../sales/contact.js';
import { dunningLevelsOf } from './config.js';
import { leavesHeldBackOut, splitHeldBack } from './heldBack.js';
import type { HeldBackWhy } from './heldBack.js';
import { earlierLetterHeld, heldLetterOf } from './heldLetter.js';
import type { HeldLetter } from './heldLetter.js';
import { chaseableItems, dueLevel, highestIssuedLevelDate, issuedLevels } from './issueCheck.js';

interface InvoiceRef {
  documentId: string;
  number: string | null;
  debtorId: string;
  debtorName: string | null;
}

type Waiting = InvoiceRef & Omit<HeldLetter, 'debtorId'>;
type NotReminded = (InvoiceRef & { why: HeldBackWhy }) | (Waiting & { why: 'earlier_letter_waits' });

export interface BesideTheRun {
  notReminded?: NotReminded[];
  waitingLetters?: Waiting[];
}

const refOf = (ctx: WorkspaceContext, i: OpenItem): InvoiceRef => ({
  documentId: i.documentId as string,
  number: i.number,
  debtorId: i.customerId as string,
  debtorName: resolveContactRef(ctx, i.customerId as string)?.name ?? null,
});

const waitingOf = (ctx: WorkspaceContext, items: readonly OpenItem[], held: ReadonlyMap<string, HeldLetter>): Waiting[] =>
  items
    .filter((i) => i.kind === 'document' && held.has(i.documentId as string))
    .map((i) => {
      const { debtorId: _debtor, ...letter } = held.get(i.documentId as string)!;
      return { ...refOf(ctx, i), ...letter };
    });

/** `items` are the open items as of the run's day, `letterDay` that day, `on` the invoices the run holds. */
export function besideTheRun(ctx: WorkspaceContext, items: readonly OpenItem[], letterDay: string, on: ReadonlySet<string> = new Set()): BesideTheRun {
  const held = heldLetterOf(ctx, items);
  if (held.size === 0 && !leavesHeldBackOut(ctx)) return {};
  const levels = dunningLevelsOf(ctx);
  const issued = issuedLevels(ctx);
  const dates = highestIssuedLevelDate(ctx);
  const dueNow = (i: OpenItem): boolean => !on.has(i.documentId as string) && dueLevel(i, issued, dates, letterDay, levels) !== null;
  const { chased, leftOut } = splitHeldBack(ctx, chaseableItems(withDueDayAgreedNow(ctx, items, letterDay)));
  const notReminded: NotReminded[] = [
    ...leftOut.filter(({ item }) => dueNow(item)).map(({ item, why }) => ({ ...refOf(ctx, item), why })),
    ...waitingOf(ctx, chased.filter((i) => earlierLetterHeld(held, issued, i.documentId as string) !== null && dueNow(i)), held).map((w) => ({
      ...w,
      why: 'earlier_letter_waits' as const,
    })),
  ];
  const waitingLetters = waitingOf(ctx, items, held);
  return { ...(notReminded.length > 0 ? { notReminded } : {}), ...(waitingLetters.length > 0 ? { waitingLetters } : {}) };
}

/** The held letters of one issued run, for the view of that run. */
export function waitingLettersOf(ctx: WorkspaceContext, items: readonly OpenItem[], runId: string): Pick<BesideTheRun, 'waitingLetters'> {
  const waitingLetters = waitingOf(ctx, items, new Map([...heldLetterOf(ctx, items)].filter(([, l]) => l.runId === runId)));
  return waitingLetters.length > 0 ? { waitingLetters } : {};
}

/** The invoices a run may remind: without those whose letter of the level before is held and never left. */
export function withoutHeldLetter<T extends OpenItem>(ctx: WorkspaceContext, all: readonly OpenItem[], chased: readonly T[], issued: ReadonlyMap<string, number>): T[] {
  const held = heldLetterOf(ctx, all);
  return chased.filter((i) => earlierLetterHeld(held, issued, i.documentId as string) === null);
}
