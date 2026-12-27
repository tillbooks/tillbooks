/**
 * D243 R03, THE TAGESUMSATZ: the day's takings of a Kasse as ONE entry (ka-use-takings, `cash.takings_mode`).
 *
 * The person (or a Vorschlag the person approves) states the GROSS per VAT rate and what paid it; TILL computes the
 * net and the tax with the VAT engine's one gross split (`computeLineTax`, `amountIsGross`, the rate of the supply
 * day's era), never a constant here. The entry:
 *
 *   Dr  each tender's account   (cash: the Kasse; card: 1045; TWINT: 1046; voucher: 2030; resolveTenderAccount)
 *   Cr  each line's revenue account, net, with its tax code's trace (default 3200, `cash.takings_revenue_account`)
 *   Cr  2200 Umsatzsteuer, the tax of each line
 *
 * Σ tenders must equal Σ gross (`tenders_do_not_match`), so the entry balances by construction. Under the Saldo
 * method (ka-use-saldo) the lines book exactly as every TILL sale does under Saldo (the output trace on the
 * Ertragskonto, which A07 reads gross per Tätigkeit; A38 settles 2200 against 2201 with the rest on 3809), and a
 * revenue account outside every approved Tätigkeit is refused. A book not registered for VAT books the gross with
 * no code.
 *
 * Money path: ONE posting door, `postEntryInternalChecked` under `post_cash_takings_internal`, inside this verb's
 * own memo (`rememberIdempotent`), so a replay answers the first result and writes no second row; any refusal
 * inside the write rolls the whole act back and memoises nothing. The record tables are append-only (`./schema.ts`).
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { computeLineTax } from '../../vat/applyVat.js';
import { generationOn, methodOn } from '../../vat/saldoGenerations.js';
import type { LineInput } from '../../ledger/postEntry.js';
import { isGovernedSeat } from '../../access/index.js';
import { approvingActionIds, approvingIdsUnder } from '../../agent/approving.js';
import { linkFile } from '../../files/files.js';
import { ratePercentOf } from '../../settlement/tableMapping.js';
import { ensureRegister, isRegisterRejection, listRegisters, resolveRegister } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { TENDER_ACCOUNT_SETTING, isTender, resolveTenderAccount } from '../tenders.js';
import type { Tender } from '../tenders.js';
import { findAccountByNumber, isAccountRejection } from '../accounts.js';
import { cashSetting } from '../settings.js';
import { postEventInternalChecked } from '../../ledger/postingRules/door.js';
import { taxedByFlatRate } from '../../vat/flatRate.js';

export const TAKINGS_LINES_MAX = 20;
export const TAKINGS_TENDERS_MAX = 12;
export const TAKINGS_FILES_MAX = 10;
const TEXT_MAX = 500;
/** A span of this many days or more is a month booked as one figure (BVGer A-5892/2018 E. 3.1). */
export const MONTH_SPAN_DAYS = 28;

export interface TakingsLineInput {
  taxCode?: string;
  /** The VAT rate in percent (8.1, '2.6', '3.8 %'), mapped to the output code with that rate on the day. */
  rate?: number | string;
  grossMinor: number;
  /** An income account id, or its number (3200). */
  revenueAccountId?: string;
}

export interface TakingsTenderInput {
  tender: string;
  amountMinor?: number;
  voucherNumber?: string;
  /** Another currency than the base: only EUR, only cash, only under `cash.foreign_tender=eur` (k22). */
  currency?: string;
  foreignMinor?: number;
}

export interface TakingsInput {
  registerId?: string;
  day: string;
  dayTo?: string;
  lines: TakingsLineInput[];
  tenders: TakingsTenderInput[];
  /** The shop's day rate for a foreign tender: CHF per one unit, a decimal string (MWSTV Art. 45 Abs. 1). */
  fxRate?: string;
  text?: string;
  fileIds?: string[];
  /** The audited reason a span of several days (or a month) is booked as one figure anyway. */
  spanReason?: string;
  zReportFileId?: string;
  /**
   * The takings of the same day the caller has already been told of (`preview_cash_takings` answers them as
   * `sameDayTakings`). Stated, the write refuses `takings_same_day_new` when others stand by now: what somebody else
   * booked between the look and the act is said before it counts twice. Left out, the write warns as ever.
   */
  sameDaySeen?: string[];
  idempotencyKey?: string;
}

