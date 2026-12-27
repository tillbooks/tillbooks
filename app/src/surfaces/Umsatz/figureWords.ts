/** D203 and turnover-2, the words the Umsatz page shares: what Buchen would add, a source's name. */

/** What the review says Buchen would add (the to_book rows' turnover and VAT). */
export interface ToBook {
  count: number;
  netMinor: number;
  vatMinor: number;
  /** How many of the counted rows the producer dated outside the period (Buchen books them too). */
  outside: number;
  /** Every one of them is a sale, so the words can say so. */
  sales: boolean;
}

export type T = (key: string, vars?: Record<string, string | number>) => string;

/** A source's words: the settlement source by its system and processor, the invoices, the other entries. */
export function sourceLabel(t: T, s: { kind: string; system: string | null; processor: string | null }): string {
  if (s.kind === 'settlement') return `${s.system ?? ''} · ${s.processor ?? ''}`;
  return t(`umsatz.figures.source.${s.kind === 'invoices' ? 'invoices' : 'other'}`);
}
