/**
 * Lohn US-Q02.12 (li-ded-order, slice L4): the ONE order in which a wage is read from top to bottom. It is what the
 * preview shows and the order the payout takes, never the order bases are computed in: Quellensteuer is reckoned on
 * its own wage, not on what the social deductions left. Fixed (Swissdec, SchKG), so it is no setting. Pure.
 */

export const DEDUCTION_STEPS = ['social', 'qst', 'net', 'advance', 'offset', 'garnishment', 'split'] as const;
export type DeductionStep = (typeof DEDUCTION_STEPS)[number];

export interface DeductionRow {
  step: DeductionStep;
  /** What the step takes; for `net` the net itself. */
  amountMinor: number;
  /** What is left after it. */
  remainderMinor: number;
}

/**
 * The rows of one person, in the fixed order whatever order they are given in. A step nothing is taken by is left out;
 * `net` always shows. `startMinor` is the gross, or the net when the payroll program reckoned it.
 */
export function deductionOrder(startMinor: number, taken: readonly { step: Exclude<DeductionStep, 'net'>; amountMinor: number }[]): DeductionRow[] {
  const rows: DeductionRow[] = [];
  let left = startMinor;
  for (const step of DEDUCTION_STEPS) {
    if (step === 'net') {
      rows.push({ step, amountMinor: left, remainderMinor: left });
      continue;
    }
    const amountMinor = taken.filter((t) => t.step === step).reduce((n, t) => n + t.amountMinor, 0);
    if (amountMinor === 0) continue;
    left -= amountMinor;
    rows.push({ step, amountMinor, remainderMinor: left });
  }
  return rows;
}