export interface PlannedLine {
  position: number;
  taxCode: string | null;
  rateBp: number;
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  revenueAccountId: string;
  revenueAccountNumber: string;
}

export interface PlannedTender {
  position: number;
  tender: Tender;
  amountMinor: number;
  accountId: string | null;
  accountNumber: string;
  /** The account does not exist yet: the write creates it (`ensureCashAccount`). */
  willCreate: boolean;
  currency: string;
  foreignMinor: number | null;
  voucherNumber: string | null;
}

export interface TakingsPlan {
  register: CashRegister;
  day: string;
  dayTo: string;
  spanDays: number;
  lines: PlannedLine[];
  tenders: PlannedTender[];
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  vatMethod: string;
  /** The standing takings of an overlapping day on this Kasse, by id. */
  sameDayTakings: string[];
  warnings: string[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isDay(v: unknown): v is string {
  if (typeof v !== 'string' || !DAY.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function baseCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined;
  return row?.base_currency ?? 'CHF';
}

/** A decimal rate string to CHF minor units of `foreignMinor`, rounded half up once. Null when no rate. */
export function convertAtRate(foreignMinor: number, rate: string): number | null {
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(rate.trim());
  if (m === null) return null;
  const scale = 1_000_000;
  const scaled = Number(m[1]) * scale + Number((m[2] ?? '').padEnd(6, '0') || '0');
  if (scaled <= 0) return null;
  const product = foreignMinor * scaled;
  if (!Number.isSafeInteger(product)) return null;
  return Math.floor((product + scale / 2) / scale);
}

/** The output (or exempt) code whose effective rate on `day` is `rateBp`, the default codes first. */
function codeForRate(ctx: WorkspaceContext, rateBp: number, day: string): string | null {
  const rows = ctx.store.db
    .prepare("SELECT code, kind FROM tax_code WHERE workspace_id = ? AND active = 1 AND kind IN ('output', 'exempt') ORDER BY code")
    .all(ctx.workspaceId) as { code: string; kind: string }[];
  if (rateBp === 0) return rows.find((r) => r.code === 'AUSGENOMMEN')?.code ?? rows.find((r) => r.kind === 'exempt')?.code ?? null;
  const preferred = ['UST81', 'UST26', 'UST38'];
  const ordered = [...rows.filter((r) => preferred.includes(r.code)), ...rows.filter((r) => !preferred.includes(r.code))].filter((r) => r.kind === 'output');
  for (const r of ordered) {
    const c = computeLineTax(ctx, { amountMinor: 10_000, amountIsGross: false, taxCode: r.code, supplyDate: day });
    if (c.ok && c.rateBp === rateBp) return r.code;
  }
  return null;
}

function revenueAccount(ctx: WorkspaceContext, ref: string | undefined): { id: string; number: string } | Err {
  const raw = ref ?? String(cashSetting<string>(ctx, 'cash.takings_revenue_account'));
  const row = (/^\d{3,6}$/.test(raw)
    ? ctx.store.db.prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, raw)
    : ctx.store.db.prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, raw)) as
    | { id: string; number: string; type: string; archived: number }
    | undefined;
  if (row === undefined) return err('revenue_account_invalid', { account: raw, reason: 'not_found' }) as Err;
  if (row.type !== 'income') return err('revenue_account_invalid', { account: raw, reason: 'not_an_income_account', type: row.type }) as Err;
  if (row.archived === 1) return err('revenue_account_invalid', { account: raw, reason: 'archived' }) as Err;
  return { id: row.id, number: row.number };
}

const isErrValue = (v: unknown): v is Err => typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;

/** The account a tender lands on, WITHOUT writing (the preview; the write resolves it again and creates it). */
function previewTenderAccount(ctx: WorkspaceContext, tender: Tender, register: CashRegister): { accountId: string | null; accountNumber: string; willCreate: boolean } | Err {
  if (tender === 'cash') return { accountId: register.ledgerAccountId, accountNumber: register.ledgerAccountNumber, willCreate: false };
  const number = String(cashSetting<string>(ctx, TENDER_ACCOUNT_SETTING[tender]));
  const found = findAccountByNumber(ctx, number);
  if (found === undefined) return { accountId: null, accountNumber: number, willCreate: true };
  const expected = tender === 'voucher' ? 'liability' : 'asset';
  if (found.type !== expected) return err('account_type_mismatch', { number, expected, actual: found.type }) as Err;
  if (found.archived === 1) return err('needs_account', { number, reason: 'archived' }) as Err;
  return { accountId: found.id, accountNumber: found.number, willCreate: false };
}

/** The live Kasse of currency EUR (R06 builds foreign-currency Kassen), or null. */
function eurRegister(ctx: WorkspaceContext): CashRegister | null {
  return listRegisters(ctx).find((r) => r.currency === 'EUR' && !r.archived) ?? null;
}

/** Every standing (not reversed) takings of `registerId`, the earliest first, whose day range overlaps `day`..`dayTo`. */
function overlappingTakings(ctx: WorkspaceContext, registerId: string, day: string, dayTo: string): { id: string; entry_id: string; day: string; day_to: string }[] {
  return ctx.store.db
    .prepare(
      `SELECT t.id, t.entry_id, t.day, t.day_to FROM cash_takings t
        WHERE t.workspace_id = ? AND t.register_id = ? AND t.day <= ? AND t.day_to >= ?
          AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = t.workspace_id AND r.reverses_entry_id = t.entry_id AND r.status = 'posted')
        ORDER BY t.day, t.created_at, t.id`,
    )
    .all(ctx.workspaceId, registerId, dayTo, day) as { id: string; entry_id: string; day: string; day_to: string }[];
}

/**
 * THE PLAN: every check and every figure, no write. `post_cash_takings` posts exactly this plan;
 * `preview_cash_takings` answers it.
 */
export function planTakings(ctx: WorkspaceContext, input: TakingsInput): TakingsPlan | Err {
  if (cashSetting<string>(ctx, 'cash.takings_mode') === 'off') return err('takings_off', { setting: 'cash.takings_mode' }) as Err;
  if (!isDay(input.day)) return err('invalid_input', { field: 'day', reason: 'YYYY-MM-DD' }) as Err;
  const dayTo = input.dayTo ?? input.day;
  if (!isDay(dayTo)) return err('invalid_input', { field: 'dayTo', reason: 'YYYY-MM-DD' }) as Err;
  if (dayTo < input.day) return err('invalid_input', { field: 'dayTo', reason: 'dayTo lies before day' }) as Err;
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > TAKINGS_LINES_MAX) {
    return err('invalid_input', { field: 'lines', reason: `1 to ${TAKINGS_LINES_MAX} lines, one per VAT rate` }) as Err;
  }
  if (!Array.isArray(input.tenders) || input.tenders.length === 0 || input.tenders.length > TAKINGS_TENDERS_MAX) {
    return err('invalid_input', { field: 'tenders', reason: `1 to ${TAKINGS_TENDERS_MAX} tenders` }) as Err;
  }
  if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length > TEXT_MAX)) return err('invalid_input', { field: 'text', reason: `at most ${TEXT_MAX} characters` }) as Err;
  if (input.sameDaySeen !== undefined && (!Array.isArray(input.sameDaySeen) || input.sameDaySeen.some((x) => typeof x !== 'string'))) {
    return err('invalid_input', { field: 'sameDaySeen', reason: 'a list of takings ids' }) as Err;
  }
  const register = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(register)) return register as Err;
  if (register.archived) return err('register_archived', { registerId: register.id }) as Err;

  const warnings: string[] = [];
  // ka-law-month-total (k18): one figure for several days warns; a month is refused without a reason.
  const spanDays = daysBetween(input.day, dayTo) + 1;
  const spanMode = cashSetting<string>(ctx, 'cash.takings_span');
  const reason = typeof input.spanReason === 'string' ? input.spanReason.trim() : '';
  if (spanDays > 1 && spanMode !== 'free') {
    if (spanMode === 'never' && reason === '') return err('takings_span_refused', { day: input.day, dayTo, spanDays, setting: 'cash.takings_span', override: 'spanReason' }) as Err;
    if (spanMode === 'day' && spanDays >= MONTH_SPAN_DAYS && reason === '') {
      return err('takings_span_month', { day: input.day, dayTo, spanDays, reason: 'a whole month booked as one figure fails a VAT audit (BVGer A-5892/2018 E. 3.1)', override: 'spanReason' }) as Err;
    }
    warnings.push(
      spanDays >= MONTH_SPAN_DAYS
        ? `takings_span_month: ${spanDays} days booked as one figure (${input.day} to ${dayTo}), reason: ${reason}. A month as one figure fails a VAT audit (BVGer A-5892/2018)`
        : `takings_span_several_days: ${spanDays} days booked as one figure (${input.day} to ${dayTo}); the cash book wants one entry per day`,
    );
  }

  // ka-use-takings (cash.takings_same_day): takings already standing (not reversed) on this Kasse for an overlapping
  // day range would count the same turnover twice. warn (default) books with a warning naming the earlier takings
  // (two shifts on one Kasse are legitimate); refuse turns it away. A replay of the same key never reaches here.
  const standing = overlappingTakings(ctx, register.id, input.day, dayTo);
  const [sameDay] = standing;
  if (sameDay !== undefined) {
    if (cashSetting<string>(ctx, 'cash.takings_same_day') === 'refuse') {
      return err('takings_same_day', {
        registerId: register.id, day: input.day, dayTo, takingsId: sameDay.id, entryId: sameDay.entry_id, setting: 'cash.takings_same_day',
        reason: 'takings for this day already stand on this Kasse: correct them with reverse_entry on their entryId, then book the day again',
      }) as Err;
    }
    const seen = input.sameDaySeen;
    const unseen = seen === undefined ? [] : standing.filter((x) => !seen.includes(x.id));
    if (unseen.length > 0) {
      return err('takings_same_day_new', {
        registerId: register.id, day: input.day, dayTo, takings: unseen.map((x) => ({ takingsId: x.id, entryId: x.entry_id, day: x.day, dayTo: x.day_to })),
        reason: 'other takings of this day were booked on this Kasse meanwhile, nothing is booked: look at them, then send again with their ids in sameDaySeen if both stand',
      }) as Err;
    }
    warnings.push(
      `takings_same_day: takings ${sameDay.id} (${sameDay.day} to ${sameDay.day_to}) already stand on this Kasse for an overlapping day; check that the turnover is not booked twice`,
    );
  }

  // The lines: a gross per VAT code, split once by the engine.
  const method = methodOn(ctx, dayTo).method;
  const saldoAccounts = (() => {
    if (!taxedByFlatRate(method)) return null;
    const g = generationOn(ctx, dayTo);
    if (g === null || g.activities.length === 0) return null;
    return new Set(g.activities.flatMap((a) => a.accounts.map((acc) => acc.accountId)));
  })();
  const lines: PlannedLine[] = [];
  let notRegisteredWarned = false;
  for (const [i, l] of input.lines.entries()) {
    if (l === null || typeof l !== 'object') return err('invalid_input', { field: `lines[${i}]` }) as Err;
    if (!Number.isSafeInteger(l.grossMinor) || l.grossMinor === 0) return err('invalid_input', { field: `lines[${i}].grossMinor`, reason: 'a non-zero integer in Rappen' }) as Err;
    const acc = revenueAccount(ctx, l.revenueAccountId);
    if (isErrValue(acc)) {
      const { ok: _ok, error: _error, ...detail } = acc as unknown as Record<string, unknown>;
      void _ok;
      void _error;
      return err(acc.error, { ...detail, position: i }) as Err;
    }
    if (saldoAccounts !== null && !saldoAccounts.has(acc.id)) {
      return err('saldo_activity_unknown', { position: i, account: acc.number, reason: 'under the Saldo method each revenue account belongs to an approved Tätigkeit (MWSTV Art. 84 Abs. 3); assign it with vat_configure' }) as Err;
    }
    if (method === 'none') {
      if (!notRegisteredWarned && (l.taxCode !== undefined || (l.rate !== undefined && ratePercentOf(String(l.rate)) !== 0))) {
        warnings.push('not_vat_registered: the book is not registered for VAT, so the takings book gross without a tax code');
        notRegisteredWarned = true;
      }
      lines.push({ position: i, taxCode: null, rateBp: 0, grossMinor: l.grossMinor, netMinor: l.grossMinor, taxMinor: 0, revenueAccountId: acc.id, revenueAccountNumber: acc.number });
      continue;
    }
    let code: string | null;
    if (typeof l.taxCode === 'string' && l.taxCode !== '') {
      code = l.taxCode;
    } else if (l.rate !== undefined) {
      const pct = ratePercentOf(String(l.rate));
      if (pct === null) return err('invalid_input', { field: `lines[${i}].rate`, reason: 'a VAT rate in percent' }) as Err;
      code = codeForRate(ctx, Math.round(pct * 100), dayTo);
      if (code === null) return err('rate_unknown_on_day', { position: i, rate: pct, day: dayTo, reason: 'no active sales tax code has this rate on the day; name the taxCode' }) as Err;
    } else {
      return err('invalid_input', { field: `lines[${i}]`, reason: 'taxCode or rate' }) as Err;
    }
    const split = computeLineTax(ctx, { amountMinor: Math.abs(l.grossMinor), amountIsGross: true, taxCode: code, supplyDate: dayTo });
    if (!split.ok) return err((split as Err).error, { position: i, taxCode: code }) as Err;
    const kind = split.kind as string;
    if (kind !== 'output' && kind !== 'zero' && kind !== 'exempt') return err('tax_code_not_a_sale', { position: i, taxCode: code, kind }) as Err;
    const sign = l.grossMinor < 0 ? -1 : 1;
    lines.push({
      position: i,
      taxCode: code,
      rateBp: split.rateBp as number,
      grossMinor: l.grossMinor,
      netMinor: sign * (split.netMinor as number),
      taxMinor: sign * (split.taxMinor as number),
      revenueAccountId: acc.id,
      revenueAccountNumber: acc.number,
    });
  }

  // The tenders.
  const base = baseCurrency(ctx);
  const tenders: PlannedTender[] = [];
  for (const [i, t] of input.tenders.entries()) {
    if (t === null || typeof t !== 'object' || !isTender(t.tender)) return err('invalid_input', { field: `tenders[${i}].tender`, reason: 'cash, card, twint or voucher' }) as Err;
    if (t.tender === 'voucher' && cashSetting<string>(ctx, 'vouchers.enabled') !== 'on') return err('vouchers_off', { position: i, setting: 'vouchers.enabled' }) as Err;
    const currency = typeof t.currency === 'string' && t.currency !== '' ? t.currency.toUpperCase() : base;
    let amountMinor: number;
    let foreignMinor: number | null = null;
    let accountView: { accountId: string | null; accountNumber: string; willCreate: boolean } | Err;
    if (currency !== base) {
      // ka-use-fx-tender (k22): euro at the shop's day rate, change in francs, the euro counted apart.
      if (cashSetting<string>(ctx, 'cash.foreign_tender') !== 'eur') return err('foreign_tender_off', { position: i, currency, setting: 'cash.foreign_tender' }) as Err;
      if (currency !== 'EUR' || t.tender !== 'cash') return err('invalid_input', { field: `tenders[${i}].currency`, reason: 'only a cash tender in EUR' }) as Err;
      if (!Number.isSafeInteger(t.foreignMinor) || (t.foreignMinor as number) <= 0) return err('invalid_input', { field: `tenders[${i}].foreignMinor`, reason: 'the euro taken, a positive integer in cents' }) as Err;
      if (typeof input.fxRate !== 'string') return err('invalid_input', { field: 'fxRate', reason: "the shop's day rate, CHF per euro, as a decimal string" }) as Err;
      const chf = convertAtRate(t.foreignMinor as number, input.fxRate);
      if (chf === null) return err('invalid_input', { field: 'fxRate', reason: 'a positive decimal with at most six places' }) as Err;
      if (t.amountMinor !== undefined && t.amountMinor !== chf) return err('fx_amount_mismatch', { position: i, statedMinor: t.amountMinor, convertedMinor: chf }) as Err;
      amountMinor = chf;
      foreignMinor = t.foreignMinor as number;
      const eur = eurRegister(ctx);
      if (eur === null) warnings.push('no_eur_register: no Kasse in EUR exists, so the euro are booked on the default Kasse at the day rate');
      accountView = previewTenderAccount(ctx, 'cash', eur ?? register);
    } else {
      if (!Number.isSafeInteger(t.amountMinor) || t.amountMinor === 0) return err('invalid_input', { field: `tenders[${i}].amountMinor`, reason: 'a non-zero integer in Rappen' }) as Err;
      amountMinor = t.amountMinor as number;
      accountView = previewTenderAccount(ctx, t.tender, register);
    }
    if (isErrValue(accountView)) return accountView;
    const voucherNumber = typeof t.voucherNumber === 'string' && t.voucherNumber.trim() !== '' ? t.voucherNumber.trim().slice(0, 60) : null;
    tenders.push({ position: i, tender: t.tender, amountMinor, ...accountView, currency, foreignMinor, voucherNumber });
  }

  const grossMinor = lines.reduce((s, l) => s + l.grossMinor, 0);
  const tendersMinor = tenders.reduce((s, t) => s + t.amountMinor, 0);
  if (grossMinor !== tendersMinor) return err('tenders_do_not_match', { grossMinor, tendersMinor, differenceMinor: tendersMinor - grossMinor }) as Err;
  return {
    register,
    day: input.day,
    dayTo,
    spanDays,
    lines,
    tenders,
    grossMinor,
    netMinor: lines.reduce((s, l) => s + l.netMinor, 0),
    taxMinor: lines.reduce((s, l) => s + l.taxMinor, 0),
    vatMethod: method,
    sameDayTakings: standing.map((x) => x.id),
    warnings,
  };
}

