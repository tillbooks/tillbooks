/**
 * US-A14.29 (D344, error 11): the customer payment typed twice. `record_payment` and `preview_payment` hand this to the planner;
 * the bank lines, the QR queue, payment runs and expense payouts call the same functions WITHOUT it, because each of them has a
 * check of its own and must never start to refuse. That is why it is a parameter of the code and not a field of the input.
 *
 * It names, it does not decide: `warn` books and says so, `ask_reason` books once `duplicateReason` says why both are right. A
 * reason counts only for the earlier payments it was given for (`duplicateReasonFor`): with another one the question is new, and a
 * reason that names none was given for none.
 * It runs inside the write transaction, so of two people typing the same receipt at once the second one sees the first.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { liveAllocation } from './allocationLive.js';
import type { PaymentPlan, RecordPaymentInput } from './payment.js';
import { reasonShape, reasonText } from './reasonText.js';

/** How many earlier payments a warning spells out. `count` always says how many there are. */
const SHOWN = 5;

export interface DuplicatePaymentWarning {
  code: 'payment_maybe_duplicate';
  /** The window that found them, in days (`payments.duplicate_days`). */
  days: number;
  /** `payments.duplicate_check` = `ask_reason`: `duplicateReason` has to say why both are right. */
  reasonRequired: boolean;
  count: number;
  /** Every one of them by id, also those `payments` does not spell out. An id says nothing to whoever may not read it. */
  paymentIds: string[];
  payments: { id: string; date: string; amountMinor: number; currency: string; reference: string | null }[];
  /** The right the list needs, when the caller does not have it: then only `count` is said. */
  withheld?: 'read_sales';
}

export interface PaymentCheckResult {
  warnings: DuplicatePaymentWarning[];
  /** What stops the posting (the preview shows it as its `error`), or null. */
  refusal: Err | null;
}

/**
 * The payments a reason was given for. `as_filed` is for the filing of a proposal alone: it stores the ones that stand at that
 * moment in the same transaction, so there is nothing to compare with yet.
 */
export type ReasonFor = readonly string[] | 'as_filed';

/** A check a caller of the planner may add. Reads only. `reasonFor`: what the reason was given for; left out, for none. */
export type PaymentCheck = (ctx: WorkspaceContext, plan: PaymentPlan, input: RecordPaymentInput, reasonFor?: ReasonFor) => PaymentCheckResult;

const NOTHING: PaymentCheckResult = { warnings: [], refusal: null };

