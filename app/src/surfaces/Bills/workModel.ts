/**
 * «Nach Arbeit» (US-A17.39): what `list_vendor_bills { worklist: true }` says to do next with each bill. The engine decides
 * the group of a bill, its sum and what it owes in the book's currency. The page adds up only what the engine cannot know: the
 * rows a column filter leaves, and the ticked ones.
 */
import type { VendorBill } from './model';

export const BILL_STEPS = ['post', 'approve', 'pay', 'run', 'held', 'later', 'credit', 'paid', 'void'] as const;
export type BillStep = (typeof BILL_STEPS)[number];

export interface BillWork {
  step: BillStep;
  /** In the book's currency; null for a draft that cannot be priced yet. */
  baseMinor: number | null;
  ownDraft: boolean;
  byAgent: boolean;
  sameNumber: { vendorBillId: string; vendorReference: string | null } | null;
  noOriginal: boolean;
  differsFromOrder: boolean;
}

/** What a supplier owes: an open credit note, or money paid that belongs to no bill (then `paymentId`). */
export interface OpenCredit {
  vendorCreditId: string | null;
  paymentId: string | null;
  vendorName: string | null;
  vendorReference: string | null;
  creditDate: string;
  baseMinor: number;
}

export interface BillsWorklist {
  payWithinDays: number;
  groups: { step: BillStep; count: number; baseMinor: number; unpriced: number }[];
  credits: OpenCredit[];
  /** The open bills less what suppliers owe us. */
  baseOwedMinor: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const int = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const stepOf = (value: unknown): BillStep | null => BILL_STEPS.find((s) => s === value) ?? null;

/** A bill's `work`, or null when it is not there or not readable. */
export function parseWork(value: unknown): BillWork | null {
  if (!isObject(value)) return null;
  const step = stepOf(value.step);
  const baseMinor = value.baseMinor === null ? null : int(value.baseMinor);
  if (step === null || (baseMinor === null && value.baseMinor !== null)) return null;
  const twin = isObject(value.sameNumber) ? text(value.sameNumber.vendorBillId) : null;
  return {
    step,
    baseMinor,
    ownDraft: value.ownDraft === true,
    byAgent: value.byAgent === true,
    sameNumber: twin === null ? null : { vendorBillId: twin, vendorReference: text((value.sameNumber as Record<string, unknown>).vendorReference) },
    noOriginal: value.noOriginal === true,
    differsFromOrder: value.differsFromOrder === true,
  };
}

/** The groups and credits, or null when one figure is missing: no sum is shown over a part. */
export function parseWorklist(value: unknown): BillsWorklist | null {
  if (!isObject(value) || !Array.isArray(value.groups) || !Array.isArray(value.credits)) return null;
  const payWithinDays = int(value.payWithinDays);
  const baseOwedMinor = int(value.baseOwedMinor);
  if (payWithinDays === null || baseOwedMinor === null) return null;
  const groups: BillsWorklist['groups'] = [];
  for (const g of value.groups as unknown[]) {
    if (!isObject(g)) return null;
    const step = stepOf(g.step);
    const [count, baseMinor, unpriced] = [int(g.count), int(g.baseMinor), int(g.unpriced)];
    if (step === null || count === null || baseMinor === null || unpriced === null) return null;
    groups.push({ step, count, baseMinor, unpriced });
  }
  const credits: OpenCredit[] = [];
  for (const c of value.credits as unknown[]) {
    if (!isObject(c)) return null;
    const vendorCreditId = text(c.vendorCreditId);
    const paymentId = text(c.paymentId);
    const creditDate = text(c.creditDate);
    const baseMinor = int(c.baseMinor);
    if ((vendorCreditId === null && paymentId === null) || creditDate === null || baseMinor === null) return null;
    credits.push({ vendorCreditId, paymentId, vendorName: text(c.vendorName), vendorReference: text(c.vendorReference), creditDate, baseMinor });
  }
  return { payWithinDays, groups, credits, baseOwedMinor };
}

/** A row of the list: a bill, or what a supplier owes. */
export type WorkRow = { key: string; step: BillStep; baseMinor: number | null } & ({ bill: VendorBill; work: BillWork; credit: null } | { bill: null; work: null; credit: OpenCredit });

/** The rows in the order a person works them: the earliest due first, what is done with the newest first. */
export function workRows(bills: readonly VendorBill[], credits: readonly OpenCredit[]): WorkRow[] {
  const rows: WorkRow[] = [
    ...bills.flatMap((bill): WorkRow[] => (bill.work == null ? [] : [{ key: bill.id, step: bill.work.step, baseMinor: bill.work.baseMinor, bill, work: bill.work, credit: null }])),
    ...credits.map((credit): WorkRow => ({ key: credit.paymentId === null ? `credit:${credit.vendorCreditId}` : `payment:${credit.paymentId}`, step: 'credit', baseMinor: credit.baseMinor, bill: null, work: null, credit })),
  ];
  // Without a due date it is due at once (OR 75), as the engine's group has it.
  const day = (r: WorkRow) => r.bill?.dueDate ?? '';
  const done = (r: WorkRow) => r.step === 'paid' || r.step === 'void';
  return rows.sort((a, b) => (done(a) && done(b) ? day(b).localeCompare(day(a)) : day(a).localeCompare(day(b))));
}

/** What a group reads as: the engine's own count and sum, unless a head or a chip hides some of its rows (`loaded` counts them all). */
export function groupFigures(step: BillStep, shown: readonly WorkRow[], loaded: number, worklist: BillsWorklist): { count: number; baseMinor: number; unpriced: number } {
  const whole = worklist.groups.find((g) => g.step === step);
  if (whole !== undefined && shown.length === loaded) return whole;
  return {
    count: shown.length,
    baseMinor: shown.reduce((n, r) => n + (r.baseMinor ?? 0), 0),
    unpriced: shown.filter((r) => r.baseMinor === null).length,
  };
}
