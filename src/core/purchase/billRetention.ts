/**
 * D237 (area 07 Kreditoren und Zahlungen), A45 US-A45.6, row kr-line-retention: the Garantierückbehalt.
 *
 *  - Off by default: `bills.retention_account` empty. Set to an account number (a liability, for example a
 *    "Garantierückbehalte Kreditoren" account the book opens), a draft may carry a retention (`retentionMinor`, or
 *    `retentionRateBp` of the gross), stored in `bill_retention` and frozen once the bill leaves draft.
 *  - At posting the retention is credited to that account instead of 2000: the bill's payable is the gross less the
 *    retention, the VAT and the cost stay on the FULL amount (the supplier invoiced it).
 *  - `release_bill_retention` moves the retention to 2000 (debit the retention account, credit 2000) as a new posted
 *    bill of the same supplier with its own due date, the open item A18 then pays. That bill carries no VAT and no
 *    cost of its own, so a correction of it is refused; voiding it moves the retention back, and it may be released
 *    again. The source bill is not voided while a live release exists.
 *
 * Book currency only (an open point: a foreign retention needs its own rate rule). Every query is tenant-scoped.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { getSetting } from '../settings/settings.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import { resolveContactRef } from '../sales/contact.js';
import { bookToday } from '../time/day.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { beginOwnFields } from '../customization/ownValues.js';

const PURCHASE_SOURCE = 'purchase';

/** The retention account a book named, or null (the feature is off). */
export function retentionAccount(ctx: WorkspaceContext): { id: string; number: string } | null | Result {
  const number = String(getSetting<string>(ctx, 'bills.retention_account') ?? '').trim();
  if (number === '') return null;
  const row = ctx.store.db
    .prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string; number: string; type: string; archived: number } | undefined;
  if (row === undefined || row.archived === 1) return err('needs_account', { setting: 'bills.retention_account', number, reason: row === undefined ? 'missing' : 'archived' });
  if (row.type !== 'liability' || row.number === ROLE_ACCOUNT_NUMBER.payable) {
    return err('needs_account', { setting: 'bills.retention_account', number, reason: 'a liability account other than 2000' });
  }
  return { id: row.id, number: row.number };
}

/** The retention a bill withholds (0 when none). */
export function retentionOf(ctx: WorkspaceContext, vendorBillId: string): number {
  const row = ctx.store.db
    .prepare('SELECT amount_minor FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?')
    .get(ctx.workspaceId, vendorBillId) as { amount_minor: number } | undefined;
  return row?.amount_minor ?? 0;
}

/** What the bill withholds as it was stated: its rate when it has one, else its amount. Null without a retention. */
export function retentionTermOf(ctx: WorkspaceContext, vendorBillId: string): { amountMinor: number; rateBp: number | null } | null {
  const row = ctx.store.db
    .prepare('SELECT amount_minor, rate_bp FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?')
    .get(ctx.workspaceId, vendorBillId) as { amount_minor: number; rate_bp: number | null } | undefined;
  return row === undefined ? null : { amountMinor: row.amount_minor, rateBp: row.rate_bp };
}

