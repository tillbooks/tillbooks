/**
 * A46 K2 (US-A46.68, .69, .72, .80): the mapping rule and the unmapped balances, PURE.
 *
 * "A row, else the same number" lives in ONE function, `effectiveGroupAccount`, which `group_check` and the run (K7)
 * both call, so the check and the run cannot disagree. No import, no I/O, no clock: the run's purity rules (§3.3).
 */

/** One mapping version of one company (the shape of the port's `MappingRow`, the fields the rule reads). */
export interface MappingVersion {
  readonly accountNumber: string;
  readonly validFrom: string;
  readonly seq: number;
  readonly groupAccountNumber: string | null;
  readonly excluded: boolean;
}

export interface EffectiveMapping {
  /** The Konzern account the company account counts on at `at`. */
  readonly groupAccountNumber: string;
  readonly excluded: boolean;
  /** Whether a mapping row decided it (false: the same number, no row). */
  readonly mapped: boolean;
}

/**
 * The Konzern account of company account `accountNumber` on `at`: among the company's rows for that account, the
 * greatest `validFrom` not after `at`, then the highest `seq` (a correction with the same date wins). No row: the
 * same number. A row with no target (NULL) also means the same number.
 */
export function effectiveGroupAccount(rows: readonly MappingVersion[], accountNumber: string, at: string): EffectiveMapping {
  let best: MappingVersion | undefined;
  for (const r of rows) {
    if (r.accountNumber !== accountNumber || r.validFrom > at) continue;
    if (best === undefined || r.validFrom > best.validFrom || (r.validFrom === best.validFrom && r.seq > best.seq)) best = r;
  }
  if (best === undefined) return { groupAccountNumber: accountNumber, excluded: false, mapped: false };
  return { groupAccountNumber: best.groupAccountNumber ?? accountNumber, excluded: best.excluded, mapped: true };
}

/** One company account with its figures for the window (closing for a Bilanz account, movement for Erfolg). */
export interface AccountFigure {
  readonly number: string;
  readonly type: string;
  readonly closingMinor: number;
  readonly debitMinor: number;
  readonly creditMinor: number;
}

export interface BalanceFinding {
  readonly code: 'unmapped_balance' | 'excluded_balance';
  readonly accountNumber: string;
  readonly groupAccountNumber: string;
  readonly amountMinor: number;
}

const BILANZ_TYPES: readonly string[] = ['asset', 'liability', 'equity'];

/** The amount that counts for an account: a Bilanz account's closing balance, an Erfolg account's movement. */
export function countedAmount(figure: AccountFigure): number {
  return BILANZ_TYPES.includes(figure.type) ? figure.closingMinor : figure.debitMinor - figure.creditMinor;
}

/**
 * The balances of one company that the consolidation would lose: a nonzero amount (`countedAmount`) whose
 * effective Konzern account is not in force in the chart (`unmapped_balance`), or that is excluded
 * (`excluded_balance`, never dropped in silence). A zero amount is not listed.
 */
export function unmappedBalances(
  figures: readonly AccountFigure[],
  rows: readonly MappingVersion[],
  chart: ReadonlySet<string>,
  at: string,
): BalanceFinding[] {
  const out: BalanceFinding[] = [];
  for (const f of figures) {
    const amount = countedAmount(f);
    if (amount === 0) continue;
    const eff = effectiveGroupAccount(rows, f.number, at);
    if (eff.excluded) out.push({ code: 'excluded_balance', accountNumber: f.number, groupAccountNumber: eff.groupAccountNumber, amountMinor: amount });
    else if (!chart.has(eff.groupAccountNumber)) {
      out.push({ code: 'unmapped_balance', accountNumber: f.number, groupAccountNumber: eff.groupAccountNumber, amountMinor: amount });
    }
  }
  return out;
}
