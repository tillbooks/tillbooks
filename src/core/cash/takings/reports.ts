/**
 * D243 R03, the takings READS: the day report (ka-rep-day), the card check (ka-card-check, `cash.card_check`) and the
 * VAT reconciliation (ka-rep-vat-recon, `cash.vat_recon`). Each is a finding list, never a matching engine (KISS,
 * owner memory), and none writes: a filed figure is touched only as a read, the VAT return is never changed.
 *
 * The card check's provider side is the A43 settlement events already imported (`settlement_event`) for a source
 * whose clearing account on that day IS the tender's account (1045 for cards, 1046 for TWINT). The provider
 * API itself is the existing `SettlementFeedPort` / `pull_settlement` seam (D198, ka-card-api): no code here.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { findAccountByNumber } from '../accounts.js';
import { cashSetting } from '../settings.js';
import { TENDER_ACCOUNT_SETTING } from '../tenders.js';
import { accountAt, ClearingBook } from '../../settlement/clearingDays.js';
import { isTakingsDay, takingsInRange } from './takings.js';
import type { TakingsView } from './takings.js';

function rangeOf(input: { day?: string; dayTo?: string; from?: string; to?: string }, a: 'day' | 'from', b: 'dayTo' | 'to'): { from: string; to: string } | Result {
  const from = input[a];
  const to = input[b] ?? from;
  if (!isTakingsDay(from)) return err('invalid_input', { field: a, reason: 'YYYY-MM-DD' });
  if (!isTakingsDay(to)) return err('invalid_input', { field: b, reason: 'YYYY-MM-DD' });
  if (to < from) return err('invalid_input', { field: b, reason: `${b} lies before ${a}` });
  return { from, to };
}

const isResult = (v: unknown): v is Result => typeof v === 'object' && v !== null && 'ok' in v;

/** ka-rep-day: the takings of a day (or range) by VAT rate and by tender; a reversed day is listed apart. */
export function cashTakingsDayReport(ctx: WorkspaceContext, input: { day?: string; dayTo?: string; registerId?: string }): Result {
  const range = rangeOf(input, 'day', 'dayTo');
  if (isResult(range)) return range;
  const all = takingsInRange(ctx, { from: range.from, to: range.to, ...(input.registerId !== undefined ? { registerId: input.registerId } : {}) });
  const posted = all.filter((t) => t.entryStatus === 'posted');
  const byRate = new Map<string, { taxCode: string | null; rateBp: number; grossMinor: number; netMinor: number; taxMinor: number }>();
  const byTender = new Map<string, { tender: string; currency: string; amountMinor: number; foreignMinor: number }>();
  for (const t of posted) {
    for (const l of t.lines) {
      const k = `${l.taxCode ?? '-'}|${l.rateBp}`;
      const r = byRate.get(k) ?? { taxCode: l.taxCode, rateBp: l.rateBp, grossMinor: 0, netMinor: 0, taxMinor: 0 };
      r.grossMinor += l.grossMinor;
      r.netMinor += l.netMinor;
      r.taxMinor += l.taxMinor;
      byRate.set(k, r);
    }
    for (const tn of t.tenders) {
      const k = `${tn.tender}|${tn.currency}`;
      const r = byTender.get(k) ?? { tender: tn.tender, currency: tn.currency, amountMinor: 0, foreignMinor: 0 };
      r.amountMinor += tn.amountMinor;
      r.foreignMinor += tn.foreignMinor ?? 0;
      byTender.set(k, r);
    }
  }
  return ok({
    from: range.from,
    to: range.to,
    days: posted.length,
    grossMinor: posted.reduce((s, t) => s + t.grossMinor, 0),
    netMinor: posted.reduce((s, t) => s + t.netMinor, 0),
    taxMinor: posted.reduce((s, t) => s + t.taxMinor, 0),
    byRate: [...byRate.values()].sort((a, b) => b.rateBp - a.rateBp),
    byTender: [...byTender.values()],
    reversed: all.filter((t) => t.entryStatus === 'reversed').map((t) => ({ id: t.id, day: t.day, dayTo: t.dayTo, entryId: t.entryId, grossMinor: t.grossMinor })),
    takingsIds: posted.map((t) => t.id),
  });
}

export interface CardFinding {
  day: string;
  tender: 'card' | 'twint';
  bookedMinor: number;
  providerMinor: number | null;
  differenceMinor: number;
  code: 'differs' | 'provider_missing' | 'takings_missing';
}