/** The live (not voided) release of a bill's retention, or null. */
export function liveRetentionRelease(ctx: WorkspaceContext, sourceBillId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT r.release_bill_id AS id FROM bill_retention_release r
         JOIN vendor_bill vb ON vb.id = r.release_bill_id AND vb.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.source_bill_id = ? AND vb.status = 'posted' LIMIT 1`,
    )
    .get(ctx.workspaceId, sourceBillId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The bill whose retention a release bill carries, or null when the bill is no release. */
export function retentionSourceOf(ctx: WorkspaceContext, vendorBillId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT source_bill_id AS id FROM bill_retention_release WHERE workspace_id = ? AND release_bill_id = ?')
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Write (or clear) a draft's retention. `retentionMinor` wins over `retentionRateBp`; 0 or null clears it.
 * Returns a refusal, or null when nothing was asked or it was written.
 */
export function writeRetention(
  ctx: WorkspaceContext,
  vendorBillId: string,
  input: { retentionMinor?: number | null; retentionRateBp?: number | null },
): Result | null {
  if (input.retentionMinor === undefined && input.retentionRateBp === undefined) {
    // A draft edit that names no retention keeps a rate-based one at its rate (the gross may have changed).
    const stored = ctx.store.db
      .prepare('SELECT rate_bp FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?')
      .get(ctx.workspaceId, vendorBillId) as { rate_bp: number | null } | undefined;
    if (stored?.rate_bp === undefined || stored.rate_bp === null) return null;
    input = { retentionRateBp: stored.rate_bp };
  }
  const bill = ctx.store.db
    .prepare('SELECT gross_minor, currency, status FROM vendor_bill WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, vendorBillId) as { gross_minor: number; currency: string; status: string } | undefined;
  if (bill === undefined || bill.status !== 'draft') return err('not_draft', { vendorBillId });
  const clear = (input.retentionMinor ?? 0) === 0 && (input.retentionRateBp ?? 0) === 0;
  if (clear) {
    ctx.store.db.prepare('DELETE FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?').run(ctx.workspaceId, vendorBillId);
    return null;
  }
  const account = retentionAccount(ctx);
  if (account === null) return err('invalid_input', { field: 'retentionMinor', reason: 'retention is off', hint: 'set bills.retention_account to the retention account first' });
  if ('ok' in account) return account;
  if (bill.currency !== baseCurrencyOf(ctx)) return err('retention_book_currency_only', { vendorBillId, currency: bill.currency });
  const rate = input.retentionMinor !== undefined && input.retentionMinor !== null && input.retentionMinor > 0 ? null : (input.retentionRateBp ?? null);
  if (rate !== null && (!Number.isInteger(rate) || rate <= 0 || rate >= 10_000)) return err('invalid_input', { field: 'retentionRateBp', reason: 'between 1 and 9999 basis points' });
  const amount = rate !== null ? Math.round((bill.gross_minor * rate) / 10_000) : (input.retentionMinor as number);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount >= bill.gross_minor) {
    return err('invalid_input', { field: 'retentionMinor', amountMinor: amount, grossMinor: bill.gross_minor, reason: 'more than 0 and less than the bill' });
  }
  ctx.store.db
    .prepare(
      `INSERT INTO bill_retention (id, workspace_id, vendor_bill_id, amount_minor, rate_bp, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, vendor_bill_id) DO UPDATE SET amount_minor = excluded.amount_minor, rate_bp = excluded.rate_bp`,
    )
    .run(ctx.ids.next('bret'), ctx.workspaceId, vendorBillId, amount, rate, ctx.actor, ctx.clock.now());
  return null;
}

export interface ReleaseBillRetentionInput {
  vendorBillId: string;
  /** The release's date (default today): the entry's date and the new open item's bill date. */
  date?: string;
  /** When the released retention is due. */
  dueDate: string;
  idempotencyKey: string;
}

export function releaseBillRetention(ctx: WorkspaceContext, input: ReleaseBillRetentionInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireDate(input.dueDate, 'dueDate') ??
    optionalDate(input.date, 'date') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['release_bill_retention', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'release_bill_retention');
  if (replayed !== undefined) return replayed;

  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status !== 'posted') return err('not_posted', { vendorBillId: bill.id, status: bill.status });
  const amount = retentionOf(ctx, bill.id);
  if (amount === 0) return err('no_retention', { vendorBillId: bill.id });
  const live = liveRetentionRelease(ctx, bill.id);
  if (live !== null) return err('already_released', { vendorBillId: bill.id, releaseBillId: live });
  const account = retentionAccount(ctx);
  if (account === null) return err('needs_account', { setting: 'bills.retention_account', reason: 'retention is off' });
  if ('ok' in account) return account;
  const payable = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, ROLE_ACCOUNT_NUMBER.payable) as { id: string } | undefined;
  if (payable === undefined) return err('needs_account', { role: 'payable', number: ROLE_ACCOUNT_NUMBER.payable, reason: 'missing' });
  const date = input.date ?? bookToday(ctx);
  if (date < bill.bill_date) return err('invalid_input', { field: 'date', reason: 'not before the bill date', billDate: bill.bill_date });
  if (input.dueDate < date) return err('invalid_input', { field: 'dueDate', reason: 'not before the release date' });

  // A24 US-A24.84 (SR-B): the inner post's refusal (`period_locked` and the rest) is THROWN inside the memo and
  // answered outside it, so the memo never keeps it as this key's answer: the same key releases once the reason
  // is gone. Found by the SR-B retry walk (`test/ledger/composite-refusal-retry.test.mjs`).
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'release_bill_retention', () => {
      // US-G00.10: the open item is the rest of the same bill, so it says what the bill says in its own fields.
      const own = beginOwnFields(ctx, 'vendor_bill', undefined, bill.id);
      if (!own.ok) throw new RetentionReleaseAbort(own);
      const label = bill.vendor_reference ?? bill.id;
      const posted = postEvent(ctx, 'bill retention released', {
        date,
        source: PURCHASE_SOURCE,
        ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
        description: `Freigabe Garantierückbehalt ${label}`,
        idempotencyKey: `bill-retention-release-${ctx.ids.next('brk')}`,
        lines: [
          { account: account.id, debit: amount },
          { account: payable.id, credit: amount },
        ],
      });
      if (!posted.ok) throw new RetentionReleaseAbort(posted);
      const releaseId = ctx.ids.next('vbill');
      const at = ctx.clock.now();
      // The open item: a posted bill of the same supplier, no VAT, its "account" the retention account the entry
      // debited. It is written posted in one step (its entry is already booked), like A04's migrated bills.
      ctx.store.db
        .prepare(
          `INSERT INTO vendor_bill
             (id, workspace_id, contact_id, bill_date, due_date, supply_date, vendor_reference, currency,
              amount_is_gross, net_minor, tax_code, tax_amount_minor, gross_minor, payable_minor,
              expense_account_id, cost_center_id, project_id, receipt_ref, status, origin, base_net_minor,
              base_tax_minor, base_gross_minor, base_payable_minor, fx_rate, entry_id, reversal_entry_id,
              void_reason, idempotency_key, created_by, created_at, posted_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 1, ?, 'none', 0, ?, ?, ?, NULL, NULL, NULL, 'posted', 'native', NULL,
                   NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        // A supplier merged since the bill posted: the new open item names the survivor (K1).
        .run(releaseId, ctx.workspaceId, resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id, date, input.dueDate, bill.currency, amount, amount, amount, account.id, posted.entryId, ctx.actor, at, at);
      ctx.store.db
        .prepare('UPDATE vendor_bill SET title = ? WHERE workspace_id = ? AND id = ?')
        .run(`Garantierückbehalt ${label}`, ctx.workspaceId, releaseId);
      own.store(releaseId);
      ctx.store.db
        .prepare(
          `INSERT INTO bill_retention_release (id, workspace_id, source_bill_id, release_bill_id, amount_minor, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.ids.next('bretr'), ctx.workspaceId, bill.id, releaseId, amount, ctx.actor, at);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'retention_release', actor: ctx.actor, at });
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: releaseId, action: 'create', actor: ctx.actor, at });
      return ok({ vendorBillId: bill.id, releaseBillId: releaseId, amountMinor: amount, entryId: posted.entryId, releaseBill: vendorBillEcho(ctx, releaseId) });
    });
  } catch (e) {
    if (e instanceof RetentionReleaseAbort) return e.result;
    throw e;
  }
}

/** `releaseBillRetention`'s own abort: carries the inner post's refusal out of its memo (US-A24.84). Caught only there. */
class RetentionReleaseAbort extends Error {
  constructor(readonly result: Result) {
    super('retention_release_refused');
  }
}