/** A signed amount on its side: positive is Soll, negative is Haben. */
function sided(account: string, signedMinor: number, extra: Partial<LineInput> = {}): LineInput {
  return signedMinor > 0 ? { account, debit: signedMinor, ...extra } : { account, credit: 0 - signedMinor, ...extra };
}

/** The journal lines of a plan, with the tender accounts given (preview: by number; write: by resolved id). */
function journalLinesOf(plan: TakingsPlan, tenderAccount: (t: PlannedTender) => string, vatAccount: string): LineInput[] {
  const out: LineInput[] = [];
  for (const t of plan.tenders) out.push(sided(tenderAccount(t), t.amountMinor));
  for (const l of plan.lines) {
    out.push(sided(l.revenueAccountId, 0 - l.netMinor, l.taxCode === null ? {} : { taxCode: l.taxCode, taxAmount: Math.abs(l.taxMinor) }));
    if (l.taxMinor !== 0) out.push(sided(vatAccount, 0 - l.taxMinor));
  }
  return out;
}

export function previewCashTakings(ctx: WorkspaceContext, input: TakingsInput): Result {
  const plan = planTakings(ctx, input);
  if (isErrValue(plan)) return plan;
  const journal = journalLinesOf(plan, (t) => t.accountId ?? `new:${t.accountNumber}`, '2200');
  return ok({
    registerId: plan.register.id,
    day: plan.day,
    dayTo: plan.dayTo,
    spanDays: plan.spanDays,
    vatMethod: plan.vatMethod,
    grossMinor: plan.grossMinor,
    netMinor: plan.netMinor,
    taxMinor: plan.taxMinor,
    lines: plan.lines,
    tenders: plan.tenders,
    journalLines: journal,
    sameDayTakings: plan.sameDayTakings,
    warnings: plan.warnings,
  });
}

