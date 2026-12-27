/**
 * D243 R02, THE TAGESABSCHLUSS: `close_cash_day`, `reopen_cash_day`, `list_cash_days`, `cash_z_report`, and the
 * POSTING GUARD that keeps a closed day closed.
 *
 * A close is an append-only `cash_day_event` (ka-close-day) carrying its Z report frozen as JSON and a gapless
 * number per Kasse and series (ka-close-z, `cash.z_series`); a reopen is a later event with a required reason
 * (ka-close-reopen), and the next close of that day issues a NEW number naming the reopening. Under
 * `cash.close_steps=one` the close takes the count inline; under `two` it needs a stored count of the day
 * (ka-close-end-count). Under `cash.count_second_person` the day's latest count must be confirmed.
 *
 * THE GUARD (`registerPostingGuard`, `../../ledger/postingGuards.ts`): a posting with a line on a Kasse's account
 * dated ON OR BEFORE a closed (not reopened) business day of that Kasse is refused `cash_day_closed`, whatever its
 * source (a reversal included: a correction of a closed day is dated today, or the day is reopened with a reason).
 * A backdated line moves every later closing balance, so a close freezes all earlier dates on its Kasse too. Under `cash.day_close=
 * mandatory` a posting on the Kasse dated after a day with movement that is not closed (since the Kasse's first
 * close) is refused `cash_previous_day_open`. Every other account is untouched; a workspace that never closed a
 * day pays one indexed probe.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { ok, err } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { registerPostingGuard } from '../../ledger/postingGuards.js';
import type { PostingGuardInput } from '../../ledger/postingGuards.js';
import { ensureRegister, isRegisterRejection, resolveRegister } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { TENDER_ACCOUNT_SETTING } from '../tenders.js';
import { cashSetting } from '../settings.js';
import { businessDayOf, isIsoDay, movementDays, previousDay } from './day.js';
import { baseCurrencyOf } from '../../fx/rates.js';
import { convertMinor, parseRate } from '../../fx/rateMath.js';
import { cashBalanceAt, cashMovementOn, isForeignKasse } from '../book/balance.js';
import { CountAbort, closedDaysFrom, dayEvents, humanOnlyRefusal, latestDayEvent, optionalReason, DAY_EVENT_COLUMNS } from './state.js';
import type { DayEventRow } from './state.js';
import { nextActToReverse, nextStepText, prepareCashCount, reopenAct, writeCashCount } from './count.js';
import { carrierOf, lastStandingCountOfDay, leavesDifferenceUnbooked } from './standing.js';
import type { CashCountView } from './standing.js';
import { chf, swissDay, textPdf } from './pdf.js';

// --- the posting guard -------------------------------------------------------------------------------------------

function cashDayGuard(ctx: WorkspaceContext, input: PostingGuardInput): Err | undefined {
  const any = ctx.store.db.prepare('SELECT 1 FROM cash_day_event WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId);
  if (any === undefined) return undefined;
  const accounts = [...new Set(input.lines.map((l) => l.account))];
  if (accounts.length === 0) return undefined;
  const registers = ctx.store.db
    .prepare(`SELECT id, ledger_account_id FROM cash_register WHERE workspace_id = ? AND ledger_account_id IN (${accounts.map(() => '?').join(', ')})`)
    .all(ctx.workspaceId, ...accounts) as { id: string; ledger_account_id: string }[];
  if (registers.length === 0) return undefined;
  const mandatory = String(cashSetting<string>(ctx, 'cash.day_close')) === 'mandatory';
  for (const r of registers) {
    const closed = latestClosedDayFrom(ctx, r.id, input.date);
    if (closed !== null) {
      const reason =
        closed === input.date
          ? 'this Kassentag is closed: date the correction today, or reopen the day with a reason'
          : `a later Kassentag (${closed}) is closed and its frozen Z report carries this balance: date the correction today, or reopen ${closed} with a reason`;
      return err('cash_day_closed', { registerId: r.id, day: closed, postingDate: input.date, reason });
    }
    if (mandatory) {
      const open = previousOpenDay(ctx, r.id, r.ledger_account_id, input.date);
      if (open !== null) return err('cash_previous_day_open', { registerId: r.id, day: open, reason: 'close this earlier Kassentag first (cash.day_close = mandatory)' });
    }
  }
  return undefined;
}

/**
 * The latest business day ON OR AFTER `day` whose latest event is a close (not reopened), or null. A posting dated
 * on or before a closed day moves that day's balance (the running balance carries forward), so it would silently
 * contradict the frozen Z report: the close freezes every earlier date on that Kasse, not only its own day.
 */
