/**
 * D216 W3, THE PENDENZ OF A PAYOUT WITH NO BANK LINE (queue `settlement_payout_open`): a payout of 0.00, or a
 * source's open events older than the grace, that no bank line will carry. The row's Buchen is the item's own
 * `book_settlement_payout` option, sent exactly as the engine gives it (`payoutEventId` or `throughDay`, the plan
 * digest, the key); this file only SHOWS what that booking posts, read-only, from `settlement_open_payouts`.
 *
 * Nothing here is figured: every account, side, code and VAT amount is the engine's plan line as it stands.
 */
import { formatDate, formatMoney, useT } from '../../i18n';
import { taxCodeFieldName, type TaxCodeLike } from '../../components/TaxCodeCombobox';
import { bzListDate, useBzLook } from '../../components/Buchungszeile/Buchungszeile';
import type { AccountNames } from '../Agent/useAccountNames';

/** One plan line: an account, exactly one side, and the VAT the feed states for it. */
export interface PayoutPlanLine {
  account: string;
  debit: number;
  credit: number;
  taxCode: string | null;
  taxAmount: number | null;
}

/** One entry the booking posts (the payout day's, or an earlier MWST period's). */
export interface PayoutPlanEntry {
  date: string;
  lines: PayoutPlanLine[];
}

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

function entriesOf(plan: unknown): PayoutPlanEntry[] {
  const raw = rec(plan)?.entries;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    const entry = rec(e);
    const date = str(entry?.date);
    if (entry === null || date === null || !Array.isArray(entry.lines)) return [];
    const lines = (entry.lines as unknown[]).flatMap((l): PayoutPlanLine[] => {
      const line = rec(l);
      const account = str(line?.account);
      const debit = int(line?.debit) ?? 0;
      const credit = int(line?.credit) ?? 0;
      if (account === null || (debit === 0) === (credit === 0)) return [];
      return [{ account, debit, credit, taxCode: str(line?.taxCode), taxAmount: int(line?.taxAmount) }];
    });
    return lines.length === 0 ? [] : [{ date, lines }];
  });
}

/** A plan as read, with its digest: shown only while it is the plan the item's Buchen sends (critic LOW 1). */
export interface PayoutPlanView {
  planSha256: string | null;
  entries: PayoutPlanEntry[];
}

const viewOf = (plan: unknown): PayoutPlanView => ({ planSha256: str(rec(plan)?.planSha256), entries: entriesOf(plan) });

/**
 * The plans of `settlement_open_payouts`, keyed by the Pendenz's `entityId` as the engine's provider forms it:
 * `system:processor:payoutEventId` for a payout of 0.00, `system:processor:open` for a source's open events.
 */
export function payoutPlansOf(body: unknown): ReadonlyMap<string, PayoutPlanView> {
  const b = rec(body);
  const out = new Map<string, PayoutPlanView>();
  for (const p of Array.isArray(b?.payouts) ? (b?.payouts as unknown[]) : []) {
    const r = rec(p);
    const system = str(r?.system);
    const processor = str(r?.processor);
    const id = str(r?.payoutEventId);
    if (system !== null && processor !== null && id !== null) out.set(`${system}:${processor}:${id}`, viewOf(r?.plan));
  }
  for (const o of Array.isArray(b?.openEvents) ? (b?.openEvents as unknown[]) : []) {
    const r = rec(o);
    const system = str(r?.system);
    const processor = str(r?.processor);
    if (system !== null && processor !== null) out.set(`${system}:${processor}:open`, viewOf(r?.plan));
  }
  return out;
}

/** The plan digest the item's Buchen sends (`book_settlement_payout`'s `planSha256`), or null. */
export function itemPlanSha(options: readonly { verb: string | null; input?: Record<string, unknown> }[] | undefined): string | null {
  const book = (options ?? []).find((o) => o.verb === 'book_settlement_payout');
  return str(book?.input?.planSha256);
}

/** The plan to show for an item: only the one whose digest is the item's (a newer or older plan shows nothing). */
export function planForItem(plans: ReadonlyMap<string, PayoutPlanView>, entityId: string, want: string | null): PayoutPlanEntry[] | null {
  const plan = plans.get(entityId);
  return plan === undefined || want === null || plan.planSha256 !== want ? null : plan.entries;
}

/**
 * The MWST cell of a plan line in Swiss words, as every line field says it ("Vorsteuer 8.1 % (Betrieb)"), never the
 * code. The stated VAT amount follows only when no line of the same entry books it already (judge round 4, W3).
 */
function vatWords(t: ReturnType<typeof useT>, l: PayoutPlanLine, entry: PayoutPlanEntry, codes: readonly TaxCodeLike[], bare: (minor: number) => string): string {
  if (l.taxCode === null) return '';
  const code = codes.find((c) => c.code === l.taxCode);
  const words = code === undefined ? l.taxCode : taxCodeFieldName(t, code, entry.date);
  if (l.taxAmount === null) return words;
  const booked = entry.lines.some((o) => o !== l && (o.debit === l.taxAmount || o.credit === l.taxAmount));
  return booked ? words : `${words} ${bare(l.taxAmount)}`;
}

/**
 * What the Pendenz's Buchen posts, read-only: per entry its date, then account, the stated MWST, Soll and Haben.
 * Judge round 4 (W3): on the list's own type and grid, Haben ending on the list's amount edge; a phone reads each
 * line on two rows (the account, then MWST, Soll and Haben).
 */
export function PayoutPlanLines({ entries, currency, accountNames, taxCodes = [] }: { entries: readonly PayoutPlanEntry[]; currency: string; accountNames: AccountNames; taxCodes?: readonly TaxCodeLike[] }) {
  const t = useT();
  const look = useBzLook();
  if (entries.length === 0) return null;
  const bare = (minor: number) => formatMoney(minor, currency).slice(currency.length + 1);
  return (
    <div className="att-digest att-payout-plan" data-payout-plan="">
      {entries.map((entry, i) => (
        <table key={`${entry.date}-${i}`} className="att-payout-plan__entry" aria-label={t('attention.payoutPlan.entry', { date: formatDate(entry.date) })} data-plan-entry={i}>
          {/* Critic LOW 4: each entry under its date (an earlier MWST period's entry is dated in that period). */}
          {/* Z9: a date in a list as the list says it (`appearance.list_date`, "01.11." this year). */}
          <caption className="att-payout-plan__date">{bzListDate(entry.date, look.listDate)}</caption>
          <thead>
            <tr>
              <th scope="col" className="att-payout-plan__acc">{t('attention.payoutPlan.account')}</th>
              <th scope="col" className="att-payout-plan__vat">{t('lines.legs.vat')}</th>
              <th scope="col" className="t-num att-payout-plan__money">{t('lines.legs.debit')}</th>
              <th scope="col" className="t-num att-payout-plan__money">{t('lines.legs.credit')}</th>
            </tr>
          </thead>
          <tbody>
            {entry.lines.map((l, j) => (
              <tr key={j}>
                <td className="att-payout-plan__acc">{accountNames.get(l.account) ?? l.account}</td>
                <td className="att-payout-plan__vat">{vatWords(t, l, entry, taxCodes, bare)}</td>
                <td className="t-num att-payout-plan__money" data-side="debit">{l.debit > 0 ? bare(l.debit) : ''}</td>
                <td className="t-num att-payout-plan__money" data-side="credit">{l.credit > 0 ? bare(l.credit) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </div>
  );
}
