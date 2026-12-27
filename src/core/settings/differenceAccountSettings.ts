/** A22 US-A22.10: the settings that name the accounts of exchange differences, and how a value reads. A leaf. */

export type DifferenceArea = 'sales' | 'purchase' | 'valuation';
export type DifferenceSide = 'gain' | 'loss';

const AREAS: readonly DifferenceArea[] = ['sales', 'purchase', 'valuation'];

export const differenceAccountSetting = (area: DifferenceArea, side: DifferenceSide): string => `fx.${area}_${side}_account`;

export const DIFFERENCE_ACCOUNT_SETTINGS: readonly string[] = AREAS.flatMap((area) => [differenceAccountSetting(area, 'gain'), differenceAccountSetting(area, 'loss')]);

export interface DifferenceAccounts {
  /** For every currency that has none of its own; null: TILL's own account. */
  readonly other: string | null;
  readonly byCurrency: ReadonlyMap<string, string>;
}

/** `6950`, `EUR 6951` or both with a comma between them; empty names none. A currency or the rest named twice is unreadable. */
export function readDifferenceAccounts(raw: string): DifferenceAccounts | { unreadable: string } {
  let other: string | null = null;
  const byCurrency = new Map<string, string>();
  for (const part of raw.split(/[,;]/).map((p) => p.trim())) {
    if (part === '') continue;
    const match = /^(?:([A-Za-z]{3})[\s:=]+)?(\d{1,12})$/.exec(part);
    if (match === null) return { unreadable: part };
    const currency = match[1]?.toUpperCase();
    const number = match[2] as string;
    if (currency === undefined ? other !== null : byCurrency.has(currency)) return { unreadable: part };
    if (currency === undefined) other = number;
    else byCurrency.set(currency, number);
  }
  return { other, byCurrency };
}

/** The number a value names for a currency, or null. */
export function differenceAccountFor(raw: string, currency: string): string | null {
  const read = readDifferenceAccounts(raw);
  return 'unreadable' in read ? null : (read.byCurrency.get(currency) ?? read.other);
}