function latestClosedDayFrom(ctx: WorkspaceContext, registerId: string, day: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT business_day AS d FROM (
         SELECT business_day, action, ROW_NUMBER() OVER (PARTITION BY business_day ORDER BY at DESC, rowid DESC) AS rn
           FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND business_day >= ?
       ) WHERE rn = 1 AND action = 'close' ORDER BY business_day DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, registerId, day) as { d: string } | undefined;
  return row?.d ?? null;
}

/** Under `mandatory`: the earliest day with movement after the Kasse's last close and before `day` that is not closed. */
function previousOpenDay(ctx: WorkspaceContext, registerId: string, accountId: string, day: string): string | null {
  const last = ctx.store.db
    .prepare(`SELECT MAX(business_day) AS d FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND action = 'close' AND business_day < ?`)
    .get(ctx.workspaceId, registerId, day) as { d: string | null };
  if (last.d === null) return null;
  for (const d of movementDays(ctx, accountId, last.d, previousDay(day))) {
    if (latestDayEvent(ctx, registerId, d)?.action !== 'close') return d;
  }
  return null;
}

registerPostingGuard('cash_day_close', cashDayGuard);

// --- the Z report ------------------------------------------------------------------------------------------------

export interface ZReport {
  readonly zNumber: number;
  readonly zSeries: string;
  readonly registerId: string;
  readonly registerName: string;
  readonly ledgerAccountNumber: string;
  readonly businessDay: string;
  readonly openingMinor: number;
  readonly cashInMinor: number;
  readonly cashOutMinor: number;
  readonly expectedMinor: number;
  readonly countedMinor: number | null;
  readonly differenceMinor: number | null;
  readonly countId: string | null;
  /** D248 round 6: what moved on the Kasse for the day after the count (0 when nothing did). Older reports lack it. */
  readonly afterCountMinor?: number;
  /** A foreign Kasse only: the currency of its own figures, and the one the two takings lists are in (VAT is francs). */
  readonly currency?: string;
  readonly takingsCurrency?: string;
  readonly takingsByTender: readonly { tender: string; accountNumber: string; amountMinor: number }[];
  readonly takingsByRate: readonly { taxCode: string; baseMinor: number; taxMinor: number; grossMinor: number }[];
  readonly voids: number;
  readonly reopenOf: string | null;
  readonly reopenReason: string | null;
  readonly closedAt: string;
  readonly closedBy: string;
}

function accountNumberOf(ctx: WorkspaceContext, id: string): string {
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { number: string } | undefined;
  return row?.number ?? '';
}

