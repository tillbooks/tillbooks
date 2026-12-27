/**
 * A18 US-A18.22: what is due to suppliers by a day, said whole. ONE pure function over the rows of `list_payable`,
 * read by the engine (the verb's `due`) and by the Studio (the same rows, for the date and the filter on the page), so
 * a person and an agent see one figure. No I/O and no imports: the Studio bundles this file.
 *
 *  - Every currency is a group of its own, the book's first. Nothing is ever added across currencies.
 *  - `ready` is what a run takes; `left` is what it refuses, by the run's own code (`billRunRefusal`), or
 *    `other_currency` under `creditor_payments.due_currencies = base`. `ready` plus `left` is the group's total.
 *  - Beside the total, never in it: `notBooked` (drafts, no debt in the books yet) and `undated` (due by no date).
 */

/** Why a due draft is not payable: it waits for a second person, was sent back, or is only not booked yet. */
export const NOT_BOOKED_REASONS = ['not_approved', 'approval_rejected', 'draft'] as const;
export type NotBookedReason = (typeof NOT_BOOKED_REASONS)[number];

/** The values of `creditor_payments.due_currencies`: what the proposal offers to pay. */
export const DUE_CURRENCIES = ['all', 'base'] as const;
export type DueCurrencies = (typeof DUE_CURRENCIES)[number];

export interface DueRow {
  billId: string;
  currency: string;
  amountMinor: number;
  dueDate: string | null;
  /** The code a payment run refuses this bill with, whatever else it holds; null when it takes it. */
  runRefusal: string | null;
  /** Set on a draft only. */
  notBooked?: NotBookedReason;
}

export interface DuePart {
  count: number;
  totalMinor: number;
  /** The oldest due date first. */
  billIds: string[];
}

export interface DueCause extends DuePart {
  reason: string;
}

export interface DueCurrency extends DuePart {
  currency: string;
  ready: DuePart;
  left: DueCause[];
  notBooked: DueCause[];
  undated: DuePart;
}

export interface PaymentDue {
  by: string;
  currencies: DueCurrency[];
}

const none = (): DuePart => ({ count: 0, totalMinor: 0, billIds: [] });

function add(part: DuePart, row: DueRow): void {
  part.count += 1;
  part.totalMinor += row.amountMinor;
  part.billIds.push(row.billId);
}

function addCause(causes: DueCause[], reason: string, row: DueRow): void {
  let cause = causes.find((c) => c.reason === reason);
  if (cause === undefined) {
    cause = { reason, ...none() };
    causes.push(cause);
  }
  add(cause, row);
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function paymentDue(
  rows: readonly DueRow[],
  options: { by: string; baseCurrency: string; currencies: DueCurrencies },
): PaymentDue {
  const { by, baseCurrency } = options;
  const groups = new Map<string, DueCurrency>();
  const groupOf = (currency: string): DueCurrency => {
    let group = groups.get(currency);
    if (group === undefined) {
      group = { currency, ...none(), ready: none(), left: [], notBooked: [], undated: none() };
      groups.set(currency, group);
    }
    return group;
  };
  const sorted = [...rows].sort((a, b) => byText(a.dueDate ?? '', b.dueDate ?? ''));
  for (const row of sorted) {
    if (row.dueDate !== null && row.dueDate > by) continue;
    if (row.notBooked !== undefined) {
      if (row.dueDate !== null) addCause(groupOf(row.currency).notBooked, row.notBooked, row);
      continue;
    }
    const group = groupOf(row.currency);
    if (row.dueDate === null) {
      add(group.undated, row);
      continue;
    }
    add(group, row);
    const refusal = row.runRefusal ?? (options.currencies === 'base' && row.currency !== baseCurrency ? 'other_currency' : null);
    if (refusal === null) add(group.ready, row);
    else addCause(group.left, refusal, row);
  }
  const place = (reason: string): number => (NOT_BOOKED_REASONS as readonly string[]).indexOf(reason);
  for (const group of groups.values()) {
    group.left.sort((a, b) => byText(a.reason, b.reason));
    group.notBooked.sort((a, b) => place(a.reason) - place(b.reason));
  }
  return {
    by,
    currencies: [...groups.values()].sort((a, b) =>
      a.currency === baseCurrency ? -1 : b.currency === baseCurrency ? 1 : byText(a.currency, b.currency),
    ),
  };
}
