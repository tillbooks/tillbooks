/**
 * D243 R03, the Tagesumsatz tab: the pure helpers. Money stays the engine's: the form sends integer Rappen and shows
 * the net and tax `preview_cash_takings` computed (one rounding rule, the VAT engine's), never its own sums of VAT.
 */

/** A francs entry (`108.10`, `108,10`, `1'080.10`, `108`) to integer Rappen; null when it is not an amount. */
export function francsToMinor(text: string): number | null {
  const v = text.trim().replace(/['’\s]/g, '').replace(',', '.');
  if (v === '') return null;
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(v)) return null;
  const neg = v.startsWith('-');
  const [whole, frac = ''] = (neg ? v.slice(1) : v).split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) return null;
  return neg ? -minor : minor;
}

export const RATES = ['8.1', '2.6', '3.8', '0'] as const;
export const TENDERS = ['cash', 'card', 'twint', 'voucher'] as const;
export type TenderId = (typeof TENDERS)[number];

export interface RateRow {
  rate: string;
  gross: string;
}

export interface TenderRow {
  tender: TenderId;
  amount: string;
}

/** The payload rows the form can send, or null while a row is not an amount yet. */
export function payloadOf(rates: readonly RateRow[], tenders: readonly TenderRow[]): { lines: { rate: number; grossMinor: number }[]; tenders: { tender: TenderId; amountMinor: number }[] } | null {
  const lines: { rate: number; grossMinor: number }[] = [];
  for (const r of rates) {
    const m = francsToMinor(r.gross);
    if (m === null || m === 0) return null;
    lines.push({ rate: Number(r.rate), grossMinor: m });
  }
  const ts: { tender: TenderId; amountMinor: number }[] = [];
  for (const t of tenders) {
    const m = francsToMinor(t.amount);
    if (m === null || m === 0) return null;
    ts.push({ tender: t.tender, amountMinor: m });
  }
  if (lines.length === 0 || ts.length === 0) return null;
  return { lines, tenders: ts };
}

/** Σ tenders minus Σ gross, in Rappen, over the rows that are amounts (the live tender-sum check). */
export function tenderDifference(rates: readonly RateRow[], tenders: readonly TenderRow[]): number {
  const gross = rates.reduce((s, r) => s + (francsToMinor(r.gross) ?? 0), 0);
  const paid = tenders.reduce((s, t) => s + (francsToMinor(t.amount) ?? 0), 0);
  return paid - gross;
}