/** A refusal raised inside the write: the transaction rolls back and nothing is memoised. */
class TakingsAbort extends Error {
  constructor(readonly result: Err) {
    super(String(result.error));
  }
}

/** True while a PERSON's approval of a Vorschlag is replaying (not an agent seat on a standing grant). */
function personApproving(): boolean {
  const all = approvingActionIds().length;
  return all > 0 && all > approvingIdsUnder('grant').length + approvingIdsUnder('owner_word').length;
}

function accountIdByNumber(ctx: WorkspaceContext, number: string): string | undefined {
  return (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string } | undefined)?.id;
}

export function postCashTakings(outer: WorkspaceContext, input: TakingsInput): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.trim() === '') return err('invalid_input', { field: 'idempotencyKey' });
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'post_cash_takings');
  if (replay !== undefined) return replay;
  // ka-mcp-photo-z: the agent drafts takings from a Z report; it never posts them itself.
  if (typeof input.zReportFileId === 'string' && isGovernedSeat(ctx.store, ctx.actor) && !personApproving()) {
    return err('agent_never_posts_takings', { reason: 'the agent proposes the takings of a Z report; a person approves them' });
  }
  const files = input.fileIds ?? [];
  if (!Array.isArray(files) || files.length > TAKINGS_FILES_MAX || files.some((f) => typeof f !== 'string' || f === '')) {
    return err('invalid_input', { field: 'fileIds', reason: `at most ${TAKINGS_FILES_MAX} file ids` });
  }
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'post_cash_takings', () => {
      // Planned under the write lock: takings another process books cannot come between the check of the day and the entry.
      const plan = planTakings(ctx, input);
      if (isErrValue(plan)) throw new TakingsAbort(plan);
      const register = ensureRegister(ctx, plan.register.id === 'default' ? undefined : plan.register.id);
      if (isRegisterRejection(register)) throw new TakingsAbort(register as Err);
      const eur = plan.tenders.some((t) => t.foreignMinor !== null) ? eurRegister(ctx) : null;
      const accounts = new Map<number, string>();
      for (const t of plan.tenders) {
        const reg = t.foreignMinor !== null && eur !== null ? eur : register;
        const acc = resolveTenderAccount(ctx, t.tender, reg);
        if (isAccountRejection(acc)) throw new TakingsAbort(acc as Err);
        accounts.set(t.position, acc.id);
      }
      const vatAccount = accountIdByNumber(ctx, '2200');
      if (vatAccount === undefined && plan.taxMinor !== 0) throw new TakingsAbort(err('vat_account_missing', { account: '2200' }) as Err);
      const lines = journalLinesOf(plan, (t) => accounts.get(t.position) as string, vatAccount ?? '');
      const description = (input.text?.trim() || (plan.spanDays > 1 ? `Tagesumsatz ${plan.day} bis ${plan.dayTo}` : `Tagesumsatz ${plan.day}`)).slice(0, TEXT_MAX);
      const posted = postEventInternalChecked(ctx, 'cash takings posted', { date: plan.dayTo, description, lines, source: 'manual', idempotencyKey: key }, 'post_cash_takings_internal');
      if (!posted.ok) throw new TakingsAbort(posted as Err);
      const id = ctx.ids.next('takings');
      const at = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO cash_takings (id, workspace_id, register_id, day, day_to, entry_id, gross_minor, net_minor, tax_minor, text, span_reason,
                                     z_report_file_id, fx_rate, idempotency_key, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id, ctx.workspaceId, register.id, plan.day, plan.dayTo, posted.entryId, plan.grossMinor, plan.netMinor, plan.taxMinor,
          input.text ?? null, plan.spanDays > 1 && input.spanReason ? input.spanReason.trim().slice(0, TEXT_MAX) : null,
          input.zReportFileId ?? null, plan.tenders.some((t) => t.foreignMinor !== null) ? (input.fxRate ?? null) : null, key, ctx.actor, at,
        );
      const lineStmt = ctx.store.db.prepare(
        `INSERT INTO cash_takings_line (id, workspace_id, takings_id, position, tax_code, rate_bp, gross_minor, net_minor, tax_minor, revenue_account_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const l of plan.lines) lineStmt.run(ctx.ids.next('takline'), ctx.workspaceId, id, l.position, l.taxCode, l.rateBp, l.grossMinor, l.netMinor, l.taxMinor, l.revenueAccountId);
      const tenderStmt = ctx.store.db.prepare(
        `INSERT INTO cash_takings_tender (id, workspace_id, takings_id, position, tender, amount_minor, account_id, currency, foreign_minor, voucher_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const t of plan.tenders) {
        tenderStmt.run(ctx.ids.next('taktender'), ctx.workspaceId, id, t.position, t.tender, t.amountMinor, accounts.get(t.position), t.currency, t.foreignMinor, t.voucherNumber);
      }
      // The Belege (and the Z report) ride on the entry: the OR 958f retention floor follows the booking.
      const toLink = [...new Set([...files, ...(typeof input.zReportFileId === 'string' ? [input.zReportFileId] : [])])];
      for (const fileId of toLink) {
        const linked = linkFile(ctx, { fileId, entityKind: 'journal_entry', entityId: posted.entryId });
        if (!linked.ok) throw new TakingsAbort(linked as Err);
      }
      ctx.audit.record({ entityKind: 'cash_takings', entityId: id, action: plan.spanDays > 1 && input.spanReason ? 'create_span_override' : 'create', actor: ctx.actor, at });
      const view = readTakings(ctx, id);
      return ok({ takings: view, entryId: posted.entryId, warnings: plan.warnings });
    });
  } catch (e) {
    if (e instanceof TakingsAbort) return e.result;
    throw e;
  }
}

