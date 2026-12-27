/**
 * D243 R05, GUTSCHEINE (`vouchers.enabled`, default off).
 *
 * - ka-vou-sell: a VALUE voucher is a means of payment (ESTV MI 04 Ziff. 2.7.6.2): no VAT at sale, the money stands
 *   as a liability on `vouchers.liability_account` (2030 Anzahlungen von Dritten, k20, created on first use):
 *     Dr tender account (cash on the Kasse, card 1045, TWINT 1046) / Cr 2030.
 * - ka-vou-redeem: the takings (R03) and the counter sale (R04) take the `voucher` tender, which debits 2030, while
 *   their lines book the turnover and its VAT then. The voucher number rides on the tender row (the ka-vou-cards seam).
 * - ka-vou-service (`vouchers.default_kind=value`; service): a voucher for a NAMED service is a prepayment taxed when
 *   the consideration is received (MWSTG Art. 40 Abs. 1 Bst. c; MBI 08 Ziff. 8.2), so it books as turnover at sale:
 *     Dr tender / Cr revenue (net, with the code's trace) / Cr 2200.
 *   Its later redemption is no takings tender (nothing is booked twice).
 *
 * The Gutschein-Register with remaining value and expiry is PARKED: only the number is stored. One posting door
 * (`postEntryInternalChecked`, scope `sell_voucher_internal`) inside the verb's memo; `cash_voucher_sale` is
 * append-only; §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { computeLineTax } from '../../vat/applyVat.js';
import { methodOn } from '../../vat/saldoGenerations.js';
import type { LineInput } from '../../ledger/postEntry.js';
import { ensureRegister, isRegisterRejection } from '../registers.js';
import { isAccountRejection, findAccountByNumber } from '../accounts.js';
import { resolveTenderAccount } from '../tenders.js';
import { cashSetting } from '../settings.js';
import { isTakingsDay } from './takings.js';
import { postEventInternalChecked } from '../../ledger/postingRules/door.js';

export interface SellVoucherInput {
  registerId?: string;
  day: string;
  number: string;
  amountMinor: number;
  kind?: string;
  tender: string;
  taxCode?: string;
  revenueAccountId?: string;
  text?: string;
  idempotencyKey?: string;
}

class VoucherAbort extends Error {
  constructor(readonly result: Err) {
    super(String(result.error));
  }
}

const SALE_TENDERS = new Set(['cash', 'card', 'twint']);

export function sellVoucher(outer: WorkspaceContext, input: SellVoucherInput): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.trim() === '') return err('invalid_input', { field: 'idempotencyKey' });
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'sell_voucher');
  if (replay !== undefined) return replay;
  if (cashSetting<string>(ctx, 'vouchers.enabled') !== 'on') return err('vouchers_off', { setting: 'vouchers.enabled' });
  if (!isTakingsDay(input.day)) return err('invalid_input', { field: 'day', reason: 'YYYY-MM-DD' });
  const number = typeof input.number === 'string' ? input.number.trim() : '';
  if (number === '' || number.length > 60) return err('invalid_input', { field: 'number', reason: 'the voucher number, at most 60 characters' });
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor', reason: 'a positive integer in Rappen' });
  if (!SALE_TENDERS.has(input.tender)) return err('invalid_input', { field: 'tender', reason: 'cash, card or twint (a voucher is not paid with a voucher)' });
  const kind = input.kind ?? String(cashSetting<string>(ctx, 'vouchers.default_kind'));
  if (kind !== 'value' && kind !== 'service') return err('invalid_input', { field: 'kind', reason: 'value or service' });

  // A service voucher: its VAT split now (MWSTG Art. 40 Abs. 1 Bst. c).
  let service: { taxCode: string | null; netMinor: number; taxMinor: number; revenueAccountId: string } | null = null;
  if (kind === 'service') {
    const ref = input.revenueAccountId ?? String(cashSetting<string>(ctx, 'cash.takings_revenue_account'));
    const acc = /^\d{3,6}$/.test(ref)
      ? findAccountByNumber(ctx, ref)
      : (ctx.store.db.prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, ref) as
          | { id: string; number: string; name: string; type: string; archived: number }
          | undefined);
    if (acc === undefined || acc.type !== 'income' || acc.archived === 1) return err('revenue_account_invalid', { account: ref });
    if (methodOn(ctx, input.day).method === 'none') {
      service = { taxCode: null, netMinor: input.amountMinor, taxMinor: 0, revenueAccountId: acc.id };
    } else {
      const taxCode = input.taxCode ?? 'UST81';
      const split = computeLineTax(ctx, { amountMinor: input.amountMinor, amountIsGross: true, taxCode, supplyDate: input.day });
      if (!split.ok) return err((split as Err).error, { taxCode });
      if (split.kind !== 'output' && split.kind !== 'exempt' && split.kind !== 'zero') return err('tax_code_not_a_sale', { taxCode, kind: split.kind });
      service = { taxCode, netMinor: split.netMinor as number, taxMinor: split.taxMinor as number, revenueAccountId: acc.id };
    }
  }

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sell_voucher', () => {
      const register = ensureRegister(ctx, input.registerId);
      if (isRegisterRejection(register)) throw new VoucherAbort(register as Err);
      const paid = resolveTenderAccount(ctx, input.tender as 'cash' | 'card' | 'twint', register);
      if (isAccountRejection(paid)) throw new VoucherAbort(paid as Err);
      const lines: LineInput[] = [{ account: paid.id, debit: input.amountMinor }];
      if (service === null) {
        const liability = resolveTenderAccount(ctx, 'voucher', register);
        if (isAccountRejection(liability)) throw new VoucherAbort(liability as Err);
        lines.push({ account: liability.id, credit: input.amountMinor });
      } else {
        lines.push({ account: service.revenueAccountId, credit: service.netMinor, ...(service.taxCode !== null ? { taxCode: service.taxCode, taxAmount: service.taxMinor } : {}) });
        if (service.taxMinor !== 0) {
          const vat = findAccountByNumber(ctx, '2200');
          if (vat === undefined) throw new VoucherAbort(err('vat_account_missing', { account: '2200' }) as Err);
          lines.push({ account: vat.id, credit: service.taxMinor });
        }
      }
      const description = (input.text?.trim() || `${kind === 'value' ? 'Wertgutschein' : 'Leistungsgutschein'} ${number}`).slice(0, 500);
      const posted = postEventInternalChecked(ctx, 'voucher sold', { date: input.day, description, lines, source: 'manual', idempotencyKey: key }, 'sell_voucher_internal');
      if (!posted.ok) throw new VoucherAbort(posted as Err);
      const id = ctx.ids.next('voucher');
      const at = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO cash_voucher_sale (id, workspace_id, register_id, day, number, kind, amount_minor, tender, tax_code, tax_minor, entry_id, text,
                                          idempotency_key, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, register.id, input.day, number, kind, input.amountMinor, input.tender, service?.taxCode ?? null, service?.taxMinor ?? 0, posted.entryId, input.text ?? null, key, ctx.actor, at);
      ctx.audit.record({ entityKind: 'cash_voucher_sale', entityId: id, action: 'create', actor: ctx.actor, at });
      return ok({
        voucher: { id, number, kind, amountMinor: input.amountMinor, tender: input.tender, taxCode: service?.taxCode ?? null, taxMinor: service?.taxMinor ?? 0, day: input.day, registerId: register.id },
        entryId: posted.entryId,
      });
    });
  } catch (e) {
    if (e instanceof VoucherAbort) return e.result;
    throw e;
  }
}

/** The vouchers sold, newest first (a read; the register with remaining value is parked). */
export function listVoucherSales(ctx: WorkspaceContext, input: { number?: string }): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, number, kind, amount_minor, tender, tax_code, tax_minor, day, entry_id, register_id FROM cash_voucher_sale
        WHERE workspace_id = ? AND (? IS NULL OR number = ?) ORDER BY day DESC, created_at DESC, id`,
    )
    .all(ctx.workspaceId, input.number ?? null, input.number ?? null) as {
    id: string; number: string; kind: string; amount_minor: number; tender: string; tax_code: string | null; tax_minor: number; day: string; entry_id: string; register_id: string;
  }[];
  return ok({
    vouchers: rows.map((r) => ({ id: r.id, number: r.number, kind: r.kind, amountMinor: r.amount_minor, tender: r.tender, taxCode: r.tax_code, taxMinor: r.tax_minor, day: r.day, entryId: r.entry_id, registerId: r.register_id })),
  });
}
