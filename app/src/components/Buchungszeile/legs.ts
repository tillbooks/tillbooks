/**
 * D215: the engine's composed lines (`compose_entry`, mode `expand`) read as legs of the Buchungszeile: each leg a
 * Soll account, a Haben account and one amount, the bank side and the VAT legs plain. A reading of the engine's
 * lines, never a figure of the Studio's own.
 *
 *  - ONE bank line and every other line opposite it (the common booking): each other line pairs with the bank.
 *  - A Durchlaufkonto (`via`): the bank pairs with it, and every other line pairs with the Durchlaufkonto on the
 *    side it takes (the payout: 1020 / 1095, then 1095 / 3400, 1095 / 2200, 6945 / 1095, 1170 / 1095).
 *  - Anything else: each line alone on its side, the other side empty.
 *
 * A pair whose account is a VAT account of the answer is `derived` (plain, never a field).
 */

export interface ComposedLine {
  accountId: string;
  debit: number;
  credit: number;
}

export interface LegPair {
  key: string;
  /** The Soll account, or null (a line alone on the Haben side). */
  debitId: string | null;
  creditId: string | null;
  /** The account that is not the bank nor the Durchlaufkonto: the one a person may change. */
  otherId: string | null;
  minor: number;
  derived: boolean;
}

export function legPairsOf(lines: readonly ComposedLine[], bankLedgerId: string | null, viaId: string | null, vatIds: ReadonlySet<string>): LegPair[] {
  const bank = bankLedgerId === null ? [] : lines.filter((l) => l.accountId === bankLedgerId);
  const amount = (l: ComposedLine) => Math.max(l.debit, l.credit);
  const isDebit = (l: ComposedLine) => l.debit > 0;
  if (bank.length === 1 && bankLedgerId !== null) {
    const b = bank[0] as ComposedLine;
    const others = lines.filter((l) => l !== b);
    // Every other line opposite the bank: each pairs with it.
    if (others.every((o) => isDebit(o) !== isDebit(b))) {
      return others.map((o, i) => ({
        key: `${o.accountId}-${i}`,
        debitId: isDebit(b) ? bankLedgerId : o.accountId,
        creditId: isDebit(b) ? o.accountId : bankLedgerId,
        otherId: o.accountId,
        minor: amount(o),
        derived: vatIds.has(o.accountId),
      }));
    }
    // Through a Durchlaufkonto: the bank against it, the rest against it on their own side.
    if (viaId !== null && viaId !== '') {
      const out: LegPair[] = [];
      const viaOpposite = lines.filter((l) => l.accountId === viaId && isDebit(l) !== isDebit(b));
      const bankPairMinor = amount(b);
      out.push({ key: `bank-${viaId}`, debitId: isDebit(b) ? bankLedgerId : viaId, creditId: isDebit(b) ? viaId : bankLedgerId, otherId: null, minor: bankPairMinor, derived: false });
      const rest = lines.filter((l) => l !== b && l.accountId !== viaId);
      rest.forEach((o, i) => {
        out.push({
          key: `${o.accountId}-${i}`,
          debitId: isDebit(o) ? o.accountId : viaId,
          creditId: isDebit(o) ? viaId : o.accountId,
          otherId: o.accountId,
          minor: amount(o),
          derived: vatIds.has(o.accountId),
        });
      });
      if (viaOpposite.length > 0 || rest.length > 0) return out;
    }
  }
  return lines.map((l, i) => ({
    key: `${l.accountId}-${i}`,
    debitId: isDebit(l) ? l.accountId : null,
    creditId: isDebit(l) ? null : l.accountId,
    otherId: l.accountId === bankLedgerId ? null : l.accountId,
    minor: amount(l),
    derived: vatIds.has(l.accountId),
  }));
}

/** The net amount the engine booked on `accountId` (the first line on it), or null. */
export function netOn(lines: readonly ComposedLine[], accountId: string): number | null {
  const l = lines.find((x) => x.accountId === accountId);
  return l === undefined ? null : Math.max(l.debit, l.credit);
}