/** ka-card-check: per day, the card and TWINT takings against the provider's imported sales for that day. */
export function cashCardCheck(ctx: WorkspaceContext, input: { from?: string; to?: string }): Result {
  if (cashSetting<string>(ctx, 'cash.card_check') !== 'on') return err('card_check_off', { setting: 'cash.card_check' });
  const range = rangeOf(input, 'from', 'to');
  if (isResult(range)) return range;
  const takings = takingsInRange(ctx, range).filter((t) => t.entryStatus === 'posted');
  const findings: CardFinding[] = [];
  const checked: { tender: 'card' | 'twint'; accountNumber: string; sources: string[] }[] = [];
  const book = new ClearingBook(ctx);
  for (const tender of ['card', 'twint'] as const) {
    const number = String(cashSetting<string>(ctx, TENDER_ACCOUNT_SETTING[tender]));
    const account = findAccountByNumber(ctx, number);
    const booked = new Map<string, number>();
    for (const t of takings) {
      const sum = t.tenders.filter((x) => x.tender === tender).reduce((s, x) => s + x.amountMinor, 0);
      if (sum !== 0) booked.set(t.day, (booked.get(t.day) ?? 0) + sum);
    }
    // The sources that clear on this tender's account on some day of the range, each compared on those days only.
    const clears = (day: string): boolean => account !== undefined && book.on(day).has(account.id);
    const sources = account === undefined ? [] : book.lists.filter((l) => l.rows.some((r, i) => {
      const next = l.rows[i + 1]?.from ?? null;
      return r.accountId === account.id && (r.from === null || r.from <= range.to) && (next === null || next > range.from);
    }));
    checked.push({ tender, accountNumber: number, sources: sources.map((s) => `${s.system}/${s.processor}`) });
    // Only a day a tender was taken, or a provider states sales, is a finding candidate; no source: nothing to compare.
    if (sources.length === 0) continue;
    const provider = new Map<string, number>();
    const stmt = ctx.store.db.prepare(
      `SELECT day, SUM(amount_minor) AS total FROM settlement_event
        WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND kind IN ('sale', 'refund') AND day >= ? AND day <= ?
        GROUP BY day`,
    );
    for (const s of sources) {
      for (const r of stmt.all(ctx.workspaceId, s.system, s.processor, range.from, range.to) as { day: string; total: number }[]) {
        if (accountAt(s.rows, r.day) !== account?.id) continue;
        provider.set(r.day, (provider.get(r.day) ?? 0) + r.total);
      }
    }
    const days = [...new Set([...booked.keys(), ...provider.keys()])].filter(clears).sort();
    for (const day of days) {
      const b = booked.get(day) ?? 0;
      const p = provider.get(day);
      if (p === undefined) findings.push({ day, tender, bookedMinor: b, providerMinor: null, differenceMinor: b, code: 'provider_missing' });
      else if (b === 0) findings.push({ day, tender, bookedMinor: 0, providerMinor: p, differenceMinor: -p, code: 'takings_missing' });
      else if (b !== p) findings.push({ day, tender, bookedMinor: b, providerMinor: p, differenceMinor: b - p, code: 'differs' });
    }
  }
  return ok({ from: range.from, to: range.to, checked, findings });
}

/**
 * ka-rep-vat-recon: per revenue account the takings book on, the net turnover booked on it in the period (posted
 * entries, reversals included) against the net of the takings days. A difference is a finding: an invoice on the
 * same account explains one, a day booked by hand outside the takings another. Reads only.
 */
export function cashTakingsVatRecon(ctx: WorkspaceContext, input: { from?: string; to?: string }): Result {
  if (cashSetting<string>(ctx, 'cash.vat_recon') !== 'on') return err('vat_recon_off', { setting: 'cash.vat_recon' });
  const range = rangeOf(input, 'from', 'to');
  if (isResult(range)) return range;
  const takings: TakingsView[] = takingsInRange(ctx, range).filter((t) => t.entryStatus === 'posted' && t.dayTo >= range.from && t.dayTo <= range.to);
  const takingsNet = new Map<string, number>();
  for (const t of takings) for (const l of t.lines) takingsNet.set(l.revenueAccountId, (takingsNet.get(l.revenueAccountId) ?? 0) + l.netMinor);
  const defaultNumber = String(cashSetting<string>(ctx, 'cash.takings_revenue_account'));
  const def = findAccountByNumber(ctx, defaultNumber);
  if (def !== undefined && !takingsNet.has(def.id)) takingsNet.set(def.id, 0);
  const bookedStmt = ctx.store.db.prepare(
    `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS net
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND l.account_id = ? AND e.date >= ? AND e.date <= ? AND e.status = 'posted'`,
  );
  const accountStmt = ctx.store.db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?');
  const accounts = [...takingsNet.entries()].map(([accountId, takingsNetMinor]) => {
    const booked = (bookedStmt.get(ctx.workspaceId, accountId, range.from, range.to) as { net: number }).net;
    const a = accountStmt.get(ctx.workspaceId, accountId) as { number: string; name: string } | undefined;
    return { accountId, accountNumber: a?.number ?? '', accountName: a?.name ?? '', bookedNetMinor: booked, takingsNetMinor, differenceMinor: booked - takingsNetMinor };
  });
  accounts.sort((x, y) => x.accountNumber.localeCompare(y.accountNumber));
  return ok({
    from: range.from,
    to: range.to,
    days: takings.length,
    accounts,
    findings: accounts.filter((a) => a.differenceMinor !== 0).map((a) => ({ code: 'turnover_differs', ...a })),
  });
}