// --- reads -----------------------------------------------------------------------------------------

export interface TakingsView {
  id: string;
  registerId: string;
  day: string;
  dayTo: string;
  entryId: string;
  /** `posted`, or `reversed` once a reversing entry stands against it. */
  entryStatus: 'posted' | 'reversed';
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  text: string | null;
  spanReason: string | null;
  zReportFileId: string | null;
  fxRate: string | null;
  lines: { taxCode: string | null; rateBp: number; grossMinor: number; netMinor: number; taxMinor: number; revenueAccountId: string }[];
  tenders: { tender: string; amountMinor: number; accountId: string; currency: string; foreignMinor: number | null; voucherNumber: string | null }[];
  createdBy: string;
  createdAt: string;
}

interface TakingsRow {
  id: string;
  register_id: string;
  day: string;
  day_to: string;
  entry_id: string;
  gross_minor: number;
  net_minor: number;
  tax_minor: number;
  text: string | null;
  span_reason: string | null;
  z_report_file_id: string | null;
  fx_rate: string | null;
  created_by: string;
  created_at: string;
  reversed: number;
}

const TAKINGS_SELECT = `SELECT t.id, t.register_id, t.day, t.day_to, t.entry_id, t.gross_minor, t.net_minor, t.tax_minor, t.text, t.span_reason,
         t.z_report_file_id, t.fx_rate, t.created_by, t.created_at,
         EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = t.workspace_id AND r.reverses_entry_id = t.entry_id) AS reversed
    FROM cash_takings t`;

