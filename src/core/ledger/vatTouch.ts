/**
 * D327 (A03 §3a): DOES A BOOKING TOUCH VAT? The one question a filed VAT return asks of a booking dated inside it.
 *
 * The owner decided it on 23.12.2026: after a return is filed, a booking without tax code, VAT account or turnover
 * account still passes until the year is closed (depreciation, an accrual, a provision, the currency revaluation of
 * 31.12., a payment). `postEntry` asks this once per posting, over the PREPARED lines, whatever wrote them: a manual
 * entry, a reversal, a promoted draft, an import, an approved proposal, a composite of another module. No list of
 * sources, so a new way to book is judged the day it is written.
 *
 * A line touches VAT when it
 *   - carries a tax code (also a zero-rated or exempt one: it moves Ziffer 200 and 220 to 230);
 *   - sits on a VAT account: 1170, 1171, 2200, which the return reads, or 2201, where the filed balance is owed;
 *   - sits on a turnover account: class 3, which the Umsatzabstimmung compares with the filed turnover, or an income
 *     account outside it whose own default tax code says that what is booked there is declared;
 *   - under vereinnahmte Entgelte (MWSTG Art. 39 Abs. 2), sits on what customers or suppliers owe (Kontenrahmen KMU
 *     110 to 119 and 200 to 209, the prepayments included): there the payment is what puts a supply into a period.
 *     The currency revaluation of those items is no payment (`valuation`, which only the engine's own `fx` entries and
 *     their reversals carry).
 *
 * One entry on a turnover account passes by the owner's word of 23.12.2026: the Delkredere, every line of it on 1109 or
 * 3805 and none with a tax code (`isAllowance`). It is read off the accounts, never off the entry's text; a write-off
 * (3805 against 1100 or the bank) stays shut.
 *
 * What stays out cannot move a figure of the return: `computeVatReturn` reads tax-coded lines and the movements on
 * 2200, 1170 and 1171, and nothing else.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { readyPeriodMode, readyReturnOn, readyReturnRefusal } from './readyReturn.js';

export type VatTouchReason = 'tax_code' | 'vat_account' | 'turnover_account' | 'open_items_on_payment';

/** The first line that touches VAT: its position, its account and why. */
export interface VatTouch {
  readonly line: number;
  readonly account: string;
  readonly accountNumber: string;
  readonly why: VatTouchReason;
}

/** What is owed to and by the ESTV. Also read by the revaluation (A22), which leaves these accounts out: no closing rate applies to the tax. */
export const VAT_ACCOUNTS: ReadonlySet<string> = new Set(['1170', '1171', '2200', '2201']);


/** The allowance for doubtful receivables (Delkredere) on the balance sheet, and its change in the result (Kontenrahmen KMU). */
const ALLOWANCE = { balance: '1109', change: '3805' } as const;

/** Is this whole entry the Delkredere, formed or released: lines on both accounts, on no other, without a tax code? */
const isAllowance = (lines: readonly { readonly number: string; readonly taxCode: string | null }[]): boolean =>
  lines.every((l) => l.taxCode === null && (l.number === ALLOWANCE.balance || l.number === ALLOWANCE.change)) &&
  Object.values(ALLOWANCE).every((n) => lines.some((l) => l.number === n));

export function vatTouchOf(
  ctx: WorkspaceContext,
  date: string,
  lines: readonly { readonly account: string; readonly taxCode: string | null }[],
  valuation = false,
): VatTouch | null {
  const accountOf = ctx.store.db.prepare('SELECT number, type, vat_code_default FROM account WHERE workspace_id = ? AND id = ?');
  const numberOf = (id: string): string => (accountOf.get(ctx.workspaceId, id) as { number: string } | undefined)?.number ?? '';
  if (isAllowance(lines.map((l) => ({ number: numberOf(l.account), taxCode: l.taxCode })))) return null;
  const onPayment = !valuation && methodOn(ctx, date).timing === 'ist';
  for (const [i, line] of lines.entries()) {
    const a = accountOf.get(ctx.workspaceId, line.account) as { number: string; type: string; vat_code_default: string | null } | undefined;
    const number = a?.number ?? '';
    const touch = (why: VatTouchReason): VatTouch => ({ line: i, account: line.account, accountNumber: number, why });
    if (line.taxCode !== null) return touch('tax_code');
    // An account that cannot be read cannot be called free of VAT.
    if (a === undefined || VAT_ACCOUNTS.has(number)) return touch('vat_account');
    if (number.startsWith('3')) return touch('turnover_account');
    if (a.type === 'income' && a.vat_code_default !== null && a.vat_code_default !== 'none') return touch('turnover_account');
    if (onPayment && /^(11|20)/.test(number)) return touch('open_items_on_payment');
  }
  return null;
}

/**
 * Would a booking with these lines pass the period check of `date`? For a caller that knows its lines before it
 * posts (a preview, a pre-check): the same answer `postEntry` gives. A caller that does not know them yet asks
 * `ctx.periods.assertOpen(date)`: can the day take any booking at all.
 */
export function assertOpenForLines(
  ctx: WorkspaceContext,
  date: string,
  lines: readonly { readonly account: string; readonly taxCode?: string | null | undefined }[],
): Result {
  const touches = (): boolean => vatTouchOf(ctx, date, lines.map((l) => ({ account: l.account, taxCode: l.taxCode ?? null }))) !== null;
  const strict = ctx.periods.assertOpen(date, { touchesVat: true });
  const open = strict.ok ? strict : ctx.periods.assertOpen(date, { touchesVat: touches() });
  // §3b: a return that is ready takes nothing under `refuse`, and the caller hears it before it posts.
  if (!open.ok || readyPeriodMode(ctx) !== 'refuse') return open;
  const ready = readyReturnOn(ctx, date);
  return ready !== null && touches() ? readyReturnRefusal(ready) : open;
}

/** The lines of a posted entry, for the same question about its reversal (a mirror touches what its original touched). */
export function linesOfEntry(ctx: WorkspaceContext, entryId: string): { account: string; taxCode: string | null }[] {
  return ctx.store.db
    .prepare(
      `SELECT l.account_id AS account, l.tax_code AS taxCode
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.id = ?`,
    )
    .all(ctx.workspaceId, entryId) as { account: string; taxCode: string | null }[];
}
