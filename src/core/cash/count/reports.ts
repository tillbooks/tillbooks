/**
 * D243 R02, the count slice's reads for the archive: `cash_differences` (ka-rep-differences, the R07 row this slice
 * owns), `cash_count_protocol` (ka-count-year-end: the protocol of any count as PDF) and `cash_year_dossier`
 * (ka-rep-dossier, `cash.year_dossier`): the cash book by month, the counts, the differences and the Z reports of
 * one Kasse and year, as one PDF. Pure reads, §H-TENANT through every helper.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { isLiveNow } from '../../ledger/reversalChain.js';
import { isRegisterRejection, listRegisters, resolveRegister } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { cashSetting } from '../settings.js';
import { baseCurrencyOf } from '../../fx/rates.js';
import { cashBalanceAt, isForeignKasse } from '../book/balance.js';
import { countById, countsBetween, nextActToReverse, protocolLines } from './count.js';
import { assertOpenForLines, linesOfEntry } from '../../ledger/vatTouch.js';
import type { NextAct } from './count.js';
import { bookedDifferencesBetween, bookedEntryId, countStatus, leavesDifferenceUnbooked, standingCountsInOrder } from './standing.js';
import type { CashCountView, CountStatus } from './standing.js';
import { zReportsOf } from './close.js';
import { chf, swissDay, textPdf } from './pdf.js';
import { bookThisYear } from '../../time/day.js';

function yearOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v);
  return /^\d{4}$/.test(s) ? s : null;
}

/** D248: two counts of one Kasse whose standing differences correct the same money twice. */
export type CashCountOverlap = {
  readonly registerId: string;
  readonly earlierCountId: string;
  readonly earlierDay: string;
  readonly earlierDifferenceMinor: number;
  readonly earlierEntryId: string;
  readonly laterCountId: string;
  readonly laterDay: string;
  readonly laterDifferenceMinor: number;
  /** Null when the later count found no difference: its statement of the day stands just the same. */
  readonly laterEntryId: string | null;
};

/** A count of a foreign Kasse from before the repair: it compared the counted cash with the francs of the account. */
export type CashWrongCurrency = {
  readonly registerId: string;
  readonly currency: string;
  readonly countId: string;
  readonly businessDay: string;
  readonly entryId: string;
  /** What the entry booked on the Kasse, in base currency (a surplus positive): money that never was. */
  readonly bookedBaseMinor: number;
} & NextAct;

export type CashDifferencesOk = {
  readonly year: string;
  readonly differences: readonly {
    readonly countId: string;
    readonly registerId: string;
    readonly businessDay: string;
    readonly differenceMinor: number;
    /** The currency of `differenceMinor`: the Kasse's own, or francs for a count named in `wrongCurrency`. */
    readonly currency: string;
    /** What the entry moved on the Kasse in base currency; null without an entry. The totals add these. */
    readonly bookedBaseMinor: number | null;
    readonly reason: string | null;
    readonly surplusAsSale: boolean;
    readonly entryId: string | null;
    readonly countedBy: string;
    /** D248: `booked` (its entry is in the totals), `evidence` (measured, no entry of its own) or `reversed`. */
    readonly status: CountStatus;
  }[];
  readonly shortfallMinor: number;
  readonly surplusMinor: number;
  /** The currency of the two totals: the base currency, whatever the Kassen are kept in. */
  readonly totalsCurrency: string;
  readonly wrongCurrency: readonly CashWrongCurrency[];
  readonly overlaps: readonly CashCountOverlap[];
};

/**
 * D248, THE DAMAGE CHECK (read-only), read through the one order (`./standing.ts`): every pair of STANDING counts of
 * one Kasse where the earlier count in the order was WRITTEN after the later one (a higher write sequence) and still
 * has its own difference on the books (its entry posted and not reversed). That is the state the old
 * `writeCashCount` left: the back-dated count's Soll held nothing dated after its day, so its difference either
 * corrected the later count's money a second time or made the later count's statement of its day wrong. Written in
 * the order, a later count's Soll holds the earlier difference, so no clean Kasse matches. A pair is reported when
 * either count falls in [from, to]. Nothing is rewritten: the remedy is `reverse_cash_count`, newest first.
 */
