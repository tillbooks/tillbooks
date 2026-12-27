/**
 * D243 R02, THE KASSENSTURZ: `record_cash_count`, `confirm_cash_count`, `cash_count_expected`, `list_cash_counts`.
 *
 * The expected cash (Sollbestand) is the POSTED balance of the Kasse's ledger account up to the count's business day
 * (`day.ts`). A count stores counted, expected and the difference as an APPEND-ONLY row (ka-count-locked), and posts
 * a difference as its OWN A02 entry dated the business day (ka-count-diff-post): a shortfall `cash.difference_account`
 * (6700) an Kasse, a surplus Kasse an the same account (or `cash.surplus_account` 3600 under `split_in_out`), both
 * WITHOUT VAT (ESTV MBI 06 Ziff. 3.5: a shortfall never reduces turnover; a surplus is not turnover unless it clearly
 * is an unrecorded sale). The one exception (ka-count-diff-vat) is the per-call override `surplusAsSale: { reason }`
 * (or `cash.difference_vat=surplus_as_turnover`): the surplus books gross on `cash.surplus_sale_account` with
 * `cash.surplus_sale_tax_code`, its output tax on 2200, the reason stored and audited. A correction is a NEW count
 * (`correctsCountId`); a count is reversed by `reverse_cash_count` (D248, on its own day).
 *
 * D248, a count dated BEFORE a later count of the same Kasse (`cash.backdated_count`): the later count stated what
 * was in the Kasse on its day and corrected the books to it, measured against a Soll that held nothing of this
 * day, so a difference booked here would either correct the same money twice or make the later count wrong (money
 * finding d, 26.11.2026). A later count is one that EXISTS and is not reversed, whatever its difference.
 * `writeCashCount` is the one write path of every count verb, so the guard sits there: refused by default
 * (`later_count_exists`), or under `allow_with_reason` stored with an audited `overrideReason` and booking nothing,
 * except across a fiscal year or a closed period (`later_count_other_period`). The remedy is `reverse_cash_count`,
 * newest first: it reverses the count's difference ON THE COUNT'S OWN DAY and marks it reversed.
 *
 * Idempotent per key: the verb memoises under its own scope; its inner posting carries a MINTED key, so no caller
 * can claim it first. A refusal is thrown out of the memo (`CountAbort`) and never memoised.
 */
import { samePerson } from '../../access/capability.js';
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { markDifferenceLine } from '../../ledger/postEntry.js';
import { reverseOwnedEntry } from '../../ledger/reverseEntry.js';
import { resolveFxRate, baseCurrencyOf } from '../../fx/rates.js';
import { convertMinor } from '../../fx/rateMath.js';
import { reversalChainOf } from '../../ledger/reversalChain.js';
import { assertOpenForLines, linesOfEntry } from '../../ledger/vatTouch.js';
import type { LineInput } from '../../ledger/postEntry.js';
import { computeLineTax } from '../../vat/applyVat.js';
import { outsideVatDuty } from '../../vat/saldoGenerations.js';
import { fiscalYearEnd } from '../../files/retention.js';
import { uploadFileBytes } from '../../files/files.js';
import { ensureRegister, isRegisterRejection, listRegisters, resolveRegister } from '../registers.js';
import { requiredCapabilitiesFor } from '../../access/actionCapabilities.js';
import type { CashRegister } from '../registers.js';
import { findAccountByNumber } from '../accounts.js';
import { cashSetting } from '../settings.js';
import { businessDayOf, isIsoDay, sumDenominations } from './day.js';
import { cashBalanceAt, isForeignKasse, unstatedBaseUpTo } from '../book/balance.js';
import { CountAbort, closedDaysFrom, humanOnlyRefusal, isDayClosed, optionalReason } from './state.js';
import { chf, swissDay, textPdf } from './pdf.js';
import { bookedEntryId, countById, countsBetween, isBooked, placeOf, standingAfterNewCount, standingCountsOfDay } from './standing.js';
import type { CashCountView } from './standing.js';
import { postEvent } from '../../ledger/postingRules/door.js';

export type { CashCountView } from './standing.js';
export { countById, countsBetween } from './standing.js';

function today(ctx: WorkspaceContext): string {
  return businessDayOf(ctx, ctx.clock.now());
}

function resolveDay(ctx: WorkspaceContext, v: unknown): string | Err {
  if (v === undefined || v === null || v === '') return today(ctx);
  if (!isIsoDay(v)) return err('invalid_input', { field: 'day' });
  if (v > today(ctx)) return err('day_in_future', { day: v, today: today(ctx) });
  return v;
}

// --- cash_count_expected -----------------------------------------------------------------------------------------

/**
 * ka-count-blind: is what the books expect still withheld from the counter of this day? D248: only a STANDING count of
 * the day ends the withholding; a reversed count counted nothing.
 */
function countIsBlind(ctx: WorkspaceContext, register: CashRegister, day: string): boolean {
  return cashSetting<boolean>(ctx, 'cash.blind_count') === true && (register.implicit || standingCountsOfDay(ctx, register.id, day).length === 0);
}