/** The day's takings as booked on the Kasse: entries of that day with a line on the Kasse's account. */
function takingsOf(ctx: WorkspaceContext, register: CashRegister, day: string): Pick<ZReport, 'takingsByTender' | 'takingsByRate' | 'voids'> {
  const entries = (
    ctx.store.db
      .prepare(
        `SELECT DISTINCT e.id, e.source FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date = ? AND l.account_id = ?`,
      )
      .all(ctx.workspaceId, day, register.ledgerAccountId) as { id: string; source: string }[]
  );
  const tenderNumbers = new Map<string, string>([[register.ledgerAccountNumber, 'cash']]);
  for (const [tender, key] of Object.entries(TENDER_ACCOUNT_SETTING)) tenderNumbers.set(String(cashSetting<string>(ctx, key)), tender);
  const byTender = new Map<string, { tender: string; accountNumber: string; amountMinor: number }>();
  const byRate = new Map<string, { taxCode: string; baseMinor: number; taxMinor: number; grossMinor: number }>();
  const francs = baseCurrencyOf(ctx);
  let voids = 0;
  for (const e of entries) {
    if (e.source === 'reversal') voids += 1;
    const lines = ctx.store.db
      .prepare('SELECT account_id, base_debit_minor AS d, base_credit_minor AS c, currency, fx_rate, tax_code, tax_base_minor, tax_amount_minor FROM journal_line WHERE entry_id = ?')
      .all(e.id) as { account_id: string; d: number; c: number; currency: string; fx_rate: string | null; tax_code: string | null; tax_base_minor: number | null; tax_amount_minor: number | null }[];
    const hasTaxed = lines.some((l) => l.tax_code !== null && l.c > 0);
    if (!hasTaxed) continue; // a takings entry carries revenue with a tax code; a deposit or an expense does not
    for (const l of lines) {
      const number = accountNumberOf(ctx, l.account_id);
      const tender = tenderNumbers.get(number);
      if (tender !== undefined && l.d - l.c !== 0) {
        const t = byTender.get(tender) ?? { tender, accountNumber: number, amountMinor: 0 };
        byTender.set(tender, { ...t, amountMinor: t.amountMinor + l.d - l.c });
      }
      if (l.tax_code !== null) {
        const sign = l.c > 0 ? 1 : -1;
        // The VAT trace of a line stays in its entry's currency (§H-FX), so a foreign one is turned into francs here.
        const inFrancs = (minor: number): number => {
          const rate = l.currency === francs || l.fx_rate === null ? null : parseRate(l.fx_rate);
          return rate === null ? minor : convertMinor(minor, rate);
        };
        const base = sign * Math.abs(l.tax_base_minor === null ? l.c - l.d : inFrancs(l.tax_base_minor));
        const tax = sign * Math.abs(inFrancs(l.tax_amount_minor ?? 0));
        const r = byRate.get(l.tax_code) ?? { taxCode: l.tax_code, baseMinor: 0, taxMinor: 0, grossMinor: 0 };
        byRate.set(l.tax_code, { taxCode: l.tax_code, baseMinor: r.baseMinor + base, taxMinor: r.taxMinor + tax, grossMinor: r.grossMinor + base + tax });
      }
    }
  }
  return { takingsByTender: [...byTender.values()], takingsByRate: [...byRate.values()], voids };
}

function zSeriesOf(ctx: WorkspaceContext, day: string): string {
  return String(cashSetting<string>(ctx, 'cash.z_series')) === 'per_year' ? day.slice(0, 4) : 'all';
}

function nextZNumber(ctx: WorkspaceContext, registerId: string, series: string): number {
  const row = ctx.store.db
    .prepare('SELECT MAX(z_number) AS n FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND z_series = ?')
    .get(ctx.workspaceId, registerId, series) as { n: number | null };
  return (row.n ?? 0) + 1;
}

// --- close_cash_day ----------------------------------------------------------------------------------------------

export interface CloseCashDayInput {
  registerId?: unknown;
  day?: unknown;
  denominations?: unknown;
  countedMinor?: unknown;
  reason?: unknown;
  surplusAsSale?: unknown;
  /** D248: the audited reason for an inline count dated before a later count (`cash.backdated_count`). */
  overrideReason?: unknown;
  idempotencyKey?: unknown;
}

function resolveDay(ctx: WorkspaceContext, v: unknown): string | Err {
  const today = businessDayOf(ctx, ctx.clock.now());
  if (v === undefined || v === null || v === '') return today;
  if (!isIsoDay(v)) return err('invalid_input', { field: 'day' });
  if (v > today) return err('day_in_future', { day: v, today });
  return v;
}

const INLINE_COUNT_FIELDS = ['denominations', 'countedMinor', 'surplusAsSale'] as const;

