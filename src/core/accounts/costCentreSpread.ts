/**
 * D285 (17.12.2026, the Kostenrechnung defects F1 to F3): ONE way to spread a booked amount over cost centres by a
 * key, shared by the bill line split, the supplier credit note and the purchase Skonto.
 *
 * Why the spread is booked as untagged transfer lines and not as one tagged line per part: the A02 gate
 * (`reconcileAndStampVat`) re-prices every tagged line on its own booked amount. Tagging each part would round the
 * VAT once per part again (the F1 defect: CHF 10.07 at 8.1 % in three parts books 0.81 instead of 0.82). So the VAT
 * is priced ONCE on the whole amount, on one tagged line that carries the cost centre of the largest part, and the
 * other parts' shares move to their cost centres on the SAME account with untagged lines. Per account and cost
 * centre the balances are exactly the key's shares; the VAT trace is the whole line's.
 */

/** One part of a key: its cost centre (null: none) and its weight (an amount or a percent, any positive figure). */
export interface SpreadPart {
  costCenterId: string | null;
  weight: number;
}

/**
 * `total` shared by `weights`, every share an integer, the shares summing to `total` exactly: the floor of each
 * proportional share, the rest Rappen to the largest weight (the first one on a tie), the rule
 * `expandSplits` already uses. Works for a negative total too (the sign is carried).
 */
export function shareByKey(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (sum <= 0) return weights.map((_w, i) => (i === 0 ? total : 0));
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const shares = weights.map((w) => Math.floor((abs * w) / sum));
  const rest = abs - shares.reduce((a, b) => a + b, 0);
  const largest = weights.indexOf(Math.max(...weights));
  shares[largest] = (shares[largest] as number) + rest;
  return shares.map((s) => sign * s);
}

/** The index of the part that carries the priced (tagged) line: the largest weight, the first on a tie. */
export function homePartIndex(parts: readonly SpreadPart[]): number {
  let best = 0;
  parts.forEach((p, i) => {
    if (p.weight > (parts[best] as SpreadPart).weight) best = i;
  });
  return best;
}

/** A journal line as the builders shape it: an account, one side, an optional cost centre. */
export interface SpreadLine {
  account: string;
  debit?: number;
  credit?: number;
  costCenter?: string;
}

/**
 * The transfer lines that move `amount` (booked on `side` of `account`, all on the home part's cost centre) to the
 * key's shares: for every other cost centre its share on `side`, and the sum of those on the other side of the home
 * cost centre. Parts on the home cost centre (or all parts on one) need no line, so the answer may be empty.
 */
export function spreadTransfers(account: string, side: 'debit' | 'credit', amount: number, parts: readonly SpreadPart[]): SpreadLine[] {
  if (parts.length < 2 || amount === 0) return [];
  const home = homePartIndex(parts);
  const homeCc = (parts[home] as SpreadPart).costCenterId;
  const shares = shareByKey(amount, parts.map((p) => p.weight));
  // Aggregate by cost centre so two parts on one cost centre move as one line, in the order the key names them.
  const moved = new Map<string, number>();
  parts.forEach((p, i) => {
    if (i === home || p.costCenterId === homeCc) return;
    const key = p.costCenterId ?? '';
    moved.set(key, (moved.get(key) ?? 0) + (shares[i] as number));
  });
  const out: SpreadLine[] = [];
  let away = 0;
  for (const [cc, share] of moved) {
    if (share === 0) continue;
    away += share;
    const line: SpreadLine = side === 'debit' ? { account, debit: share } : { account, credit: share };
    if (cc !== '') line.costCenter = cc;
    out.push(line);
  }
  if (away === 0) return [];
  const back: SpreadLine = side === 'debit' ? { account, credit: away } : { account, debit: away };
  if (homeCc !== null) back.costCenter = homeCc;
  return [back, ...out];
}
