/**
 * US-A14.28 (D344), `release_payment_allocation`: take a payment off ONE invoice and leave the money booked.
 *
 * Nothing is posted and no stored row changes. The release INSERTS the mirror of one allocation (`payment_allocation` is
 * append-only), linked to the row it takes back, so every sum over the table is right by itself: the invoice's open amount
 * grows by what the row settled and the payment's Guthaben by the cash it consumed. On 1100 the money stood before and
 * stands there after. What may be released is decided in `releaseRules.ts`; the database holds the rest (`releaseSchema.ts`):
 * once per row, an exact mirror, never a release of a release.
 *
 * THE PERIOD. A release changes what the payment settled on the PAYMENT's date, so that date is asked the same question
 * `allocate_payment` asks it. Under vereinnahmte Entgelte the assignment decides the VAT of that period (the stamp on the row),
 * and a filed or closed period refuses. The mirror carries the original's own `recognized_at`: it takes the stamp back where it
 * stands and declares nothing of its own.
 */
import type { WorkspaceContext } from '../context.js';
import { cancelRefused } from '../access/secondPerson.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { getSetting } from '../settings/settings.js';
import { DocumentStatusChanged } from '../sales/documentStatusWrite.js';
import { autobookAfterPaymentReversed } from '../banking/autobook.js';
import { isRejection, resolveRole } from './accounts.js';
import { liveAllocation } from './allocationLive.js';
import { documentSettlement, onAccountMinorOf, PAYMENT_INTENTS, refreshSettledByCredit, requireIntent } from './payment.js';
import type { PaymentRow } from './payment.js';
import { bankLineOfPayment, releaseRefusal, releaseRefusalSentence } from './releaseRules.js';
import type { ReleasableAllocation } from './releaseRules.js';
import { reasonShape, reasonText } from './reasonText.js';

export interface ReleaseAllocationInput {
  allocationId: string;
  /** Why it is taken off. Demanded with `payments.release_reason` = `required`. Kept on the row. */
  reason?: string;
  /** `PAYMENT_INTENTS.release`. Required (P9). */
  intent?: string;
  idempotencyKey: string;
}

interface StoredAllocation extends ReleasableAllocation {
  payment_id: string;
  amount_minor: number;
  tax_base_minor: number | null;
  tax_amount_minor: number | null;
  recognized_at: string | null;
  journal_entry_id: string | null;
  releases_allocation_id: string | null;
}

/** Carries a refusal out of the write transaction, so nothing is written and nothing is remembered under the key. */
class ReleaseAbort {
  constructor(public readonly result: Err) {}
}

