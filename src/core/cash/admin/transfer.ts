/**
 * D243 R06 ka-multi-transfer: MOVE CASH BETWEEN TWO KASSEN (the drawer's surplus into the Tresor, the market
 * stall's float back to the shop) as ONE balanced entry through the A02 posting path: the target Kasse's
 * account debited, the source's credited, no VAT code (a transfer is no turnover). The entry is in the two
 * Kassen's currency, so a transfer between two EUR Kassen is converted under §H-FX exactly as any EUR posting
 * (an `fxRate` on the call, or the rate store; `needs_fx_rate` otherwise).
 *
 * Refused: the same Kasse twice (`same_register`), two currencies (`currency_mismatch`: a currency exchange is
 * a sale of foreign cash, not a transfer), an archived Kasse (`register_archived`). A source that would go
 * negative is a warning (`warnings: ['source_negative']`, k4); where R01's `cash.negative_balance` setting is
 * present and reads `refuse`, it is refused `negative_balance` (BVGer A-5892/2018 E. 3.1: a negative Kasse is
 * proof of a missing booking).
 *
 * IDEMPOTENT AND UNSQUATTABLE. The verb memoises under its own scope (`transfer_cash`) with the caller's key;
 * the inner entry posts under a MINTED key (`ctx.ids.next`), so no caller can pre-claim it in the public
 * `post_entry` scope (K1). Posting runs through `withCashRight(ctx, 'cash.enter')`, so a cashier holding
 * `cash.enter` and not `post` moves cash and still cannot call `post_entry`. A correction is `reverse_entry`
 * of the transfer's entry; the `cash_transfer` row stays (append-only).
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { settingDef } from '../../settings/registry.js';
import { cashSetting } from '../settings.js';
import { ensureRegister, isRegisterRejection, resolveRegister } from '../registers.js';
import { baseCurrency, memoWrite, registerBalance } from './registers.js';
import { withCashRight } from './cashRight.js';
import { postEvent } from '../../ledger/postingRules/door.js';

const TEXT_MAX = 200;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface TransferCashInput {
  fromRegisterId?: unknown;
  toRegisterId?: unknown;
  amountMinor?: unknown;
  date?: unknown;
  text?: unknown;
  fxRate?: unknown;
  idempotencyKey?: unknown;
}

/** R01's negative-balance rule when that slice has registered it; `warn` (k4) otherwise. */
function negativeRule(ctx: WorkspaceContext): string {
  return settingDef('cash.negative_balance') === undefined ? 'warn' : String(cashSetting(ctx, 'cash.negative_balance'));
}

export function transferCash(ctx: WorkspaceContext, input: TransferCashInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const amount = input.amountMinor;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) return err('invalid_input', { field: 'amountMinor' });
  if (typeof input.date !== 'string' || !ISO_DATE.test(input.date)) return err('invalid_input', { field: 'date' });
  if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length > TEXT_MAX)) {
    return err('invalid_input', { field: 'text', max: TEXT_MAX });
  }
  if (input.fxRate !== undefined && typeof input.fxRate !== 'string') return err('invalid_input', { field: 'fxRate' });
  const key = input.idempotencyKey;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'transfer_cash');
  if (replayed !== undefined) return replayed;

  if (input.fromRegisterId === undefined || input.toRegisterId === undefined) {
    return err('invalid_input', { field: input.fromRegisterId === undefined ? 'fromRegisterId' : 'toRegisterId' });
  }
  const from = resolveRegister(ctx, input.fromRegisterId);
  if (isRegisterRejection(from)) return from;
  const to = resolveRegister(ctx, input.toRegisterId);
  if (isRegisterRejection(to)) return to;
  if (from.ledgerAccountId === to.ledgerAccountId) return err('same_register', { registerId: from.id });
  if (from.archived) return err('register_archived', { registerId: from.id });
  if (to.archived) return err('register_archived', { registerId: to.id });
  if (from.currency !== to.currency) return err('currency_mismatch', { from: from.currency, to: to.currency });

  const after = registerBalance(ctx, from, input.date).balanceMinor - amount;
  const warnings: string[] = [];
  if (after < 0) {
    if (negativeRule(ctx) === 'refuse') {
      return err('negative_balance', { registerId: from.id, balanceAfterMinor: after, setting: 'cash.negative_balance' });
    }
    warnings.push('source_negative');
  }
  const date = input.date;
  const text = typeof input.text === 'string' && input.text.trim().length > 0 ? input.text.trim() : `Geldtransfer ${from.name} an ${to.name}`;
  const foreign = from.currency !== baseCurrency(ctx);

  return memoWrite(ctx, 'transfer_cash', key, () => {
    const src = ensureRegister(ctx, from.implicit ? undefined : from.id);
    if (isRegisterRejection(src)) return src;
    const dst = ensureRegister(ctx, to.implicit ? undefined : to.id);
    if (isRegisterRejection(dst)) return dst;
    const posted = postEvent(withCashRight(ctx, 'cash.enter'), 'cash transferred', {
      date,
      description: text,
      source: 'manual',
      idempotencyKey: ctx.ids.next('cashxfer'),
      lines: [
        { account: dst.ledgerAccountId, debit: amount },
        { account: src.ledgerAccountId, credit: amount },
      ],
      ...(foreign ? { currency: src.currency } : {}),
      ...(foreign && typeof input.fxRate === 'string' ? { fxRate: input.fxRate } : {}),
    });
    if (!posted.ok) return posted;
    const id = ctx.ids.next('cashxfer');
    ctx.store.db
      .prepare(
        `INSERT INTO cash_transfer (id, workspace_id, from_register_id, to_register_id, amount_minor, currency, date, text,
                                    entry_id, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, src.id, dst.id, amount, src.currency, date, text, posted.entryId, ctx.clock.now(), ctx.actor);
    ctx.audit.record({ entityKind: 'cash_transfer', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
    return ok({
      transferId: id,
      entryId: posted.entryId,
      fromRegisterId: src.id,
      toRegisterId: dst.id,
      amountMinor: amount,
      currency: src.currency,
      warnings,
    });
  });
}

/** The transfers of this workspace, newest first, optionally of one Kasse. A read (§H-TENANT). */
export function listCashTransfers(ctx: WorkspaceContext, registerId?: string): Record<string, unknown>[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, from_register_id AS fromRegisterId, to_register_id AS toRegisterId, amount_minor AS amountMinor, currency,
              date, text, entry_id AS entryId, created_by AS createdBy
         FROM cash_transfer
        WHERE workspace_id = ? ${registerId === undefined ? '' : 'AND (from_register_id = ? OR to_register_id = ?)'}
        ORDER BY date DESC, id DESC`,
    )
    .all(...[ctx.workspaceId, ...(registerId === undefined ? [] : [registerId, registerId])]) as Record<string, unknown>[];
  return rows;
}