export function countOverlaps(ctx: WorkspaceContext, registerId: string | null, from: string, to: string): CashCountOverlap[] {
  const inRange = (day: string): boolean => day >= from && day <= to;
  const registers = registerId === null ? listRegisters(ctx, { includeArchived: true }).map((r) => r.id) : [registerId];
  const out: CashCountOverlap[] = [];
  for (const id of registers) {
    const standing = standingCountsInOrder(ctx, id);
    standing.forEach((e, i) => {
      const entryId = bookedEntryId(e.count);
      if (entryId === null || !isLiveNow(ctx, entryId)) return;
      for (const l of standing.slice(i + 1)) {
        if (l.seq > e.seq || !(inRange(e.count.businessDay) || inRange(l.count.businessDay))) continue;
        out.push({
          registerId: id,
          earlierCountId: e.count.id,
          earlierDay: e.count.businessDay,
          earlierDifferenceMinor: e.count.differenceMinor,
          earlierEntryId: entryId,
          laterCountId: l.count.id,
          laterDay: l.count.businessDay,
          laterDifferenceMinor: l.count.differenceMinor,
          laterEntryId: l.count.differenceEntryId,
        });
      }
    });
  }
  return out;
}

/** What a count's difference entry moved on the Kasse's account: in which currency, and how much in base currency. */
function bookedOnKasse(ctx: WorkspaceContext, ledgerAccountId: string, count: CashCountView): { currency: string; baseMinor: number } | null {
  const entryId = bookedEntryId(count);
  if (entryId === null) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT l.currency, SUM(l.base_debit_minor - l.base_credit_minor) AS base
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.id = ? AND l.account_id = ? GROUP BY l.currency`,
    )
    .get(ctx.workspaceId, entryId, ledgerAccountId) as { currency: string; base: number } | undefined;
  return row === undefined ? null : { currency: row.currency, baseMinor: row.base };
}

/**
 * THE SECOND DAMAGE CHECK (read-only). Until the repair a count of a foreign Kasse compared its euros with the francs of
 * the account and booked the gap in francs: such a count is known by its entry, which stands in base currency on a Kasse
 * kept in another. Each count is judged by its own entry, never by the account's net, where two can cancel. Nothing is
 * rewritten and nothing is reversed by itself. The count stays named until a person reverses it with `reverse_cash_count`:
 * `act` is the step the engine accepts next, `actBlocked` says why there is none (a locked day has no way out yet).
 */
export function countsInWrongCurrency(ctx: WorkspaceContext, registerId: string | null, from: string, to: string): CashWrongCurrency[] {
  const out: CashWrongCurrency[] = [];
  for (const r of listRegisters(ctx, { includeArchived: true })) {
    if ((registerId !== null && r.id !== registerId) || !isForeignKasse(ctx, r)) continue;
    for (const c of bookedDifferencesBetween(ctx, r.id, from, to)) {
      const booked = bookedOnKasse(ctx, r.ledgerAccountId, c);
      const entryId = bookedEntryId(c);
      if (booked === null || entryId === null || booked.currency === r.currency || !isLiveNow(ctx, entryId)) continue;
      // Its own day locked: say so at once, before anybody reverses the right counts after it for nothing.
      const open = assertOpenForLines(ctx, c.businessDay, linesOfEntry(ctx, entryId));
      const next: NextAct = open.ok ? nextActToReverse(ctx, c) : { actBlocked: open.error === 'vat_return_ready' ? 'vat_return_ready' : 'period_locked' };
      out.push({ registerId: r.id, currency: r.currency, countId: c.id, businessDay: c.businessDay, entryId, bookedBaseMinor: booked.baseMinor, ...next });
    }
  }
  return out;
}

/**
 * ka-rep-differences: every count of a year with a difference, its reason, its entry and its status. The totals hold
 * the BOOKED differences only, as `./standing.ts` answers them: a STANDING count with its own entry. A reversed count
 * (D248, `reverse_cash_count`) took its entry back; a count dated before a later count (`cash.backdated_count`
 * allow_with_reason) keeps its measured difference with no entry, because the later count booked that money. Both
 * stay listed, marked. `overlaps` is the damage check.
 */
export function cashDifferences(ctx: WorkspaceContext, input: { year?: unknown; registerId?: unknown }): Result<CashDifferencesOk> {
  const year = yearOf(input.year) ?? bookThisYear(ctx);
  if (input.year !== undefined && yearOf(input.year) === null) return err('invalid_input', { field: 'year' });
  let registerId: string | null = null;
  if (input.registerId !== undefined && input.registerId !== null && input.registerId !== '') {
    const r = resolveRegister(ctx, input.registerId);
    // A register rejection is always an Err (`resolveRegister` answers a register or a refusal).
    if (isRegisterRejection(r)) return r as Err;
    registerId = r.id;
  }
  const rows = countsBetween(ctx, registerId, `${year}-01-01`, `${year}-12-31`).filter((c) => c.differenceMinor !== 0);
  const booked = bookedDifferencesBetween(ctx, registerId, `${year}-01-01`, `${year}-12-31`);
  // The totals are francs: a euro Kasse's difference counts with what its entry moved in base currency.
  const kassen = new Map(listRegisters(ctx, { includeArchived: true }).map((r) => [r.id, r]));
  const onKasse = (c: CashCountView): { currency: string; baseMinor: number } | null => bookedOnKasse(ctx, kassen.get(c.registerId)?.ledgerAccountId ?? '', c);
  const bases = booked.map((c) => onKasse(c)?.baseMinor ?? 0);
  return ok<CashDifferencesOk>({
    year,
    differences: rows.map((c) => ({
      countId: c.id,
      registerId: c.registerId,
      businessDay: c.businessDay,
      differenceMinor: c.differenceMinor,
      currency: onKasse(c)?.currency ?? kassen.get(c.registerId)?.currency ?? baseCurrencyOf(ctx),
      bookedBaseMinor: onKasse(c)?.baseMinor ?? null,
      reason: c.reason,
      surplusAsSale: c.surplusAsSale,
      entryId: c.differenceEntryId,
      countedBy: c.createdBy,
      status: countStatus(c),
    })),
    shortfallMinor: bases.filter((b) => b < 0).reduce((s, b) => s + b, 0),
    surplusMinor: bases.filter((b) => b > 0).reduce((s, b) => s + b, 0),
    totalsCurrency: baseCurrencyOf(ctx),
    wrongCurrency: countsInWrongCurrency(ctx, registerId, `${year}-01-01`, `${year}-12-31`),
    overlaps: countOverlaps(ctx, registerId, `${year}-01-01`, `${year}-12-31`),
  });
}

/** Did this count of a foreign Kasse compare its money with the francs of the account (before the repair)? Its entry says. */
function comparedInBase(ctx: WorkspaceContext, register: CashRegister, c: CashCountView): boolean {
  return isForeignKasse(ctx, register) && (bookedOnKasse(ctx, register.ledgerAccountId, c)?.currency ?? register.currency) !== register.currency;
}

/** ka-count-year-end: the protocol of one count, as PDF. */
export function cashCountProtocol(ctx: WorkspaceContext, input: { countId?: unknown }): Result {
  if (typeof input.countId !== 'string') return err('invalid_input', { field: 'countId' });
  const c = countById(ctx, input.countId);
  if (c === undefined) return err('not_found', { countId: input.countId });
  const register = listRegisters(ctx, { includeArchived: true }).find((r) => r.id === c.registerId);
  if (register === undefined) return err('not_found', { countId: input.countId });
  const bytes = textPdf('Kassensturzprotokoll', protocolLines(register, isForeignKasse(ctx, register), c, comparedInBase(ctx, register, c) ? baseCurrencyOf(ctx) : null));
  return ok({ countId: c.id, protocolFileId: c.protocolFileId, filename: `kassensturz-${c.businessDay}-${c.id}.pdf`, mime: 'application/pdf', contentBase64: bytes.toString('base64') });
}

/** ka-rep-dossier: one Kasse's year as one PDF for the archive. */
export function cashYearDossier(ctx: WorkspaceContext, input: { year?: unknown; registerId?: unknown }): Result {
  if (cashSetting<boolean>(ctx, 'cash.year_dossier') !== true) return err('dossier_off', { setting: 'cash.year_dossier' });
  const year = yearOf(input.year);
  if (year === null) return err('invalid_input', { field: 'year' });
  const register = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(register)) return register;
  const foreign = isForeignKasse(ctx, register);
  const base = baseCurrencyOf(ctx);
  const lines: string[] = [`Jahresdossier Kasse ${register.name} (Konto ${register.ledgerAccountNumber}) ${year}`, ...(foreign ? [`Währung: ${register.currency}`] : []), '', 'Kassenbuch nach Monat     Anfang        Ende'];
  let prev = cashBalanceAt(ctx, register, `${Number(year) - 1}-12-31`);
  for (let m = 1; m <= 12; m += 1) {
    const end = new Date(Date.UTC(Number(year), m, 0)).toISOString().slice(0, 10);
    const close = cashBalanceAt(ctx, register, end);
    lines.push(`  ${String(m).padStart(2, '0')}.${year}          ${chf(prev).padStart(12)} ${chf(close).padStart(12)}`);
    prev = close;
  }
  // D248: every count is listed, a reversed one marked «storniert», a measured difference with no entry of its own
  // «ohne Buchung»; the booked totals and the count of counts hold the standing counts only (`./standing.ts`).
  const counts = register.implicit ? [] : countsBetween(ctx, register.id, `${year}-01-01`, `${year}-12-31`).reverse();
  lines.push('', 'Kassenstürze               Gezählt     Erwartet    Differenz  Begründung');
  for (const c of counts) {
    const status = countStatus(c);
    const compared = comparedInBase(ctx, register, c) ? `  (in ${base} verglichen)` : '';
    const mark = `${status === 'reversed' ? '  (storniert)' : leavesDifferenceUnbooked(c) ? '  (ohne Buchung)' : ''}${compared}`;
    lines.push(`  ${swissDay(c.businessDay)}  ${chf(c.countedMinor).padStart(12)} ${chf(c.expectedMinor).padStart(12)} ${chf(c.differenceMinor).padStart(12)}  ${c.reason ?? ''}${mark}`);
  }
  const booked = register.implicit ? [] : bookedDifferencesBetween(ctx, register.id, `${year}-01-01`, `${year}-12-31`);
  const bases = booked.map((c) => bookedOnKasse(ctx, register.ledgerAccountId, c)?.baseMinor ?? 0);
  const shortfall = bases.filter((b) => b < 0).reduce((s, b) => s + b, 0);
  const surplus = bases.filter((b) => b > 0).reduce((s, b) => s + b, 0);
  lines.push(`  Gebuchte Differenzen${foreign ? ` (${base})` : ''}: Fehlbetrag ${chf(shortfall)}, Überschuss ${chf(surplus)}`);
  const standing = counts.filter((c) => countStatus(c) !== 'reversed').length;
  const zs = register.implicit ? [] : zReportsOf(ctx, register.id, `${year}-01-01`, `${year}-12-31`);
  lines.push('', 'Z-Berichte                 Nr.      Sollbestand    Differenz');
  for (const z of zs) {
    lines.push(`  ${swissDay(z.businessDay)}  ${String(z.zNumber).padStart(6)} ${chf(z.expectedMinor).padStart(14)} ${z.differenceMinor === null ? '' : chf(z.differenceMinor).padStart(12)}${z.reopenOf !== null ? '  (nach Wiedereröffnung)' : ''}${foreign && z.currency === undefined ? `  (in ${base} verglichen)` : ''}`);
  }
  const bytes = textPdf(`Jahresdossier Kasse ${year}`, lines);
  return ok({ registerId: register.id, year, counts: standing, zReports: zs.length, filename: `kasse-jahresdossier-${year}.pdf`, mime: 'application/pdf', contentBase64: bytes.toString('base64') });
}