export function closeCashDay(outer: WorkspaceContext, input: CloseCashDayInput): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.close');
  const gate = humanOnlyRefusal(ctx, 'close_cash_day', input as Record<string, unknown>);
  if (gate) return gate;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const mode = String(cashSetting<string>(ctx, 'cash.day_close'));
  if (mode === 'off') return err('day_close_off', { setting: 'cash.day_close' });
  const day = resolveDay(ctx, input.day);
  if (typeof day !== 'string') return day;
  const inline = INLINE_COUNT_FIELDS.some((f) => input[f] !== undefined && input[f] !== null);
  const twoSteps = String(cashSetting<string>(ctx, 'cash.close_steps')) === 'two';
  if (inline && twoSteps) return err('count_inline_not_allowed', { setting: 'cash.close_steps', reason: 'count first with record_cash_count, then close' });
  const prepared = inline ? prepareCashCount(ctx, { ...input, day, idempotencyKey: input.idempotencyKey }) : null;
  if (prepared !== null && 'ok' in prepared) return prepared;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'close_cash_day', () => {
      const register = ensureRegister(ctx, input.registerId);
      if (isRegisterRejection(register)) throw new CountAbort(register as Err);
      const last = latestDayEvent(ctx, register.id, day);
      if (last?.action === 'close') throw new CountAbort(err('day_already_closed', { registerId: register.id, day, zNumber: last.z_number, ...reopenAct(ctx, register.id, day), reason: `the Kassentag ${day} is closed with Z ${String(last.z_number)}; to close it again it is reopened first; ${nextStepText(reopenAct(ctx, register.id, day))}` }));
      // D248 (i), (ii): the Z report carries the day's LAST standing count in the order (an inline count is written
      // last, so it is that count). An earlier count of the day never stands in for it.
      const count: CashCountView | undefined = prepared !== null ? writeCashCount(ctx, register, prepared) : lastStandingCountOfDay(ctx, register.id, day);
      if (count === undefined) throw new CountAbort(err('count_required', { registerId: register.id, day, reason: `no count of ${day} stands: count the Kasse for that day (record_cash_count, or inline under cash.close_steps one), then close it` }));
      // A count that leaves a difference unbooked is refused: a Z report would freeze it as the day's difference while
      // its carrier holds that money. The throw undoes an inline count with the close.
      if (leavesDifferenceUnbooked(count)) {
        const carrier = carrierOf(ctx, count);
        const reopenDays = closedDaysFrom(ctx, register.id, day);
        const reopenBlocked = reopenDays.length > 0 && String(cashSetting<string>(ctx, 'cash.day_reopen')) === 'never';
        const carried =
          carrier === undefined
            ? 'no standing count after it carries that money'
            : `its money rests on the count of ${carrier.businessDay} (${carrier.id})${carrier.differenceMinor === 0 ? ', which found the Kasse matching after it' : ', whose difference entry corrected it'}`;
        // D248 round 7: the act named is the one the engine accepts next. A stored count is reversed first (it moves no
        // money); an inline count is undone with this refusal, so its next act is on the way to reversing the carrier.
        const next = prepared === null ? nextActToReverse(ctx, count) : carrier !== undefined ? nextActToReverse(ctx, carrier, count.id) : {};
        const plan =
          prepared === null
            ? 'this count is reversed (no money moves); to book its difference, the later counts are reversed too and this day is counted again'
            : 'the later counts are reversed first, then this day is counted and closed again';
        throw new CountAbort(
          err('count_required', {
            registerId: register.id,
            day,
            unbookedCountIds: [count.id],
            ...(prepared !== null ? { inline: true } : {}),
            ...(carrier !== undefined ? { carrierCountId: carrier.id, carrierDay: carrier.businessDay } : {}),
            setting: 'cash.backdated_count',
            ...(reopenDays.length > 0 ? { reopenDays } : {}),
            ...(reopenBlocked ? { reopenBlocked: true } : {}),
            ...next,
            reason: `the last count of this day (${count.id}) booked no difference: ${carried}. A Z report would freeze an unbooked difference: ${plan}; ${nextStepText(next)}`,
          }),
        );
      }
      if (cashSetting<boolean>(ctx, 'cash.count_second_person') === true && !count.confirmed) {
        throw new CountAbort(err('count_not_confirmed', { countId: count.id, setting: 'cash.count_second_person', reason: 'a second person confirms the count with confirm_cash_count, then the day closes' }));
      }
      const reopen = last?.action === 'reopen' ? last : undefined;
      const series = zSeriesOf(ctx, day);
      const zNumber = nextZNumber(ctx, register.id, series);
      const now = ctx.clock.now();
      const opening = cashBalanceAt(ctx, register, previousDay(day));
      const moved = cashMovementOn(ctx, register, day);
      const report: ZReport = {
        zNumber,
        zSeries: series,
        registerId: register.id,
        registerName: register.name,
        ledgerAccountNumber: register.ledgerAccountNumber,
        businessDay: day,
        openingMinor: opening,
        cashInMinor: moved.inMinor,
        cashOutMinor: moved.outMinor,
        // D248 round 6: the count's own Soll, counted and difference, so counted - expected = difference always; a
        // movement booked on the day after the count is listed apart (`afterCountMinor`), never mixed into the Soll.
        expectedMinor: count.expectedMinor,
        countedMinor: count.countedMinor,
        differenceMinor: count.differenceMinor,
        afterCountMinor: cashBalanceAt(ctx, register, day) - count.countedMinor,
        countId: count.id,
        ...(isForeignKasse(ctx, register) ? { currency: register.currency, takingsCurrency: baseCurrencyOf(ctx) } : {}),
        ...takingsOf(ctx, register, day),
        reopenOf: reopen?.id ?? null,
        reopenReason: reopen?.reason ?? null,
        closedAt: now,
        closedBy: ctx.actor,
      };
      const id = ctx.ids.next('cashday');
      ctx.store.db
        .prepare(
          `INSERT INTO cash_day_event (id, workspace_id, register_id, business_day, action, reason, count_id, z_series, z_number, z_json, reopen_of, at, actor)
           VALUES (?, ?, ?, ?, 'close', NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, register.id, day, count.id, series, zNumber, JSON.stringify(report), reopen?.id ?? null, now, ctx.actor);
      ctx.audit.record({ entityKind: 'cash_day_event', entityId: id, action: 'close', actor: ctx.actor, at: now });
      return ok({ closeId: id, registerId: register.id, businessDay: day, zNumber, zSeries: series, report, count });
    });
  } catch (x) {
    if (x instanceof CountAbort) return x.refusal;
    throw x;
  }
}

// --- reopen_cash_day ---------------------------------------------------------------------------------------------

export function reopenCashDay(outer: WorkspaceContext, input: { registerId?: unknown; day?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.close');
  const gate = humanOnlyRefusal(ctx, 'reopen_cash_day', input as Record<string, unknown>);
  if (gate) return gate;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (String(cashSetting<string>(ctx, 'cash.day_reopen')) === 'never') return err('reopen_disabled', { setting: 'cash.day_reopen', actBlocked: 'cash.day_reopen', reason: nextStepText({ actBlocked: 'cash.day_reopen' }) });
  if (!isIsoDay(input.day)) return err('invalid_input', { field: 'day' });
  const day = input.day;
  const reason = optionalReason(input.reason);
  if (reason === 'invalid' || reason === null) return err('reason_required', { field: 'reason' });
  const register = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(register)) return register;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, String(input.idempotencyKey), 'reopen_cash_day', () => {
      const last = register.implicit ? undefined : latestDayEvent(ctx, register.id, day);
      if (last?.action !== 'close') throw new CountAbort(err('day_not_closed', { registerId: register.id, day, reason: `the Kassentag ${day} is open: nothing to reopen` }));
      const id = ctx.ids.next('cashday');
      const now = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO cash_day_event (id, workspace_id, register_id, business_day, action, reason, count_id, z_series, z_number, z_json, reopen_of, at, actor)
           VALUES (?, ?, ?, ?, 'reopen', ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, register.id, day, reason, last.id, now, ctx.actor);
      ctx.audit.record({ entityKind: 'cash_day_event', entityId: id, action: 'reopen', actor: ctx.actor, at: now });
      return ok({ reopenId: id, registerId: register.id, businessDay: day, reopensZNumber: last.z_number, reason });
    });
  } catch (x) {
    if (x instanceof CountAbort) return x.refusal;
    throw x;
  }
}

// --- list_cash_days ----------------------------------------------------------------------------------------------

export interface CashDayView {
  readonly registerId: string;
  readonly businessDay: string;
  readonly closed: boolean;
  readonly zNumbers: readonly number[];
  readonly reopenings: readonly { at: string; actor: string; reason: string | null }[];
  readonly lastEventAt: string;
}

function dayView(rows: DayEventRow[]): CashDayView {
  const last = rows[rows.length - 1] as DayEventRow;
  return {
    registerId: last.register_id,
    businessDay: last.business_day,
    closed: last.action === 'close',
    zNumbers: rows.filter((r) => r.z_number !== null).map((r) => r.z_number as number),
    reopenings: rows.filter((r) => r.action === 'reopen').map((r) => ({ at: r.at, actor: r.actor, reason: r.reason })),
    lastEventAt: last.at,
  };
}

/** The days of a Kasse that were ever closed, newest first (the closed ones read-only and apart, GeBüV Art. 7). */
export function listCashDays(ctx: WorkspaceContext, input: { registerId?: unknown; from?: unknown; to?: unknown }): Result {
  const register = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(register)) return register;
  const from = isIsoDay(input.from) ? input.from : '0000-01-01';
  const to = isIsoDay(input.to) ? input.to : '9999-12-31';
  const rows = ctx.store.db
    .prepare(
      `SELECT ${DAY_EVENT_COLUMNS} FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND business_day >= ? AND business_day <= ?
        ORDER BY business_day DESC, at, rowid`,
    )
    .all(ctx.workspaceId, register.id, from, to) as DayEventRow[];
  const byDay = new Map<string, DayEventRow[]>();
  for (const r of rows) byDay.set(r.business_day, [...(byDay.get(r.business_day) ?? []), r]);
  const days = [...byDay.values()].map(dayView);
  return ok({ registerId: register.id, closed: days.filter((d) => d.closed), open: days.filter((d) => !d.closed), dayClose: String(cashSetting<string>(ctx, 'cash.day_close')) });
}

// --- cash_z_report -----------------------------------------------------------------------------------------------

export function zReportsOf(ctx: WorkspaceContext, registerId: string, from: string, to: string): ZReport[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT z_json FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND action = 'close' AND business_day >= ? AND business_day <= ?
          ORDER BY business_day, at, rowid`,
      )
      .all(ctx.workspaceId, registerId, from, to) as { z_json: string }[]
  ).map((r) => JSON.parse(r.z_json) as ZReport);
}

