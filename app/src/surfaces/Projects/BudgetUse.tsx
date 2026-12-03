/** The budget use of one project as a bar and its share, shared by the list (pick A) and the lanes (option C). */

/** One project's figures from `costing_pl_list` (B03, base currency): budget use, hours, unbilled, margin. */
export interface PlRow {
  projectId: string;
  marginMinor?: number;
  timeMinutes?: number;
  budgetUsedBp?: number | null;
  overBudget?: boolean | null;
  unbilledMinor?: number;
}

/** The budget use as a bar and its share; a project without a budget shows nothing (D10). */
export function BudgetUse({ bp, over, label }: { bp: number | null | undefined; over: boolean; label: string }) {
  if (bp === null || bp === undefined) return null;
  const share = bp / 10000;
  return (
    <span className="projects-use" title={label}>
      <span className="projects-use-bar" aria-hidden="true">
        <span className={`projects-use-fill${over ? ' projects-use-fill--over' : ''}`} style={{ transform: `scaleX(${Math.min(1, share)})` }} />
      </span>
      <span className="projects-use-pct t-num">{Math.round(share * 100)}%</span>
    </span>
  );
}