/** ka-count-expected / ka-count-blind: the expected balance for the form, withheld while blind and not yet counted. */
export function cashCountExpected(ctx: WorkspaceContext, input: { registerId?: unknown; day?: unknown }): Result {
  const register = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(register)) return register;
  const day = resolveDay(ctx, input.day);
  if (typeof day !== 'string') return day;
  const blind = cashSetting<boolean>(ctx, 'cash.blind_count') === true;
  const counted = register.implicit ? [] : standingCountsOfDay(ctx, register.id, day);
  const withheld = countIsBlind(ctx, register, day);
  return ok({
    registerId: register.id,
    businessDay: day,
    blind,
    expectedMinor: withheld ? null : cashBalanceAt(ctx, register, day),
    currency: register.currency,
    ...(withheld ? {} : unstatedFacts(ctx, register, day)),
    countForm: String(cashSetting<string>(ctx, 'cash.count_form')),
    dayClosed: register.implicit ? false : isDayClosed(ctx, register.id, day),
    counts: counted.length,
  });
}

/** A foreign Kasse with lines in another currency on its account: what they are, for the form and the refusal. */
function unstatedFacts(ctx: WorkspaceContext, register: CashRegister, day: string): { unstated?: { netBaseMinor: number; baseCurrency: string; entryIds: readonly string[] } } {
  const u = unstatedBaseUpTo(ctx, register, day);
  return u.netBaseMinor === 0 ? {} : { unstated: { netBaseMinor: u.netBaseMinor, baseCurrency: baseCurrencyOf(ctx), entryIds: u.entryIds } };
}

/**
 * A difference found in a foreign Kasse whose account holds francs nobody said the euros of (`unstatedBaseUpTo`): it may
 * be those euros and no difference at all, so nothing is booked on a guess. A difference that is real all the same goes
 * through with `overrideReason`, which is stored on the count and audited.
 */
function refuseUnstated(ctx: WorkspaceContext, register: CashRegister, p: PreparedCount, measured: { differenceMinor?: number }): boolean {
  const { unstated } = unstatedFacts(ctx, register, p.day);
  if (unstated === undefined) return false;
  if (p.overrideReason !== null) return true;
  throw new CountAbort(
    err('cash_currency_unstated', {
      registerId: register.id,
      day: p.day,
      currency: register.currency,
      ...measured,
      baseCurrency: unstated.baseCurrency,
      entryIds: unstated.entryIds,
      ...(measured.differenceMinor === undefined ? {} : { netBaseMinor: unstated.netBaseMinor }),
      field: 'overrideReason',
      reason: `the account of this Kasse in ${register.currency} holds ${unstated.baseCurrency} lines that do not say how much ${register.currency} moved, so the difference may be theirs: reverse the entries named and book them in ${register.currency} (a false difference of an earlier count is reversed with reverse_cash_count, cash_differences names it), then count again; or give overrideReason when the difference is real`,
    }),
  );
}

// --- list_cash_counts --------------------------------------------------------------------------------------------

export function listCashCounts(ctx: WorkspaceContext, input: { registerId?: unknown; from?: unknown; to?: unknown }): Result {
  let registerId: string | null = null;
  if (input.registerId !== undefined && input.registerId !== null && input.registerId !== '') {
    const register = resolveRegister(ctx, input.registerId);
    if (isRegisterRejection(register)) return register;
    registerId = register.id;
  }
  const from = input.from === undefined ? '0000-01-01' : input.from;
  const to = input.to === undefined ? '9999-12-31' : input.to;
  if (!isIsoDay(from) && from !== '0000-01-01') return err('invalid_input', { field: 'from' });
  if (!isIsoDay(to) && to !== '9999-12-31') return err('invalid_input', { field: 'to' });
  return ok({ counts: countsBetween(ctx, registerId, String(from), String(to)) });
}

// --- record_cash_count -------------------------------------------------------------------------------------------

export interface RecordCashCountInput {
  registerId?: unknown;
  day?: unknown;
  denominations?: unknown;
  countedMinor?: unknown;
  reason?: unknown;
  surplusAsSale?: unknown;
  correctsCountId?: unknown;
  overrideReason?: unknown;
  idempotencyKey?: unknown;
}

interface PreparedCount {
  day: string;
  counted: number;
  denominations: Record<string, number> | null;
  reason: string | null;
  saleReason: string | null;
  correctsCountId: string | null;
  /** D248: the per-call reason that lets a count dated before a later count through under `allow_with_reason`. */
  overrideReason: string | null;
}

/** The input checks, nothing written (also the pre-draft check of the dial). */
export function prepareCashCount(ctx: WorkspaceContext, input: RecordCashCountInput): PreparedCount | Err {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const day = resolveDay(ctx, input.day);
  if (typeof day !== 'string') return day;
  let denominations: Record<string, number> | null = null;
  let counted: number | null = null;
  if (input.denominations !== undefined && input.denominations !== null) {
    const summed = sumDenominations(input.denominations);
    if ('invalid' in summed) return err('invalid_denomination', { denomination: summed.invalid });
    denominations = summed.normalised;
    counted = summed.totalMinor;
  }
  if (input.countedMinor !== undefined && input.countedMinor !== null) {
    if (typeof input.countedMinor !== 'number' || !Number.isSafeInteger(input.countedMinor) || input.countedMinor < 0) {
      return err('invalid_input', { field: 'countedMinor' });
    }
    if (counted !== null && counted !== input.countedMinor) {
      return err('count_total_mismatch', { countedMinor: input.countedMinor, denominationsMinor: counted });
    }
    counted = input.countedMinor;
  }
  if (counted === null) return err('invalid_input', { field: 'countedMinor', reason: 'give denominations or countedMinor' });
  const reason = optionalReason(input.reason);
  if (reason === 'invalid') return err('invalid_input', { field: 'reason' });
  let saleReason: string | null = null;
  if (input.surplusAsSale !== undefined && input.surplusAsSale !== null) {
    const s = input.surplusAsSale as { reason?: unknown };
    if (typeof s !== 'object') return err('invalid_input', { field: 'surplusAsSale' });
    const r = optionalReason(s.reason);
    if (r === 'invalid' || r === null) return err('reason_required', { field: 'surplusAsSale.reason' });
    saleReason = r;
  }
  let correctsCountId: string | null = null;
  if (input.correctsCountId !== undefined && input.correctsCountId !== null) {
    if (typeof input.correctsCountId !== 'string') return err('invalid_input', { field: 'correctsCountId' });
    const corrected = countById(ctx, input.correctsCountId);
    if (corrected === undefined) return err('not_found', { countId: input.correctsCountId });
    correctsCountId = corrected.id;
  }
  const overrideReason = optionalReason(input.overrideReason);
  if (overrideReason === 'invalid') return err('invalid_input', { field: 'overrideReason' });
  return { day, counted, denominations, reason, saleReason, correctsCountId, overrideReason };
}