/** `date` moved by whole days, as an ISO date. */
function shifted(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface EarlierRow {
  id: string;
  date: string;
  amount_minor: number;
  currency: string;
  reference_value: string | null;
  counterparty_id: string | null;
}

/** Whose money an earlier payment was: the customer it names, else the ONE customer of everything it settles, else nobody. */
function customerOf(ctx: WorkspaceContext, row: EarlierRow): string | null {
  if (row.counterparty_id !== null) return resolveContactRef(ctx, row.counterparty_id)?.id ?? row.counterparty_id;
  const settled = ctx.store.db
    .prepare(
      `SELECT DISTINCT a.target_kind AS kind, d.contact_id AS contactId
         FROM payment_allocation a
         LEFT JOIN document d ON d.workspace_id = a.workspace_id AND d.id = a.target_id AND a.target_kind = 'document'
        WHERE a.workspace_id = ? AND a.payment_id = ? AND ${liveAllocation('a')}`,
    )
    .all(ctx.workspaceId, row.id) as { kind: string; contactId: string | null }[];
  const owners = new Set<string>();
  for (const s of settled) {
    if (s.kind !== 'document' || s.contactId === null) return null;
    owners.add(resolveContactRef(ctx, s.contactId)?.id ?? s.contactId);
  }
  return owners.size === 1 ? [...owners][0]! : null;
}

/** The standing payments `plan` looks like, newest first. Whatever the setting says: `duplicatePaymentCheck` asks it. */
export function earlierLikePayments(ctx: WorkspaceContext, plan: PaymentPlan, days = getSetting<number>(ctx, 'payments.duplicate_days')): EarlierRow[] {
  // A customer payment only: a supplier's side (a bill settled, or money parked for a supplier) has its own checks.
  if (plan.counterpartyId === null || plan.counterpartyKind !== 'customer') return [];
  if (plan.rows.some((r) => r.targetKind === 'vendor_bill')) return [];
  const customer = resolveContactRef(ctx, plan.counterpartyId)?.id ?? plan.counterpartyId;
  return (
    ctx.store.db
      .prepare(
        `SELECT id, date, amount_minor, currency, reference_value, counterparty_id FROM payment
          WHERE workspace_id = ? AND status = 'posted' AND direction = ? AND amount_minor = ? AND currency = ?
            AND date BETWEEN ? AND ? AND (counterparty_kind IS NULL OR counterparty_kind = 'customer')
          ORDER BY date DESC, rowid DESC`,
      )
      .all(ctx.workspaceId, plan.direction, plan.amountMinor, plan.currency, shifted(plan.date, -days), shifted(plan.date, days)) as EarlierRow[]
  ).filter((row) => customerOf(ctx, row) === customer);
}

/** `duplicateReasonFor` as it came over the wire: absent and `null` name nothing, and the caller decides what that stands for. */
export function readReasonFor(raw: unknown): { reasonFor: readonly string[] | undefined } | { error: Err } {
  if (raw === undefined || raw === null) return { reasonFor: undefined };
  const fits = Array.isArray(raw) && raw.every((id) => typeof id === 'string' && id !== '');
  return fits ? { reasonFor: raw as string[] } : { error: err('invalid_input', { field: 'duplicateReasonFor' }) };
}

export const duplicatePaymentCheck: PaymentCheck = (ctx, plan, input, reasonFor = []) => {
  const bad = reasonShape(input.duplicateReason, 'duplicateReason');
  if (bad !== null) return { warnings: [], refusal: bad };
  const mode = getSetting<'off' | 'warn' | 'ask_reason'>(ctx, 'payments.duplicate_check');
  if (mode === 'off') return NOTHING;
  const days = getSetting<number>(ctx, 'payments.duplicate_days');
  const found = earlierLikePayments(ctx, plan, days);
  if (found.length === 0) return NOTHING;
  const reason = reasonText(input.duplicateReason) !== '';
  const others = mode === 'ask_reason' && reason && reasonFor !== 'as_filed' ? found.filter((p) => !reasonFor.includes(p.id)) : [];
  // Those the reason was not given for come first: they are what the new question is about.
  const earlier = [...others, ...found.filter((p) => !others.includes(p))];

  const mayRead = ctx.capabilities.assert('read_sales').ok; // the right `get_payment` asks for
  const warning: DuplicatePaymentWarning = {
    code: 'payment_maybe_duplicate',
    days,
    reasonRequired: mode === 'ask_reason',
    count: earlier.length,
    paymentIds: earlier.map((p) => p.id),
    payments: mayRead ? earlier.slice(0, SHOWN).map((p) => ({ id: p.id, date: p.date, amountMinor: p.amount_minor, currency: p.currency, reference: p.reference_value })) : [],
    ...(mayRead ? {} : { withheld: 'read_sales' as const }),
  };
  const named = {
    field: 'duplicateReason',
    setting: 'payments.duplicate_check',
    count: warning.count,
    paymentIds: warning.paymentIds,
    payments: warning.payments,
    ...(mayRead ? {} : { withheld: 'read_sales' }),
  };
  if (mode === 'ask_reason' && !reason) {
    return {
      warnings: [warning],
      refusal: err('duplicate_reason_required', {
        ...named,
        hint: 'The same amount from this customer is already booked. If both are right, say why in duplicateReason, with paymentIds as duplicateReasonFor; otherwise do not record this one.',
      }),
    };
  }
  if (others.length > 0) {
    return {
      warnings: [warning],
      refusal: err('duplicate_payments_changed', {
        ...named,
        newPaymentIds: others.map((p) => p.id),
        hint: 'The reason was not given for newPaymentIds. If this payment is right beside them too, say why again, with paymentIds as duplicateReasonFor; a waiting proposal is rejected and proposed again under another key.',
      }),
    };
  }
  return { warnings: [warning], refusal: null };
};
