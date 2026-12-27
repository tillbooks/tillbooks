/**
 * WHAT A BILL'S ROW SAYS AND OFFERS (the owner's picks of 26.12.2026): the one state an opened bill stands in, and the
 * entries behind the three dots of its row. Pure words over the engine's own facts, so the list, the menu and the opened
 * row can never disagree about them.
 */
import type { VendorBill } from './model';

/** `held` covers the bill's own hold, papers the supplier owes and a hold on the supplier. */
export type BillState = 'draft' | 'void' | 'held' | 'run' | 'open';

export const ownHold = (bill: VendorBill): boolean => bill.holdReason != null && bill.holdReason !== '' && bill.heldByPapers !== true;

export function billState(bill: VendorBill): BillState {
  if (bill.status === 'draft') return 'draft';
  if (bill.status === 'void') return 'void';
  if ((bill.liveBatchId ?? null) !== null) return 'run';
  if (ownHold(bill) || bill.heldByPapers === true || (bill.vendorHoldReason !== undefined && bill.openMinor > 0)) return 'held';
  return 'open';
}

/** Thrown away before it was ever booked. A bill carried forward has no entry either, but written off it was a real debt. */
export const isDiscarded = (bill: VendorBill): boolean => bill.status === 'void' && bill.entryId === null && bill.reversalEntryId === null && bill.origin !== 'migrated';

/** What holds the bill, whole: who, why, since when, the papers owed, the supplier's own hold. Null while nothing does. */
export function holdStamp(bill: VendorBill): string | null {
  const own = bill.holdReason != null && bill.holdReason !== '';
  if (!own && bill.heldByPapers !== true && bill.vendorHoldReason === undefined) return null;
  return JSON.stringify([bill.holdReason ?? null, bill.holdReasonGiven === false, bill.heldBy ?? null, bill.heldAt ?? null, bill.heldByPapers === true, (bill.papersOwed ?? []).map((p) => [p.name, p.validUntil]), bill.vendorHoldReason ?? null]);
}

export type RowAct = 'edit' | 'payover' | 'hold' | 'due' | 'parts' | 'fix' | 'credit' | 'discard' | 'run';

export interface RowActItem {
  act: RowAct;
  /** The key of its words. */
  label: string;
  /** The key of why it is off now; absent: it works. */
  cause?: string;
}

/** What the book allows: `bills.correct_booked`, `bills.due_change`, `bills.parts`. False while unread. */
export interface BookRules {
  correct: boolean;
  due: boolean;
  parts: boolean;
}

export interface RowRights {
  canPost: boolean;
  canPay: boolean;
}

const NO_POST = 'bills.lines.noRightPost';
const NO_PAY = 'bills.lines.noRightSetOff';
const SETTLED = 'bills.lines.nothingOpen';

/**
 * The entries in their drawn order. One the state rules out is absent; one that only waits (paid, no right) stays in its
 * place, off, with its cause. An entry a setting switches off is absent until the company switches it on.
 */
export function rowActs(bill: VendorBill, rights: RowRights, rules: BookRules): RowActItem[] {
  const state = billState(bill);
  const settled = bill.openMinor <= 0;
  const item = (act: RowAct, label: string, right: 'post' | 'pay' | null, cause?: string): RowActItem => {
    const why = right === 'post' && !rights.canPost ? NO_POST : right === 'pay' && !rights.canPay ? NO_PAY : cause;
    return { act, label, ...(why === undefined ? {} : { cause: why }) };
  };
  if (state === 'void') return [];
  const edit = item('edit', 'bills.act.edit', 'post');
  if (state === 'draft') return [edit, item('discard', 'bills.act.discard', 'post')];
  if (state === 'run') return [edit, item('run', 'bills.act.run', null)];

  const held = state === 'held';
  // Held: what brings the payment line back comes first.
  const out: RowActItem[] = held && !settled ? [item('payover', 'bills.lines.payOver', 'pay'), edit] : [edit];
  if (!held) out.push(item('hold', 'bills.panel.hold', 'pay', settled ? SETTLED : undefined));
  if (bill.dueChange !== undefined || (rules.due && settled)) out.push(item('due', 'bills.panel.changeDue', 'post', settled ? SETTLED : undefined));
  const inParts = (bill.parts ?? []).length > 0;
  if (!held && (bill.partsChange === true || (rules.parts && settled))) out.push(item('parts', inParts ? 'bills.parts.change' : 'bills.parts.title', 'post', settled ? SETTLED : undefined));
  if (!held && (bill.canCorrect === true || (rules.correct && bill.paidMinor > 0))) out.push(item('fix', 'bills.panel.correct', 'post', bill.paidMinor > 0 ? 'bills.act.fixPaid' : undefined));
  out.push(item('credit', 'bills.credit.fromBill', 'post'));
  return out;
}

/** The payment run a bill stands in, as `list_payment_batches` answers it. */
export interface BillRun {
  id: string;
  status: string;
  /** The day this bill is paid on. */
  date: string;
  amountMinor: number;
  currency: string;
  createdBy: string | null;
}

/** The live runs, by the bill in them. */
export function parseRuns(body: unknown): Map<string, BillRun> {
  const out = new Map<string, BillRun>();
  const batches = (body as { batches?: unknown }).batches;
  for (const raw of Array.isArray(batches) ? (batches as Record<string, unknown>[]) : []) {
    if (raw.status !== 'draft' && raw.status !== 'generated') continue;
    for (const item of Array.isArray(raw.items) ? (raw.items as Record<string, unknown>[]) : []) {
      const date = typeof item.executionDate === 'string' ? item.executionDate : raw.executionDate;
      if (typeof raw.id !== 'string' || typeof item.vendorBillId !== 'string' || typeof date !== 'string' || typeof item.amountMinor !== 'number') continue;
      out.set(item.vendorBillId, { id: raw.id, status: raw.status, date, amountMinor: item.amountMinor, currency: typeof item.currency === 'string' ? item.currency : 'CHF', createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : null });
    }
  }
  return out;
}