function zLines(z: ZReport): string[] {
  const lines = [
    `Z-Bericht Nr. ${z.zNumber}${z.zSeries === 'all' ? '' : ` (${z.zSeries})`}`,
    '',
    `Kasse:            ${z.registerName} (Konto ${z.ledgerAccountNumber})`,
    `Geschäftstag:     ${swissDay(z.businessDay)}`,
    `Abgeschlossen:    ${z.closedAt} von ${z.closedBy}`,
  ];
  if (z.currency !== undefined) lines.push(`Währung:          ${z.currency}`);
  if (z.reopenOf !== null) lines.push(`Wieder geöffnet:  ${z.reopenReason ?? ''}`);
  lines.push('', `Anfangsbestand:   ${chf(z.openingMinor).padStart(12)}`, `Eingänge:         ${chf(z.cashInMinor).padStart(12)}`, `Ausgänge:         ${chf(z.cashOutMinor).padStart(12)}`);
  lines.push(`Sollbestand:      ${chf(z.expectedMinor).padStart(12)}`);
  lines.push(`Gezählt:          ${z.countedMinor === null ? '' : chf(z.countedMinor).padStart(12)}`);
  lines.push(`Differenz:        ${z.differenceMinor === null ? '' : chf(z.differenceMinor).padStart(12)}`);
  if ((z.afterCountMinor ?? 0) !== 0) lines.push(`Nach dem Kassensturz gebucht: ${chf(z.afterCountMinor ?? 0).padStart(12)}`);
  if (z.takingsByTender.length > 0) {
    lines.push('', `Umsatz nach Zahlungsart${z.takingsCurrency === undefined ? '' : ` (${z.takingsCurrency})`}`);
    for (const t of z.takingsByTender) lines.push(`  ${t.tender.padEnd(10)} ${t.accountNumber.padEnd(6)} ${chf(t.amountMinor).padStart(12)}`);
  }
  if (z.takingsByRate.length > 0) {
    lines.push('', `Umsatz nach MWST-Code      Netto        MWST       Brutto${z.takingsCurrency === undefined ? '' : ` (${z.takingsCurrency})`}`);
    for (const r of z.takingsByRate) lines.push(`  ${r.taxCode.padEnd(10)} ${chf(r.baseMinor).padStart(12)} ${chf(r.taxMinor).padStart(11)} ${chf(r.grossMinor).padStart(12)}`);
  }
  if (z.voids > 0) lines.push('', `Stornos:          ${z.voids}`);
  return lines;
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+$/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function zCsv(z: ZReport): string {
  const rows: unknown[][] = [
    ['record_type', 'key', 'value', 'base_minor', 'tax_minor', 'gross_minor'],
    ['head', 'z_number', z.zNumber],
    ['head', 'z_series', z.zSeries],
    ['head', 'register_id', z.registerId],
    ['head', 'business_day', z.businessDay],
    ['head', 'reopen_of', z.reopenOf ?? ''],
    ...(z.currency === undefined ? [] : [['head', 'currency', z.currency], ['head', 'takings_currency', z.takingsCurrency ?? '']]),
    ['figure', 'opening_minor', z.openingMinor],
    ['figure', 'cash_in_minor', z.cashInMinor],
    ['figure', 'cash_out_minor', z.cashOutMinor],
    ['figure', 'expected_minor', z.expectedMinor],
    ['figure', 'counted_minor', z.countedMinor ?? ''],
    ['figure', 'difference_minor', z.differenceMinor ?? ''],
    ['figure', 'after_count_minor', z.afterCountMinor ?? 0],
    ['figure', 'voids', z.voids],
    ...z.takingsByTender.map((t) => ['tender', t.tender, t.amountMinor]),
    ...z.takingsByRate.map((r) => ['rate', r.taxCode, '', r.baseMinor, r.taxMinor, r.grossMinor]),
  ];
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
}

/** ka-close-z: one frozen Z report by Kasse and number (or the latest of a day), as data, PDF or CSV. */
export function cashZReport(ctx: WorkspaceContext, input: { registerId?: unknown; zNumber?: unknown; zSeries?: unknown; day?: unknown; format?: unknown }): Result {
  const register = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(register)) return register;
  const format = input.format === undefined ? 'json' : input.format;
  if (format !== 'json' && format !== 'pdf' && format !== 'csv') return err('invalid_input', { field: 'format', allowed: ['json', 'pdf', 'csv'] });
  let row: { z_json: string } | undefined;
  if (typeof input.zNumber === 'number') {
    const series = typeof input.zSeries === 'string' ? input.zSeries : 'all';
    row = ctx.store.db
      .prepare('SELECT z_json FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND z_series = ? AND z_number = ?')
      .get(ctx.workspaceId, register.id, series, input.zNumber) as { z_json: string } | undefined;
  } else if (isIsoDay(input.day)) {
    row = ctx.store.db
      .prepare(`SELECT z_json FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND business_day = ? AND action = 'close' ORDER BY at DESC, rowid DESC LIMIT 1`)
      .get(ctx.workspaceId, register.id, input.day) as { z_json: string } | undefined;
  } else {
    return err('invalid_input', { field: 'zNumber', reason: 'give zNumber or day' });
  }
  if (row === undefined) return err('not_found', { registerId: register.id });
  const report = JSON.parse(row.z_json) as ZReport;
  const base = `z-bericht-${report.businessDay}-${report.zNumber}`;
  if (format === 'pdf') return ok({ report, filename: `${base}.pdf`, mime: 'application/pdf', contentBase64: textPdf(`Z-Bericht ${report.zNumber}`, zLines(report)).toString('base64') });
  if (format === 'csv') return ok({ report, filename: `${base}.csv`, mime: 'text/csv', content: zCsv(report) });
  return ok({ report, events: dayEvents(ctx, register.id, report.businessDay).map((e) => ({ action: e.action, at: e.at, actor: e.actor, reason: e.reason, zNumber: e.z_number })) });
}

export { zLines };