function accountOfType(ctx: WorkspaceContext, settingKey: string, types: readonly string[]): { id: string; number: string } | Err {
  const number = String(cashSetting<string>(ctx, settingKey));
  const acc = findAccountByNumber(ctx, number);
  if (acc === undefined || acc.archived === 1) return err('needs_account', { number, setting: settingKey });
  if (!types.includes(acc.type)) return err('account_type_mismatch', { number, expected: types.join('|'), actual: acc.type, setting: settingKey });
  return { id: acc.id, number: acc.number };
}

/**
 * The difference entry's lines (never VAT on a shortfall), or a refusal. D285 KR2 (US-A01.K31, KR-7): the line on the
 * difference (or surplus, or surplus-as-sale) account is the engine's own difference and carries its mark, so an
 * account rule `required` never refuses or lists the Kassendifferenz; the Kasse line and the VAT line are judged as any.
 */
function differenceLines(ctx: WorkspaceContext, register: CashRegister, day: string, diff: number, asSale: boolean): LineInput[] | Err {
  const kasse = register.ledgerAccountId;
  if (diff < 0) {
    const acc = accountOfType(ctx, 'cash.difference_account', ['expense', 'income']);
    if ('ok' in acc) return acc;
    return [
      markDifferenceLine({ account: acc.id, debit: -diff }),
      { account: kasse, credit: -diff },
    ];
  }
  if (asSale) {
    const revenue = accountOfType(ctx, 'cash.surplus_sale_account', ['income']);
    if ('ok' in revenue) return revenue;
    const taxCode = String(cashSetting<string>(ctx, 'cash.surplus_sale_tax_code'));
    const tax = computeLineTax(ctx, { amountMinor: diff, amountIsGross: true, taxCode, supplyDate: day });
    if (!tax.ok) return tax;
    const t = tax as unknown as { netMinor: number; taxMinor: number; kind: string };
    // Outside the VAT duty the surplus is a sale without VAT.
    if (outsideVatDuty(ctx, day)) return [{ account: kasse, debit: diff }, markDifferenceLine({ account: revenue.id, credit: diff })];
    if (t.kind !== 'output') return err('invalid_tax_code', { taxCode, reason: 'a surplus taxed as a sale needs an output code', setting: 'cash.surplus_sale_tax_code' });
    const lines: LineInput[] = [{ account: kasse, debit: diff }, markDifferenceLine({ account: revenue.id, credit: t.netMinor, taxCode })];
    if (t.taxMinor !== 0) {
      const vat = findAccountByNumber(ctx, '2200');
      if (vat === undefined) return err('needs_account', { number: '2200' });
      lines.push({ account: vat.id, credit: t.taxMinor });
    }
    return lines;
  }
  const split = String(cashSetting<string>(ctx, 'cash.difference_mode')) === 'split_in_out';
  const acc = split ? accountOfType(ctx, 'cash.surplus_account', ['income']) : accountOfType(ctx, 'cash.difference_account', ['expense', 'income']);
  if ('ok' in acc) return acc;
  return [
    { account: kasse, debit: diff },
    markDifferenceLine({ account: acc.id, credit: diff }),
  ];
}

function fiscalYearStart(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?').get(ctx.workspaceId) as { fiscal_year_start: string } | undefined;
  return row?.fiscal_year_start ?? '01-01';
}

export function isFiscalYearEnd(ctx: WorkspaceContext, day: string): boolean {
  return fiscalYearEnd(day, fiscalYearStart(ctx)) === day;
}

/**
 * The count protocol's lines (also `cash_count_protocol`). `comparedIn` names the base currency for a count of a foreign
 * Kasse from before the repair: its Soll and its difference are francs beside a counted amount in euros, and say so.
 */
