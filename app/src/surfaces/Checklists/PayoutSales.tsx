/**
 * What only a payout books and has not booked yet (G22 §11.6, D358), said where the seal of the year is asked for: how many,
 * their sum, and what happens after the close. Confirming is the answer; it names the figures that stood there.
 */
import { formatMoney, useT } from '../../i18n';

const FIGURES = ['events', 'amountMinor', 'others', 'othersAmountMinor'] as const;
/** Sales and refunds (`events`), and beside them fees and transfers (`others`). */
export type PayoutSales = Record<(typeof FIGURES)[number], number>;

export function parsePayoutSales(raw: unknown): PayoutSales | null {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  return r === null || !FIGURES.every((f) => typeof r[f] === 'number') ? null : (Object.fromEntries(FIGURES.map((f) => [f, r[f]])) as PayoutSales);
}

/** What `close_year` hears when the person confirmed what the note says. */
export const payoutSalesAnswer = (sales: PayoutSales | null): Record<string, unknown> => (sales === null ? {} : { payoutSalesSeen: sales });

/** The figures in words, also on the card of an agent that proposes the close. */
export function payoutSalesText(t: ReturnType<typeof useT>, sales: PayoutSales, currency: string): string {
  const line = (key: string, count: number, amountMinor: number): string[] => (count === 0 ? [] : [t(`checklists.seal.${key}${count === 1 ? 'One' : ''}`, { count, amount: formatMoney(amountMinor, currency) })]);
  return [...line('sales', sales.events, sales.amountMinor), ...line('others', sales.others, sales.othersAmountMinor)].join(' ');
}

export function PayoutSalesNote({ sales, currency }: { sales: PayoutSales; currency: string }) {
  const t = useT();
  return (
    <p className="chk-missing-rates" data-testid="payout-sales">
      {payoutSalesText(t, sales, currency)} {t('checklists.seal.payout')}
    </p>
  );
}