/** Everything that decides whether the row may be released, read fresh: before the lock for the answer, and again under it. */
function judge(ctx: WorkspaceContext, allocationId: string): { payment: PaymentRow; row: StoredAllocation; onAccountMinor: number } | Err {
  const row = ctx.store.db
    .prepare('SELECT * FROM payment_allocation WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, allocationId) as StoredAllocation | undefined;
  // A release row is a record of an act, never an assignment: to a caller there is no such assignment.
  if (row === undefined || row.releases_allocation_id !== null) return err('not_found', { allocationId });
  const live = ctx.store.db
    .prepare(`SELECT 1 AS hit FROM payment_allocation a WHERE a.workspace_id = ? AND a.id = ? AND ${liveAllocation('a')}`)
    .get(ctx.workspaceId, allocationId);
  if (live === undefined) {
    return err('already_released', {
      allocationId,
      paymentId: row.payment_id,
      sentence: { en: 'The payment is already off this invoice.', 'de-CH': 'Die Zahlung ist bereits von dieser Rechnung gelöst.' },
    });
  }
  const payment = ctx.store.db
    .prepare('SELECT * FROM payment WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, row.payment_id) as PaymentRow | undefined;
  if (payment === undefined) return err('not_found', { allocationId });
  if (payment.status !== 'posted') {
    return err('already_reversed', {
      paymentId: payment.id,
      reversalEntryId: payment.reversal_entry_id,
      sentence: { en: 'This payment is reversed, so it settles nothing any more.', 'de-CH': 'Diese Zahlung ist storniert und begleicht nichts mehr.' },
    });
  }
  const onAccountMinor = onAccountMinorOf(ctx, payment);
  const why = releaseRefusal(ctx, payment, row, onAccountMinor);
  if (why !== null) {
    const bankLineId = bankLineOfPayment(ctx, payment);
    return err('release_not_possible', {
      why,
      allocationId,
      paymentId: payment.id,
      ...(why === 'cancelled' ? {} : { wayOut: bankLineId === null ? 'reverse_payment' : 'reopen_bank_line' }),
      ...(bankLineId === null || why === 'cancelled' ? {} : { bankLineId }),
      sentence: releaseRefusalSentence(why, bankLineId !== null),
    });
  }
  const receivable = resolveRole(ctx, 'receivable');
  if (isRejection(receivable)) return receivable as Err;
  // The question `allocate_payment` asks through its plan, over the same two accounts. A stamped row decided VAT on that day
  // whatever the timing method reads today, so it is always asked as one that touches VAT.
  const open =
    row.tax_amount_minor !== null
      ? ctx.periods.assertOpen(payment.date, { touchesVat: true })
      : assertOpenForLines(ctx, payment.date, [{ account: payment.bank_account_id }, { account: receivable.id }]);
  if (!open.ok) return open as Err;
  return { payment, row, onAccountMinor };
}

function reasonAsked(ctx: WorkspaceContext, reason: string): Err | null {
  if (reason !== '' || getSetting<string>(ctx, 'payments.release_reason') !== 'required') return null;
  return err('reason_required', {
    field: 'reason',
    setting: 'payments.release_reason',
    sentence: { en: 'Say why the payment is taken off this invoice.', 'de-CH': 'Gib an, warum du die Zahlung von dieser Rechnung löst.' },
  });
}

/**
 * What an agent's call is told before it becomes a proposal: whoever approves cannot add the reason, so without it nobody
 * could approve. Only for a row that can be released: every other refusal is the verb's own.
 */
export function releaseProposalRefusal(ctx: WorkspaceContext, input: ReleaseAllocationInput): Result | undefined {
  if (typeof input.allocationId !== 'string' || reasonShape(input.reason, 'reason') !== null) return undefined;
  if ('ok' in judge(ctx, input.allocationId)) return undefined;
  return reasonAsked(ctx, reasonText(input.reason)) ?? undefined;
}

export function releasePaymentAllocation(ctx: WorkspaceContext, input: ReleaseAllocationInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const mayNotCancel = cancelRefused(ctx);
  if (mayNotCancel !== null) return mayNotCancel;
  const intentErr = requireIntent(input.intent, PAYMENT_INTENTS.release);
  if (intentErr) return intentErr;
  const guard =
    requireString(input.allocationId, 'allocationId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    reasonShape(input.reason, 'reason');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['release_payment_allocation', input.allocationId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'release_payment_allocation');
  if (replayed !== undefined) return replayed;

  const judged = judge(ctx, input.allocationId);
  if ('ok' in judged) return judged;
  const reason = reasonText(input.reason);
  const asked = reasonAsked(ctx, reason);
  if (asked !== null) return asked;

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'release_payment_allocation', () => {
      // Another process may have released, reversed, refunded or closed the month since: everything is judged again here.
      const now = judge(ctx, input.allocationId);
      if ('ok' in now) throw new ReleaseAbort(now);
      const { payment, row } = now;
      const releaseId = ctx.ids.next('palloc');
      const at = ctx.clock.now();
      const minus = (n: number | null): number | null => (n === null ? null : 0 - n);
      ctx.store.db
        .prepare(
          `INSERT INTO payment_allocation
             (id, payment_id, workspace_id, target_kind, target_id, amount_minor, payment_amount_minor, base_amount_minor,
              tax_base_minor, tax_amount_minor, recognized_at, journal_entry_id, created_at,
              releases_allocation_id, release_reason, released_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          releaseId,
          payment.id,
          ctx.workspaceId,
          row.target_kind,
          row.target_id,
          minus(row.amount_minor),
          minus(row.payment_amount_minor),
          minus(row.base_amount_minor),
          minus(row.tax_base_minor),
          minus(row.tax_amount_minor),
          row.recognized_at,
          row.journal_entry_id,
          at,
          row.id,
          reason === '' ? null : reason,
          ctx.actor,
        );
      // The ONE rule every settlement event runs: paid, partly paid, or back where it stood before any money.
      refreshSettledByCredit(ctx, row.target_id);
      // N04 (D183): an assignment an automatic bank booking made was wrong, so the rule that made it pauses, as on a reversal.
      autobookAfterPaymentReversed(ctx, payment.id);
      ctx.audit.record({ entityKind: 'payment', entityId: payment.id, action: 'release', actor: ctx.actor, at });
      return ok({
        paymentId: payment.id,
        allocationId: row.id,
        releaseId,
        releasedMinor: row.payment_amount_minor,
        onAccountMinor: onAccountMinorOf(ctx, payment),
        documents: [documentSettlement(ctx, row.target_id)],
      });
    });
  } catch (e) {
    if (e instanceof ReleaseAbort) return e.result;
    if (e instanceof DocumentStatusChanged) return e.result;
    throw e;
  }
}