export function protocolLines(
  register: { name: string; ledgerAccountNumber: string; currency: string },
  foreign: boolean,
  c: Omit<CashCountView, 'protocolFileId' | 'confirmed' | 'confirmedBy' | 'status'> & { confirmedBy?: string | null },
  comparedIn: string | null = null,
): string[] {
  const own = comparedIn === null ? '' : `  ${register.currency}`;
  const compared = comparedIn === null ? '' : `  ${comparedIn}`;
  const lines = [
    'Kassensturzprotokoll',
    '',
    `Kasse:          ${register.name} (Konto ${register.ledgerAccountNumber})`,
    ...(foreign ? [`Währung:        ${register.currency}`] : []),
    `Geschäftstag:   ${swissDay(c.businessDay)}`,
    `Gezählt am:     ${c.countedAt}`,
    `Gezählt von:    ${c.createdBy}`,
    '',
  ];
  if (c.denominations !== null) {
    lines.push('Stückelung        Anzahl        Betrag');
    for (const [face, n] of Object.entries(c.denominations).sort((a, b) => Number(b[0]) - Number(a[0]))) {
      lines.push(`${chf(Number(face)).padStart(10)}  ${String(n).padStart(10)}  ${chf(Number(face) * n).padStart(12)}`);
    }
    lines.push('');
  }
  lines.push(`Gezählt (Ist):   ${chf(c.countedMinor).padStart(12)}${own}`);
  lines.push(`Erwartet (Soll): ${chf(c.expectedMinor).padStart(12)}${compared}`);
  lines.push(`Differenz:       ${chf(c.differenceMinor).padStart(12)}${compared}`);
  if (comparedIn !== null) lines.push(`Hinweis:         Dieser Kassensturz verglich ${register.currency} mit ${comparedIn}. Die Differenz gab es so nicht.`);
  if (c.reason !== null) lines.push(`Begründung:      ${c.reason}`);
  const entry = bookedEntryId(c);
  if (entry !== null) lines.push(`Buchung:         ${entry}`);
  if (c.confirmedBy) lines.push(`Bestätigt von:   ${c.confirmedBy}`);
  return lines;
}

const BACKDATED_SETTING = 'cash.backdated_count';

/**
 * The refusal facts and the remedy as built, for the standing counts after a position (`later`, newest first). They
 * are named in the order they can be reversed: the evidence counts first (they moved no money, so nothing stops their
 * reversal), then the booked ones newest first. Any closed day from the oldest of them on is reopened first.
 */
/**
 * D248 round 7: the ONE act the engine would accept next on the way to a refusal's remedy, so a person, an agent or
 * the Studio is never offered an act that is refused in turn (the round-6 critic, F3 and F4). `act` is that act;
 * when none is possible under the current settings or rights, `actBlocked` names what must change first.
 */
export type CashAct =
  | { readonly verb: 'reverse_cash_count'; readonly registerId: string; readonly registerName: string; readonly countId: string; readonly day: string }
  | { readonly verb: 'reopen_cash_day'; readonly registerId: string; readonly registerName: string; readonly day: string };
/** What must change first: a setting, a locked period, a VAT return that is ready (A03 §3b), or the caller's right (`actCapability` names it). */
export type CashActBlocked = 'cash.day_reopen' | 'period_locked' | 'vat_return_ready' | 'rights';
export interface NextAct {
  readonly act?: CashAct;
  readonly actBlocked?: CashActBlocked;
  /** With `actBlocked: rights`: the right the act needs, as the verb's boundary checks it (`CAPABILITY_FOR_ACTION`). */
  readonly actCapability?: string;
}


function registerNameOf(ctx: WorkspaceContext, registerId: string): string {
  return listRegisters(ctx, { includeArchived: true }).find((r) => r.id === registerId)?.name ?? registerId;
}

/**
 * An act, or `rights` when the caller lacks a right its verb is gated on (round 8, F8). The rights are the verb's own
 * declared gate, read from the registry (`requiredCapabilitiesFor`), never a copy of it.
 */
function offered(ctx: WorkspaceContext, act: CashAct): NextAct {
  const missing = requiredCapabilitiesFor(act.verb, {}).find((capability) => !ctx.capabilities.assert(capability).ok);
  return missing === undefined ? { act } : { actBlocked: 'rights', actCapability: missing };
}

/**
 * Reopening `day` of the Kasse `registerId`: the act (it names its Kasse: run without one, `reopen_cash_day` would
 * reopen the default Kasse, round 8, F7), or blocked under `cash.day_reopen = never` or without `cash.close`.
 */
export function reopenAct(ctx: WorkspaceContext, registerId: string, day: string): NextAct {
  if (String(cashSetting<string>(ctx, 'cash.day_reopen')) === 'never') return { actBlocked: 'cash.day_reopen' };
  return offered(ctx, { verb: 'reopen_cash_day', registerId, registerName: registerNameOf(ctx, registerId), day });
}

/**
 * The first act that `reverse_cash_count` of `count` needs, computed with exactly its own checks in its own order: a
 * booked count waits for the standing counts after it (evidence first, then newest first) and for the evidence that
 * rests on it; then every closed day from its day on is reopened; then a locked period stops it. Undefined `act` and
 * `actBlocked` both: the count no longer stands.
 */
export function nextActToReverse(ctx: WorkspaceContext, count: CashCountView, skip?: string, depth = 0): NextAct {
  const place = placeOf(ctx, count);
  if (place === undefined || depth > 200) return {};
  if (isBooked(count)) {
    // `skip`: a count written in this same refused transaction (the close's inline count), undone with the refusal.
    const later = place.later.filter((c) => c.id !== skip);
    const order = [...later.filter((c) => !isBooked(c)), ...later.filter((c) => isBooked(c))];
    if (order.length > 0) return nextActToReverse(ctx, order[0] as CashCountView, skip, depth + 1);
    const dependents = place.dependents.filter((c) => c.id !== skip);
    if (dependents.length > 0) return nextActToReverse(ctx, dependents[0] as CashCountView, skip, depth + 1);
  }
  const closed = closedDaysFrom(ctx, count.registerId, count.businessDay);
  if (closed.length > 0) return reopenAct(ctx, count.registerId, closed[0] as string);
  // Its entry's own lines decide in a month whose VAT return is filed (D327); evidence books nothing.
  const entryId = bookedEntryId(count);
  const open = assertOpenForLines(ctx, count.businessDay, entryId === null ? [] : linesOfEntry(ctx, entryId));
  if (!open.ok) return { actBlocked: open.error === 'vat_return_ready' ? 'vat_return_ready' : 'period_locked' };
  return offered(ctx, { verb: 'reverse_cash_count', registerId: count.registerId, registerName: registerNameOf(ctx, count.registerId), countId: count.id, day: count.businessDay });
}

