/**
 * The work list of the open items (D233, the owner's pick «Arbeitsliste»): what to do next, per customer.
 *
 * ONE READ FOR BOTH FACES. `list_open_items { worklist: true }` answers it beside the rows it is built from, so the
 * Studio adds nothing up and an agent asked "whom do I chase today?" sees the same groups in the same order.
 *
 * IT IS A PARTITION OF THE OP-LISTE, never a second derivation: every open item is in exactly one group, and the
 * groups' `baseOpenMinor` add up to `baseTotalOpenMinor` (asserted in `test/debtors/worklist.test.mjs`). A credit note
 * whose invoice is still open is counted into that invoice, because the pair is one claim (A13, D68).
 *
 * THE WHOLE CUSTOMER STANDS IN ONE GROUP (the owner's pick of 22.12.2026), the first of these that applies:
 *
 *  - `run`      a proposed Mahnlauf names one of their late invoices; one group per run.
 *  - `reminded` late, and a Mahnung went out for at least one of these invoices.
 *  - `overdue`  late, and no Mahnung went out yet.
 *  - `credit`   nothing late, and money of theirs lies with us: a parked payment, or a credit note with no open invoice.
 *  - `upcoming` nothing due.
 *
 * A row therefore speaks of one subject: its days, its level and its sum are the customer's. What the drafted run itself
 * claims is on the row (`run`) and on the group (`runBaseMinor`), so a Mahnlauf's own sum is never read off the group's.
 */

import type { WorkspaceContext } from '../context.js';
import { dunningLevelsOf } from '../dunning/config.js';
import { nextReminder } from '../dunning/nextLevel.js';
import { dayInZone, workZone } from '../time/day.js';
import type { OpenItem } from './openItems.js';

/** Whose claims belong together. Without a contact, an invoice and its own credit notes. */
export const partyOf = (i: Pick<OpenItem, 'customerId' | 'creditedDocumentId' | 'documentId' | 'paymentId'>): string => i.customerId ?? `none:${i.creditedDocumentId ?? i.documentId ?? i.paymentId ?? ''}`;

export const WORKLIST_STEPS = ['run', 'reminded', 'overdue', 'credit', 'upcoming'] as const;
export type WorklistStep = (typeof WORKLIST_STEPS)[number];

/** Where an invoice stands with its reminder letters. */
export interface ReminderState {
  /** The highest letter issued, 0 while none was, and the day it was issued. */
  level: number;
  on: string | null;
  /** The level a drafted Mahnlauf holds it for, or null. */
  drafted: number | null;
  /** The next letter and the first day it may go out; null when it is not late, or after the last level. */
  next: { level: number; from: string } | null;
}

/** One claim of a customer's row: a row of `items`, with its open credit notes already taken off. */
export interface WorklistClaim {
  documentId: string | null;
  paymentId: string | null;
  number: string | null;
  dueDate: string | null;
  daysOverdue: number;
  currency: string;
  /** What is still to be paid: the item's open amount less its open credit notes. */
  dueMinor: number;
  baseDueMinor: number;
  /** The drafted Mahnlauf that names this invoice, or null. */
  runId: string | null;
  /** Null for a credit. */
  reminder: ReminderState | null;
}

export interface WorklistCustomer {
  customerId: string | null;
  customerName: string | null;
  claims: WorklistClaim[];
  /** What their invoices ask for, per currency. A credit is never taken off here: it stands apart in `credits`. */
  dueByCurrency: { currency: string; amountMinor: number }[];
  /**
   * What stands against it, per currency: credit notes no open invoice uses and receipts without an invoice, in full. A
   * payment out that is not matched yet counts against it, so an amount may be negative. Empty for nearly every customer.
   */
  credits: { currency: string; amountMinor: number }[];
  /** Of the credits: received and not assigned, everything booked (`record_payment { seenOpen: seenUnassignedMinor }`). */
  unassigned: { currency: string; amountMinor: number }[];
  /** `dueByCurrency` less `credits`, in the book's currency: the ledger's figure. */
  baseOpenMinor: number;
  /** Of the invoices longest late; 0 while none is. A credit note is never late. */
  daysOverdue: number;
  /** The earliest due date of the invoices still to be paid, null when there is none. */
  dueDate: string | null;
  dunningLevel: number;
  /**
   * What the row says about reminders: of the invoices in the drafted run the one with the highest level, else of the
   * reminded ones the highest (the oldest of them), else the invoice longest late. Null when nothing is late.
   */
  reminder: ReminderState | null;
  /** The newest issued Mahnlauf that sent this customer a letter on one of the claims (`get_dunning_pdf`), or null. */
  letterRunId: string | null;
  /** Only in a `run` group: what the drafted run claims from this customer. */
  run: { invoices: number; baseMinor: number; daysOverdue: number } | null;
}

