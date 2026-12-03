/**
 * D216 W3 (critic M1, LOW 4): a payout booked with all its parts, READ-ONLY in every layout. One shared view, so the
 * ledger line, the Details panel and the inline strip show the same thing: every entry the booking posts (the
 * bank line's own, and an earlier MWST period's under its date), each line with its account, Soll, Haben and the
 * VAT the feed states. Nothing here is editable and nothing is figured: the lines are the engine's
 * (`compose_entry` previews the payout by its own booking, rolled back: `booking.entries`); until it answers,
 * the target's own legs stand in for the bank line's entry.
 */
import { formatDate, formatMoney, useT } from '../../i18n';
import type { BankInboxLine, DraftTarget, PayoutSettlementRef } from './model';
import { bookTargetOf, isCredit, lineDate } from './model';
import type { Lookups } from './lookups';
import { accountLabel } from './lookups';
import { useTargetCompose } from './useBankCompose';

/** One line of an entry the payout posts. */
export interface PayoutEntryLine {
  accountId: string;
  debit: number;
  credit: number;
  taxCode: string | null;
  taxAmount: number | null;
}

/** One entry the payout posts; `date` null when the answer does not say it. */
export interface PayoutEntry {
  date: string | null;
  lines: PayoutEntryLine[];
}

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** `booking.entries` of a `compose_entry` answer for a payout target, read defensively; [] when absent. */
export function payoutEntriesOf(answer: unknown): PayoutEntry[] {
  const entries = rec(rec(answer)?.booking)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((e): PayoutEntry[] => {
    const entry = rec(e);
    if (entry === null || !Array.isArray(entry.lines)) return [];
    const lines = (entry.lines as unknown[]).flatMap((l): PayoutEntryLine[] => {
      const line = rec(l);
      const accountId = str(line?.account);
      const debit = int(line?.debit) ?? 0;
      const credit = int(line?.credit) ?? 0;
      if (accountId === null || (debit === 0) === (credit === 0)) return [];
      return [{ accountId, debit, credit, taxCode: str(line?.taxCode), taxAmount: int(line?.taxAmount) }];
    });
    return lines.length === 0 ? [] : [{ date: str(entry.date), lines }];
  });
}

/** The bank line's own entry from the target's legs (gross, the stated VAT beside), while the engine has not answered. */
export function payoutEntryOfLegs(line: BankInboxLine, bankLedger: string | null, target: Extract<DraftTarget, { kind: 'accounts' }>): PayoutEntry {
  const credit = isCredit(line);
  const lines: PayoutEntryLine[] = [];
  const total = target.legs.reduce((s, l) => s + l.amountMinor, 0);
  if (bankLedger !== null) lines.push({ accountId: bankLedger, debit: credit ? total : 0, credit: credit ? 0 : total, taxCode: null, taxAmount: null });
  // D221 (critic r1 CR-2): a part the proposal moves (a payout rule's kept account change) shows on its new account.
  const moved = new Map((target.settlement?.overrides ?? []).map((o) => [o.leg, o.accountId]));
  for (const [i, l] of target.legs.entries()) {
    // A leg with the line books opposite the bank; a negative one (a fee, a transfer) on the bank's side.
    const opposite = l.amountMinor > 0;
    const amount = Math.abs(l.amountMinor);
    const onCredit = credit === opposite;
    lines.push({ accountId: moved.get(i) ?? l.accountId, debit: onCredit ? 0 : amount, credit: onCredit ? amount : 0, taxCode: l.taxCode !== '' ? l.taxCode : null, taxAmount: l.taxAmountMinor ?? null });
  }
  return { date: lineDate(line), lines };
}

/** Every entry the payout posts: the engine's preview once it answers, the target's legs until then. */
export function usePayoutEntries(workspaceId: string, line: BankInboxLine, bankLedger: string | null, target: (Extract<DraftTarget, { kind: 'accounts' }> & { settlement: PayoutSettlementRef }) | null): PayoutEntry[] {
  const compose = useTargetCompose(workspaceId, line.bankTxnId, target === null ? null : bookTargetOf(target));
  if (target === null) return [];
  const read = compose.status === 'answered' ? payoutEntriesOf(compose.answer) : [];
  return read.length > 0 ? read : [payoutEntryOfLegs(line, bankLedger, target)];
}

/**
 * The entries as small read-only tables, each under its date (the bank line's date for the first when the answer
 * names none; "frühere MWST-Periode" for a later one without). `from` skips the entries a host already shows.
 */
export function PayoutEntriesTable({ entries, line, lookups, from = 0 }: { entries: readonly PayoutEntry[]; line: BankInboxLine; lookups: Lookups; from?: number }) {
  const t = useT();
  const shown = entries.slice(from);
  if (shown.length === 0) return null;
  const money = (minor: number) => formatMoney(minor, line.currency).slice(line.currency.length + 1);
  return (
    <div className="bank-payout-entries" data-payout-entries="">
      {shown.map((entry, i) => {
        const index = from + i;
        const own = lineDate(line);
        const heading = entry.date !== null ? formatDate(entry.date) : index === 0 && own !== null ? formatDate(own) : t('bankInbox.payoutPlan.earlierPeriod');
        return (
          <table key={index} className="bank-mini bank-payout-entry" aria-label={t('bankInbox.payoutPlan.entry', { date: heading })} data-payout-entry={index}>
            <caption className="bank-mini__label">{heading}</caption>
            <thead>
              <tr>
                <th scope="col">{t('bankInbox.legs.account')}</th>
                <th scope="col" className="bank-mini__num">{t('bankInbox.legs.debit')}</th>
                <th scope="col" className="bank-mini__num">{t('bankInbox.legs.credit')}</th>
                <th scope="col">{t('lines.legs.vat')}</th>
              </tr>
            </thead>
            <tbody>
              {entry.lines.map((l, j) => (
                <tr key={j}>
                  <td>{accountLabel(lookups, l.accountId)}</td>
                  <td className="bank-mini__num t-num">{l.debit > 0 ? money(l.debit) : ''}</td>
                  <td className="bank-mini__num t-num">{l.credit > 0 ? money(l.credit) : ''}</td>
                  <td>{l.taxCode === null ? '' : l.taxAmount === null ? l.taxCode : `${l.taxCode} ${money(l.taxAmount)}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        );
      })}
    </div>
  );
}