/** The next step in words, for a refusal's `reason`: it names exactly the act in `next`, or what must change first. */
export function nextStepText(next: NextAct): string {
  if (next.act?.verb === 'reverse_cash_count') return `next: reverse_cash_count of the count ${next.act.countId} of ${next.act.day} on the Kasse ${next.act.registerName} (${next.act.registerId}) (the engine accepts it now)`;
  if (next.act?.verb === 'reopen_cash_day') return `next: reopen_cash_day ${next.act.day} of the Kasse ${next.act.registerName} (registerId ${next.act.registerId}) with a reason (the engine accepts it now)`;
  if (next.actBlocked === 'rights') return `no act is possible without the right ${next.actCapability ?? ''}: a person who holds it acts, or a person who manages access grants it`;
  if (next.actBlocked === 'cash.day_reopen') return 'no act is possible while cash.day_reopen is never: a person who manages settings sets it to with_reason first';
  if (next.actBlocked === 'vat_return_ready') return 'no act is possible while the VAT return of the period is ready and vat.ready_period_booking is refuse: a person who manages VAT sets it to warn or off first';
  if (next.actBlocked === 'period_locked') return 'no act is possible while the period is locked: a lock somebody set is lifted by a person with the right to manage periods, a closed year stays shut';
  return 'nothing is left to reverse';
}

function laterCountFacts(ctx: WorkspaceContext, registerId: string, day: string, later: readonly CashCountView[]): Record<string, unknown> {
  const order = [...later.filter((c) => !isBooked(c)), ...later.filter((c) => isBooked(c))];
  const first = order[0] as CashCountView;
  const oldest = later[later.length - 1] as CashCountView;
  const reopenDays = closedDaysFrom(ctx, registerId, oldest.businessDay);
  // Under cash.day_reopen = never a closed day stays closed: the remedy then starts with that setting.
  const reopenBlocked = reopenDays.length > 0 && String(cashSetting<string>(ctx, 'cash.day_reopen')) === 'never';
  const next = nextActToReverse(ctx, first);
  const plan = `a later count of this Kasse stands (${first.businessDay}): reverse the later count${later.length > 1 ? 's' : ''} with reverse_cash_count${later.length > 1 ? ' in the order of laterCountIds (a back-dated count that booked nothing first, then newest first)' : ''}${reopenDays.length > 0 ? `, which needs the closed Kassentag${reopenDays.length > 1 ? 'e' : ''} ${reopenDays.join(', ')} reopened first` : ''}, then count this day again`;
  return {
    registerId,
    day,
    laterCountId: first.id,
    laterDay: first.businessDay,
    laterEntryId: first.differenceEntryId,
    laterCountIds: order.map((c) => c.id),
    reopenDays,
    ...(reopenBlocked ? { reopenBlocked: true } : {}),
    ...next,
    setting: BACKDATED_SETTING,
    reason: `${plan}; ${nextStepText(next)}`,
  };
}

function fiscalYearOf(ctx: WorkspaceContext, day: string): string {
  return fiscalYearEnd(day, fiscalYearStart(ctx));
}

export interface RecordedCount {
  readonly count: CashCountView;
  readonly blind: boolean;
}

/**
 * The count's write, run inside the caller's transaction (the close's one-step path calls it too). Throws
 * `CountAbort` on a refusal.
 */