export interface WorklistGroup {
  step: WorklistStep;
  /** Only on `run`. */
  runId: string | null;
  runDate: string | null;
  customers: WorklistCustomer[];
  baseOpenMinor: number;
  /** Only on `run`: what the drafted run claims, over its customers; null elsewhere. */
  runBaseMinor: number | null;
}

interface RunItemRow {
  run_id: string;
  run_date: string;
  status: string;
  issued_at: string | null;
  document_id: string;
  level: number;
}

const isInvoice = (i: OpenItem) => i.kind === 'document' && i.direction === 'incoming';

/** A row of the list with its open credit notes taken off: the pair is one claim (A13, D68). */
export interface PairedClaim {
  item: OpenItem;
  /** What is still to be paid, in the document's currency: the open amount less its open credit notes. */
  dueMinor: number;
  /** The same in the book's currency, from booked amounts only: no rate is applied and no row is split. */
  baseDueMinor: number;
}

/**
 * THE ONE PAIRING of an invoice with its credit notes, for the work list and for the aging report's `claims`.
 *
 * A partition of `items`: a credit note whose invoice has a row is counted into that invoice, whole; every other row is
 * a claim of its own. A pair its credit covers to the Rappen in both currencies is nobody's work and adds nothing to
 * any sum, so the claims' `baseDueMinor` add up to the items' `baseOpenMinor`.
 */
export function claimsOf(items: readonly OpenItem[]): PairedClaim[] {
  const openInvoices = new Set(items.filter(isInvoice).map((i) => i.documentId));
  const creditBase = new Map<string, number>();
  const rest: OpenItem[] = [];
  for (const item of items) {
    const invoice = item.creditedDocumentId;
    if (invoice !== null && openInvoices.has(invoice)) creditBase.set(invoice, (creditBase.get(invoice) ?? 0) + item.baseOpenMinor);
    else rest.push(item);
  }
  const claims: PairedClaim[] = [];
  for (const item of rest) {
    const dueMinor = item.openMinor - item.creditedOpenMinor;
    const baseDueMinor = item.baseOpenMinor + (isInvoice(item) ? (creditBase.get(item.documentId as string) ?? 0) : 0);
    if (dueMinor === 0 && baseDueMinor === 0) continue;
    claims.push({ item, dueMinor, baseDueMinor });
  }
  return claims;
}

/** What a claim is, decided in its own currency and never by its sign in francs. */
export type ClaimClass = 'owed' | 'against' | 'paid_out' | 'rounding';
export const classOfClaim = (c: PairedClaim): ClaimClass =>
  c.dueMinor < 0 ? 'against' : c.dueMinor === 0 ? 'rounding' : isInvoice(c.item) ? 'owed' : 'paid_out';
/** Nothing of the invoice itself is left, only a booked reminder fee (A15's `principalOf`). */
export const feeOnlyClaim = (c: PairedClaim): boolean => c.dueMinor - c.item.dunningFeeMinor <= 0;

export interface ClaimSum {
  count: number;
  baseMinor: number;
  /** Of them, the claims that are only a reminder fee, and their sum. */
  feeOnlyCount: number;
  feeOnlyBaseMinor: number;
}