function toView(ctx: WorkspaceContext, row: TakingsRow): TakingsView {
  const lines = ctx.store.db
    .prepare('SELECT tax_code, rate_bp, gross_minor, net_minor, tax_minor, revenue_account_id FROM cash_takings_line WHERE workspace_id = ? AND takings_id = ? ORDER BY position')
    .all(ctx.workspaceId, row.id) as { tax_code: string | null; rate_bp: number; gross_minor: number; net_minor: number; tax_minor: number; revenue_account_id: string }[];
  const tenders = ctx.store.db
    .prepare('SELECT tender, amount_minor, account_id, currency, foreign_minor, voucher_number FROM cash_takings_tender WHERE workspace_id = ? AND takings_id = ? ORDER BY position')
    .all(ctx.workspaceId, row.id) as { tender: string; amount_minor: number; account_id: string; currency: string; foreign_minor: number | null; voucher_number: string | null }[];
  return {
    id: row.id,
    registerId: row.register_id,
    day: row.day,
    dayTo: row.day_to,
    entryId: row.entry_id,
    entryStatus: row.reversed === 1 ? 'reversed' : 'posted',
    grossMinor: row.gross_minor,
    netMinor: row.net_minor,
    taxMinor: row.tax_minor,
    text: row.text,
    spanReason: row.span_reason,
    zReportFileId: row.z_report_file_id,
    fxRate: row.fx_rate,
    lines: lines.map((l) => ({ taxCode: l.tax_code, rateBp: l.rate_bp, grossMinor: l.gross_minor, netMinor: l.net_minor, taxMinor: l.tax_minor, revenueAccountId: l.revenue_account_id })),
    tenders: tenders.map((t) => ({ tender: t.tender, amountMinor: t.amount_minor, accountId: t.account_id, currency: t.currency, foreignMinor: t.foreign_minor, voucherNumber: t.voucher_number })),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function readTakings(ctx: WorkspaceContext, id: string): TakingsView | null {
  const row = ctx.store.db.prepare(`${TAKINGS_SELECT} WHERE t.workspace_id = ? AND t.id = ?`).get(ctx.workspaceId, id) as TakingsRow | undefined;
  return row === undefined ? null : toView(ctx, row);
}

/** Every takings record whose day lies in [from, to] (both optional), newest day first. */
export function takingsInRange(ctx: WorkspaceContext, opts: { from?: string; to?: string; registerId?: string }): TakingsView[] {
  const rows = ctx.store.db
    .prepare(
      `${TAKINGS_SELECT} WHERE t.workspace_id = ? AND t.day_to >= ? AND t.day <= ? AND (? IS NULL OR t.register_id = ?)
        ORDER BY t.day DESC, t.created_at DESC, t.id`,
    )
    .all(ctx.workspaceId, opts.from ?? '0000-01-01', opts.to ?? '9999-12-31', opts.registerId ?? null, opts.registerId ?? null) as TakingsRow[];
  return rows.map((r) => toView(ctx, r));
}

export function listCashTakings(ctx: WorkspaceContext, input: { from?: string; to?: string; registerId?: string }): Result {
  if (input.from !== undefined && !isDay(input.from)) return err('invalid_input', { field: 'from', reason: 'YYYY-MM-DD' });
  if (input.to !== undefined && !isDay(input.to)) return err('invalid_input', { field: 'to', reason: 'YYYY-MM-DD' });
  return ok({ takings: takingsInRange(ctx, input) });
}

export { isDay as isTakingsDay };