export function writeCashCount(ctx: WorkspaceContext, register: CashRegister, p: PreparedCount): CashCountView {
  if (isDayClosed(ctx, register.id, p.day)) {
    const blocked = String(cashSetting<string>(ctx, 'cash.day_reopen')) === 'never';
    throw new CountAbort(
      err('cash_day_closed', {
        registerId: register.id,
        day: p.day,
        reopenDays: [p.day],
        ...(blocked ? { reopenBlocked: true } : {}),
        ...reopenAct(ctx, register.id, p.day),
        reason: `the Kassentag ${p.day} is closed, so it takes no count; reopened, it does; ${nextStepText(reopenAct(ctx, register.id, p.day))}`,
      }),
    );
  }
  // D248 (i): a standing count later in the order stated the balance of its day and corrected the books to it against
  // a Soll that held nothing of this day. Booking a difference here would correct that money twice, or make it wrong.
  const later = standingAfterNewCount(ctx, register.id, p.day);
  if (later.length > 0) {
    const facts = laterCountFacts(ctx, register.id, p.day, later);
    if (String(cashSetting<string>(ctx, BACKDATED_SETTING)) !== 'allow_with_reason') {
      throw new CountAbort(err('later_count_exists', facts));
    }
    // Posting nothing leaves the difference in the later count's period. Across a fiscal year end or a closed period
    // that is the wrong period, so no reason opens it: the remedy is the reversal.
    const year = fiscalYearOf(ctx, p.day);
    const closedPeriod = [p.day, ...later.map((c) => c.businessDay)].find((d) => !ctx.periods.assertOpen(d).ok) ?? null;
    const otherYear = later.find((c) => fiscalYearOf(ctx, c.businessDay) !== year);
    if (otherYear !== undefined || closedPeriod !== null) {
      throw new CountAbort(
        err('later_count_other_period', {
          ...facts,
          fiscalYearEnd: year,
          ...(otherYear !== undefined ? { laterFiscalYearEnd: fiscalYearOf(ctx, otherYear.businessDay) } : {}),
          ...(closedPeriod !== null ? { closedPeriodDay: closedPeriod } : {}),
          reason: `the later count lies in another fiscal year or a closed period, where no reason may leave this difference: ${String(facts.reason)}`,
        }),
      );
    }
    if (p.overrideReason === null) {
      throw new CountAbort(err('override_reason_required', { ...facts, field: 'overrideReason', reason: `a count dated before a later count needs a reason, which is audited; or ${String(facts.reason)}` }));
    }
    if (p.saleReason !== null) {
      throw new CountAbort(err('invalid_input', { ...facts, field: 'surplusAsSale', reason: 'a count dated before a later count books no difference, so no surplus is taxed' }));
    }
    // D248 round 6: evidence WITH a difference can close its day only once the later counts are reversed, and that
    // needs their closed days reopened. Under cash.day_reopen = never that can never happen: the day would stay open
    // for good. Refused before it is written (a zero difference closes its day, so it passes).
    if (facts.reopenBlocked === true && p.counted !== cashBalanceAt(ctx, register, p.day)) {
      throw new CountAbort(
        err('later_day_sealed', {
          ...facts,
          act: undefined,
          actBlocked: 'cash.day_reopen',
          setting: 'cash.day_reopen',
          reason: `a later count of this Kasse stands on the closed Kassentag ${(facts.reopenDays as string[]).join(', ')}: this count would book nothing and its day could never be closed; ${nextStepText({ actBlocked: 'cash.day_reopen' })}`,
        }),
      );
    }
  }
  // What the allowed back-dated count posts: NOTHING. It stores the counted amount, its Soll (the posted balance up
  // to its own day) and the measured difference as evidence, with no difference entry: the later count's statement
  // of its day stays true, and its correction (if it booked one) stays the one booking of that money. The override
  // reason is stored on the count and audited.
  const backdated = later.length > 0;
  const expected = cashBalanceAt(ctx, register, p.day);
  const diff = p.counted - expected;
  // ka-count-blind: until a count of the day stands, a refusal says what is missing and never how far off the count is,
  // or the counter would read the Soll out of the refusal and count again.
  const measured = countIsBlind(ctx, register, p.day) ? {} : { differenceMinor: diff };
  const vatMode = String(cashSetting<string>(ctx, 'cash.difference_vat'));
  const asSale = !backdated && diff > 0 && (p.saleReason !== null || vatMode === 'surplus_as_turnover');
  if (diff < 0 && p.saleReason !== null) throw new CountAbort(err('shortfall_never_vat', measured));
  const ownReason = p.saleReason ?? p.reason;
  const overUnstated = !backdated && diff !== 0 && refuseUnstated(ctx, register, p, measured);
  const reason = backdated || overUnstated ? (ownReason === null ? p.overrideReason : `${ownReason}; ${p.overrideReason as string}`) : ownReason;
  if (asSale && reason === null) throw new CountAbort(err('reason_required', { field: 'surplusAsSale.reason', ...measured }));
  // A foreign Kasse's difference is booked in its currency at the rate of the day (§H-FX, the store or a refusal); the
  // threshold is a setting in Rappen, so it is compared with the francs. Evidence books nothing and needs no rate.
  const foreign = isForeignKasse(ctx, register);
  let baseDiff = diff;
  if (foreign && diff !== 0) {
    const rate = resolveFxRate(ctx, { currency: register.currency, date: p.day });
    if (rate.ok) baseDiff = convertMinor(diff, rate.resolved.rateScaled);
    else if (!backdated) throw new CountAbort({ ...rate, registerId: register.id, day: p.day, ...measured } as Err);
  }
  const threshold = Number(cashSetting<number>(ctx, 'cash.difference_reason_above_minor'));
  if (threshold > 0 && Math.abs(baseDiff) > threshold && reason === null) {
    throw new CountAbort(err('reason_required', { field: 'reason', ...measured, thresholdMinor: threshold }));
  }
  let entryId: string | null = null;
  if (diff !== 0 && !backdated) {
    const lines = differenceLines(ctx, register, p.day, diff, asSale);
    if (!Array.isArray(lines)) throw new CountAbort(lines);
    const posted = postEvent(ctx, 'cash count difference booked', {
      date: p.day,
      ref: 'Kassensturz',
      description: `${diff < 0 ? 'Kassenfehlbetrag' : 'Kassenüberschuss'} ${register.name} ${swissDay(p.day)}${reason !== null ? `: ${reason}` : ''}`,
      lines,
      ...(foreign ? { currency: register.currency } : {}),
      source: 'manual',
      idempotencyKey: `cashcount:${ctx.ids.next('cdiff')}`,
    });
    if (!posted.ok) throw new CountAbort(posted);
    entryId = String(posted.entryId);
  }
  const id = ctx.ids.next('cashcount');
  const now = ctx.clock.now();
  const view: Omit<CashCountView, 'status'> = {
    id,
    registerId: register.id,
    businessDay: p.day,
    countedAt: now,
    denominations: p.denominations,
    countedMinor: p.counted,
    expectedMinor: expected,
    differenceMinor: diff,
    reason,
    surplusAsSale: asSale,
    differenceEntryId: entryId,
    protocolFileId: null,
    correctsCountId: p.correctsCountId,
    createdBy: ctx.actor,
    confirmed: false,
    confirmedBy: null,
    reversed: false,
    reversalId: null,
  };
  // ka-count-year-end: the count on the fiscal year's last day files its protocol as a Beleg in the E00 store.
  let protocolFileId: string | null = null;
  if (isFiscalYearEnd(ctx, p.day)) {
    const bytes = textPdf('Kassensturzprotokoll', protocolLines(register, foreign, view));
    const stored = uploadFileBytes(ctx, bytes, {
      title: `Kassensturzprotokoll ${register.name} ${swissDay(p.day)}`,
      filename: `kassensturz-${p.day}-${id}.pdf`,
      mime: 'application/pdf',
      tags: ['kassensturz', 'jahresabschluss'],
    });
    if (!stored.ok) throw new CountAbort(stored);
    protocolFileId = String((stored as unknown as { file: { id: string } }).file.id);
  }
  ctx.store.db
    .prepare(
      `INSERT INTO cash_count (id, workspace_id, register_id, business_day, counted_at, denominations_json, counted_minor, expected_minor,
                               difference_minor, reason, surplus_as_sale, difference_entry_id, protocol_file_id, corrects_count_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      register.id,
      p.day,
      now,
      p.denominations === null ? null : JSON.stringify(p.denominations),
      p.counted,
      expected,
      diff,
      reason,
      asSale ? 1 : 0,
      entryId,
      protocolFileId,
      p.correctsCountId,
      ctx.actor,
    );
  ctx.audit.record({ entityKind: 'cash_count', entityId: id, action: 'create', actor: ctx.actor, at: now });
  if (asSale) ctx.audit.record({ entityKind: 'cash_count', entityId: id, action: 'cash.surplus_as_sale', actor: ctx.actor, at: now });
  if (backdated) ctx.audit.record({ entityKind: 'cash_count', entityId: id, action: 'cash.backdated_count_override', actor: ctx.actor, at: now });
  if (overUnstated) ctx.audit.record({ entityKind: 'cash_count', entityId: id, action: 'cash.currency_unstated_override', actor: ctx.actor, at: now });
  // The count as every reader sees it, through the one select (`./standing.ts`).
  return countById(ctx, id) as CashCountView;
}

export function recordCashCount(outer: WorkspaceContext, input: RecordCashCountInput): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.count');
  const gate = humanOnlyRefusal(ctx, 'record_cash_count', input as Record<string, unknown>);
  if (gate) return gate;
  const p = prepareCashCount(ctx, input);
  if ('ok' in p) return p;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, String(input.idempotencyKey), 'record_cash_count', () => {
      const register = ensureRegister(ctx, input.registerId);
      if (isRegisterRejection(register)) throw new CountAbort(register as Err);
      const count = writeCashCount(ctx, register, p);
      const needsConfirm = cashSetting<boolean>(ctx, 'cash.count_second_person') === true;
      return ok({ count, needsConfirmation: needsConfirm, registerId: register.id });
    });
  } catch (x) {
    if (x instanceof CountAbort) return x.refusal;
    throw x;
  }
}

// --- reverse_cash_count (D248) -------------------------------------------------------------------------------------

/** The owner token of a count's difference entry and every storno of it (`OWNED_REVERSAL_SOURCES.manual`). */
export const CASH_COUNT_REVERSAL_OWNER = 'reverse_cash_count';

/**
 * Reverse one count (docs/specs/notes/d248-cash-count-invariant.md). A BOOKED count (it posted a difference entry) is
 * reversed only while it is the last standing count of its Kasse in the order (`later_count_exists`, a same-day count
 * written after it included) and no evidence with a difference rests on it (`dependent_counts_stand`): its difference
 * goes back ON ITS OWN DAY, so the books return to the previous booked count's statement. An EVIDENCE count (no entry
 * of its own: a zero difference, or back-dated under `allow_with_reason`) moved no money: it is reversed whatever
 * stands after it, and posts nothing. Either way the count is marked reversed
 * (`cash_count_reversal`, append-only, once). The day seal and the period are checked before any write.
 *
 * The entries are owned: `reverse_entry` refuses them (`owned_by reverse_cash_count`), and this verb reaches the
 * mirror through `reverseOwnedEntry`. A difference entry reversed raw before that lock existed has its storno
 * cancelled on its own date first, then the difference is reversed on the count's day.
 */
export function reverseCashCount(outer: WorkspaceContext, input: { countId?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result<ReverseCashCountOk> {
  const ctx = withCashRight(outer, 'cash.count');
  const gate = humanOnlyRefusal(ctx, 'reverse_cash_count', input as Record<string, unknown>);
  if (gate) return gate;
  if (typeof input.countId !== 'string' || input.countId.length === 0) return err('invalid_input', { field: 'countId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const reason = optionalReason(input.reason);
  if (reason === 'invalid') return err('invalid_input', { field: 'reason' });
  if (reason === null) return err('reason_required', { field: 'reason' });
  const countId = input.countId;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'reverse_cash_count', () => {
      const count = countById(ctx, countId);
      if (count === undefined) throw new CountAbort(err('not_found', { countId }));
      const place = placeOf(ctx, count);
      if (place === undefined) throw new CountAbort(err('already_reversed', { countId, reversalId: count.reversalId, reason: 'this count is already reversed: nothing is left to do; count the day again if it needs a count' }));
      if (isBooked(count)) {
        if (place.later.length > 0) throw new CountAbort(err('later_count_exists', laterCountFacts(ctx, count.registerId, count.businessDay, place.later)));
        if (place.dependents.length > 0) {
          const days = place.dependents.map((c) => c.businessDay);
          throw new CountAbort(
            err('dependent_counts_stand', {
              countId: count.id,
              registerId: count.registerId,
              day: count.businessDay,
              dependentCountIds: place.dependents.map((c) => c.id),
              dependentDays: days,
              ...nextActToReverse(ctx, place.dependents[0] as CashCountView),
              setting: BACKDATED_SETTING,
              reason: `the count${days.length > 1 ? 's' : ''} of ${days.join(', ')} ${days.length > 1 ? 'were' : 'was'} stored before this one without booking a difference, because this count corrected that money: ${days.length > 1 ? 'they are' : 'it is'} reversed first (no money moves), then this count, then ${days.length > 1 ? 'those days are' : 'that day is'} counted again; ${nextStepText(nextActToReverse(ctx, place.dependents[0] as CashCountView))}`,
            }),
          );
        }
      }
      // The seal and the period come FIRST, before any write and whatever the difference: a zero difference posts
      // nothing, so the posting guard alone would never see a reversal that reaches into a closed day.
      const closedDays = closedDaysFrom(ctx, count.registerId, count.businessDay);
      if (isDayClosed(ctx, count.registerId, count.businessDay) || closedDays.length > 0) {
        throw new CountAbort(
          err('cash_day_closed', {
            registerId: count.registerId,
            day: count.businessDay,
            reopenDays: closedDays,
            ...(String(cashSetting<string>(ctx, 'cash.day_reopen')) === 'never' ? { reopenBlocked: true } : {}),
            ...reopenAct(ctx, count.registerId, closedDays[0] ?? count.businessDay),
            reason: `the count's day or a later Kassentag is closed (${closedDays.join(', ')}), and a reversal on the count's day would move a frozen Z report: each is reopened first; ${nextStepText(reopenAct(ctx, count.registerId, closedDays[0] ?? count.businessDay))}`,
          }),
        );
      }
      const open = ctx.periods.assertOpen(count.businessDay);
      if (!open.ok) throw new CountAbort({ ...(open as Err), actBlocked: 'period_locked' } as Err);
      const entryIds: string[] = [];
      const reverseOn = (entryId: string, date: string): string => {
        const r = reverseOwnedEntry(
          ctx,
          {
            entryId,
            date,
            description: `Korrektur Kassensturz ${swissDay(count.businessDay)}: ${reason}`,
            idempotencyKey: `cashcountrev:${ctx.ids.next('ccrev')}`,
          },
          CASH_COUNT_REVERSAL_OWNER,
        );
        if (!r.ok) throw new CountAbort(r);
        entryIds.push(r.reversalId);
        return r.reversalId;
      };
      const entry = bookedEntryId(count);
      if (entry !== null) {
        const chain = reversalChainOf(ctx, entry);
        const last = chain[chain.length - 1];
        if (last === undefined) throw new CountAbort(err('not_found', { entryId: entry }));
        if (last.depth % 2 === 0) reverseOn(last.entryId, count.businessDay);
        else if (last.date !== count.businessDay) reverseOn(reverseOn(last.entryId, last.date), count.businessDay);
      }
      const id = ctx.ids.next('cashcountrev');
      const now = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO cash_count_reversal (id, workspace_id, count_id, reason, entry_ids_json, reversed_at, reversed_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, count.id, reason, JSON.stringify(entryIds), now, ctx.actor);
      ctx.audit.record({ entityKind: 'cash_count', entityId: count.id, action: 'reverse', actor: ctx.actor, at: now });
      return ok<ReverseCashCountOk>({
        reversal: { id, countId: count.id, reason, entryIds, reversedAt: now, reversedBy: ctx.actor },
        count: countById(ctx, count.id) as CashCountView,
      });
    });
  } catch (x) {
    if (x instanceof CountAbort) return x.refusal;
    throw x;
  }
}

/** What `reverse_cash_count` answers: the reversal row as written and the count, now reversed. */
export type ReverseCashCountOk = {
  readonly reversal: {
    readonly id: string;
    readonly countId: string;
    readonly reason: string;
    /** The entries posted for it, in order (none for a zero difference or an evidence count). */
    readonly entryIds: readonly string[];
    readonly reversedAt: string;
    readonly reversedBy: string;
  };
  readonly count: CashCountView;
};

// --- confirm_cash_count ------------------------------------------------------------------------------------------

export function confirmCashCount(outer: WorkspaceContext, input: { countId?: unknown; idempotencyKey?: unknown }): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.count');
  const gate = humanOnlyRefusal(ctx, 'confirm_cash_count', input as Record<string, unknown>);
  if (gate) return gate;
  if (typeof input.countId !== 'string' || input.countId.length === 0) return err('invalid_input', { field: 'countId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const countId = input.countId;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'confirm_cash_count', () => {
      const count = countById(ctx, countId);
      if (count === undefined) throw new CountAbort(err('not_found', { countId }));
      if (count.confirmed) throw new CountAbort(err('already_confirmed', { countId, confirmedBy: count.confirmedBy }));
      if (samePerson(ctx.store, ctx.workspaceId, count.createdBy, ctx.actor)) throw new CountAbort(err('same_person', { countId, reason: 'a second person confirms the count' }));
      const id = ctx.ids.next('cashconf');
      const now = ctx.clock.now();
      ctx.store.db
        .prepare('INSERT INTO cash_count_confirmation (id, workspace_id, count_id, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, countId, ctx.actor, now);
      ctx.audit.record({ entityKind: 'cash_count', entityId: countId, action: 'confirm', actor: ctx.actor, at: now });
      return ok({ count: countById(ctx, countId) });
    });
  } catch (x) {
    if (x instanceof CountAbort) return x.refusal;
    throw x;
  }
}