/**
 * What customers still owe after their own credit notes, on one day, in the book's currency (the agent's answers).
 *
 * Every claim of `claimsOf` is in exactly one of the six sums, so they add up to the items' open total to the Rappen:
 * `overdue + dueOnDay + notDue + against + paidOut + rounding = baseTotalOpenMinor`.
 */
export interface ClaimTotals {
  overdue: ClaimSum & {
    /** The claim longest late; on a tie the first in the list's own order (due date, then number). */
    oldest: { number: string | null; documentId: string | null; daysOverdue: number; baseMinor: number; feeOnly: boolean } | null;
    /** The list's gross overdue figure (D211) less `baseMinor`: what linked credit notes take off it. */
    creditedBaseMinor: number;
  };
  dueOnDay: ClaimSum;
  notDue: ClaimSum;
  /** Credit notes no open invoice uses, receipts without an invoice, a pair whose credits exceed the invoice (whole). */
  againstBaseMinor: number;
  /** Payments out that are not matched yet. */
  paidOutBaseMinor: number;
  /** Pairs equal in their own currency and apart in the book's. */
  roundingBaseMinor: number;
}

export function claimTotalsOf(items: readonly OpenItem[], asOf: string): ClaimTotals {
  const sum = (): ClaimSum => ({ count: 0, baseMinor: 0, feeOnlyCount: 0, feeOnlyBaseMinor: 0 });
  const totals: ClaimTotals = { overdue: { ...sum(), oldest: null, creditedBaseMinor: 0 }, dueOnDay: sum(), notDue: sum(), againstBaseMinor: 0, paidOutBaseMinor: 0, roundingBaseMinor: 0 };
  for (const claim of claimsOf(items)) {
    const kind = classOfClaim(claim);
    if (kind === 'against') totals.againstBaseMinor += claim.baseDueMinor;
    else if (kind === 'paid_out') totals.paidOutBaseMinor += claim.baseDueMinor;
    else if (kind === 'rounding') totals.roundingBaseMinor += claim.baseDueMinor;
    else {
      const into = claim.item.overdue ? totals.overdue : claim.item.dueDate === asOf ? totals.dueOnDay : totals.notDue;
      const feeOnly = feeOnlyClaim(claim);
      into.count += 1;
      into.baseMinor += claim.baseDueMinor;
      if (feeOnly) {
        into.feeOnlyCount += 1;
        into.feeOnlyBaseMinor += claim.baseDueMinor;
      }
      if (claim.item.overdue && (totals.overdue.oldest === null || claim.item.daysOverdue > totals.overdue.oldest.daysOverdue)) {
        totals.overdue.oldest = { number: claim.item.number, documentId: claim.item.documentId, daysOverdue: claim.item.daysOverdue, baseMinor: claim.baseDueMinor, feeOnly };
      }
    }
  }
  totals.overdue.creditedBaseMinor = items.filter((i) => i.overdue).reduce((n, i) => n + i.baseOpenMinor, 0) - totals.overdue.baseMinor;
  return totals;
}

export function worklistOf(ctx: WorkspaceContext, asOf: string, items: readonly OpenItem[], unassigned: ReadonlyMap<string, ReadonlyMap<string, number>>): WorklistGroup[] {
  // §H-TENANT on both sides of the join. Newest run last, so a later row wins below.
  const runItems = ctx.store.db
    .prepare(
      `SELECT r.id AS run_id, r.run_date, r.status, r.issued_at, i.document_id, i.level
         FROM dunning_run r
         JOIN dunning_item i ON i.run_id = r.id AND i.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.run_date <= ? AND (i.taken_back_on IS NULL OR i.taken_back_on > ?)
        ORDER BY r.run_date, r.id`,
    )
    .all(ctx.workspaceId, asOf, asOf) as RunItemRow[];
  const proposedFor = new Map<string, RunItemRow>();
  const letterFor = new Map<string, RunItemRow>();
  // The letter that set the level, which the spacing of the next one counts from (`highestIssuedLevelDate`, `../dunning/run.ts`).
  const levelSetBy = new Map<string, RunItemRow>();
  for (const row of runItems) {
    (row.status === 'proposed' ? proposedFor : letterFor).set(row.document_id, row);
    if (row.status !== 'proposed' && row.level > (levelSetBy.get(row.document_id)?.level ?? 0)) levelSetBy.set(row.document_id, row);
  }
  const levels = dunningLevelsOf(ctx);
  const zone = workZone(ctx);

  interface Claimed {
    item: OpenItem;
    claim: WorklistClaim;
    run: RunItemRow | null;
  }
  const claimed: Claimed[] = [];
  for (const { item, dueMinor, baseDueMinor } of claimsOf(items)) {
    const claim: WorklistClaim = {
      documentId: item.documentId,
      paymentId: item.paymentId,
      number: item.number,
      dueDate: item.dueDate,
      daysOverdue: item.daysOverdue,
      currency: item.currency,
      dueMinor,
      baseDueMinor,
      runId: null,
      reminder: null,
    };
    const run = isInvoice(item) && item.overdue && claim.dueMinor > 0 ? (proposedFor.get(item.documentId as string) ?? null) : null;
    claim.runId = run?.run_id ?? null;
    if (isInvoice(item)) {
      const issued = levelSetBy.get(item.documentId as string);
      const on = issued === undefined || issued.issued_at === null ? null : dayInZone(zone, issued.issued_at);
      // A letter names an unpaid invoice: what is left of a paid one is a booked fee, and no letter chases that.
      const chased = item.overdue && claim.dueMinor - item.dunningFeeMinor > 0;
      claim.reminder = { level: item.dunningLevel, on, drafted: run?.level ?? null, next: chased ? nextReminder(levels, item.dunningLevel, item.dueDate, on) : null };
    }
    claimed.push({ item, claim, run });
  }

  const late = (c: Claimed) => c.item.overdue && c.claim.dueMinor > 0;
  // A parked payment out (a refund not matched yet) reads positive and is still a thing to assign, not a debt.
  const credit = (c: Claimed) => c.claim.dueMinor < 0 || c.item.kind === 'on_account';
  const customerKeyOf = (c: Claimed) => c.item.customerId ?? `none:${c.item.documentId ?? c.item.paymentId ?? ''}`;
  const byCustomer = new Map<string, Claimed[]>();
  for (const c of claimed) byCustomer.set(customerKeyOf(c), [...(byCustomer.get(customerKeyOf(c)) ?? []), c]);
  // Two drafted runs may name one customer; the newer one holds them (`runItems` is in that order).
  const placeOf = (own: readonly Claimed[]): { step: WorklistStep; run: RunItemRow | null } => {
    let run: RunItemRow | null = null;
    for (const c of own) if (c.run !== null && (run === null || newerRun(run.run_id, c.run, runItems) === c.run.run_id)) run = c.run;
    if (run !== null) return { step: 'run', run };
    if (own.some((c) => late(c) && c.item.dunningLevel > 0)) return { step: 'reminded', run };
    if (own.some(late)) return { step: 'overdue', run };
    return { step: own.some(credit) ? 'credit' : 'upcoming', run };
  };
  const places = new Map([...byCustomer].map(([key, own]) => [key, placeOf(own)]));

  const groups = new Map<string, WorklistGroup & { rows: Map<string, WorklistCustomer> }>();
  for (const c of claimed) {
    const customerKey = customerKeyOf(c);
    const { step, run } = places.get(customerKey) as { step: WorklistStep; run: RunItemRow | null };
    const groupKey = run === null ? step : `run:${run.run_id}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = { step, runId: run?.run_id ?? null, runDate: run?.run_date ?? null, customers: [], baseOpenMinor: 0, runBaseMinor: run === null ? null : 0, rows: new Map() };
      groups.set(groupKey, group);
    }
    let row = group.rows.get(customerKey);
    if (row === undefined) {
      row = { customerId: c.item.customerId, customerName: c.item.customerName, claims: [], dueByCurrency: [], credits: [], unassigned: [...(unassigned.get(partyOf(c.item)) ?? [])].map(([currency, amountMinor]) => ({ currency, amountMinor })), baseOpenMinor: 0, daysOverdue: 0, dueDate: null, dunningLevel: 0, reminder: null, letterRunId: null, run: run === null ? null : { invoices: 0, baseMinor: 0, daysOverdue: 0 } };
      group.rows.set(customerKey, row);
    }
    row.claims.push(c.claim);
    row.reminder = louder(row.reminder, c.claim.reminder);
    const against = credit(c);
    const sums = against ? row.credits : row.dueByCurrency;
    const amountMinor = against ? 0 - c.claim.dueMinor : c.claim.dueMinor;
    const sum = sums.find((s) => s.currency === c.claim.currency);
    if (sum === undefined) sums.push({ currency: c.claim.currency, amountMinor });
    else sum.amountMinor += amountMinor;
    row.baseOpenMinor += c.claim.baseDueMinor;
    if (late(c)) row.daysOverdue = Math.max(row.daysOverdue, c.item.daysOverdue);
    row.dunningLevel = Math.max(row.dunningLevel, c.item.dunningLevel);
    if (!against && c.item.dueDate !== null && (row.dueDate === null || c.item.dueDate < row.dueDate)) row.dueDate = c.item.dueDate;
    const letter = c.item.documentId === null ? undefined : letterFor.get(c.item.documentId);
    if (letter !== undefined && c.item.dunningLevel > 0) row.letterRunId = newerRun(row.letterRunId, letter, runItems);
    group.baseOpenMinor += c.claim.baseDueMinor;
    if (row.run !== null && c.claim.runId === group.runId) {
      row.run.invoices += 1;
      row.run.baseMinor += c.claim.baseDueMinor;
      row.run.daysOverdue = Math.max(row.run.daysOverdue, c.item.daysOverdue);
      group.runBaseMinor = (group.runBaseMinor ?? 0) + c.claim.baseDueMinor;
    }
  }

  // Longest late first; what is not due yet by its day; the rest by amount. Ties by name, so the order never flickers.
  const byName = (a: WorklistCustomer, b: WorklistCustomer) => (a.customerName ?? '').localeCompare(b.customerName ?? '', 'de-CH');
  const order = (step: WorklistStep) => (a: WorklistCustomer, b: WorklistCustomer): number => {
    if (step === 'upcoming') return (a.dueDate ?? '9999-12-31').localeCompare(b.dueDate ?? '9999-12-31') || byName(a, b);
    if (step === 'credit') return a.baseOpenMinor - b.baseOpenMinor || byName(a, b);
    return b.daysOverdue - a.daysOverdue || b.baseOpenMinor - a.baseOpenMinor || byName(a, b);
  };
  return [...groups.values()]
    .sort((a, b) => WORKLIST_STEPS.indexOf(a.step) - WORKLIST_STEPS.indexOf(b.step) || (a.runDate ?? '').localeCompare(b.runDate ?? ''))
    .map(({ rows, ...group }) => ({ ...group, customers: [...rows.values()].map((c) => ({ ...c, credits: c.credits.filter((x) => x.amountMinor !== 0) })).sort(order(group.step)) }));
}

/** The later of two issued runs, by their order in `runItems` (date, then id). */
function newerRun(current: string | null, next: RunItemRow, runItems: readonly RunItemRow[]): string {
  if (current === null) return next.run_id;
  return runItems.findIndex((r) => r.run_id === next.run_id) > runItems.findIndex((r) => r.run_id === current) ? next.run_id : current;
}

/** The one of two invoices a customer's row speaks of; `items` come oldest due first, so a tie keeps the older. */
function louder(current: ReminderState | null, next: ReminderState | null): ReminderState | null {
  if (next === null || (next.drafted === null && next.level === 0 && next.next === null)) return current;
  if (current === null) return next;
  if ((next.drafted ?? 0) !== (current.drafted ?? 0)) return (next.drafted ?? 0) > (current.drafted ?? 0) ? next : current;
  return next.level > current.level ? next : current;
}
