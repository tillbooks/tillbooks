/**
 * The Projects surface's data shapes and the two engine-enum mirrors it renders from.
 *
 * `PROJECT_STATUSES` is MIRRORED, NOT INVENTED (`src/core/projects/enums.ts`); the pairing is
 * registered in `test/style/studio-mirrors-engine-enums.test.mjs`, so a drift reddens the gate
 * rather than shipping a status the engine refuses. `NEXT_STATUSES` restates the transition table
 * as "what may this status become": a drift here costs an `invalid_transition` rejection the
 * operator can read, never a silent wrong write.
 */

export const PROJECT_STATUSES = ['draft', 'active', 'on_hold', 'closed'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** The legal next statuses per current status (the engine's PROJECT_TRANSITIONS, regrouped). */
export const NEXT_STATUSES: Record<ProjectStatus, readonly ProjectStatus[]> = {
  draft: ['active'],
  active: ['on_hold', 'closed'],
  on_hold: ['active', 'closed'],
  closed: ['active'],
};

export interface Project {
  id: string;
  code: string;
  name: string;
  contactId: string;
  status: ProjectStatus;
  currency: string;
  budgetMinor: number;
  budgetHours: number;
  budgetBaseMinor: number | null;
  fxRate: string | null;
  startsOn: string | null;
  endsOn: string | null;
  parentId: string | null;
  // D239 (B00): the record fields. Optional so a reply from an older engine still renders.
  budgetMinutes?: number;
  billingMethod?: BillingMethod;
  fixedFeeMinor?: number | null;
  kind?: 'client' | 'internal';
  managerUserId?: string | null;
  description?: string | null;
  customerReference?: string | null;
  isTemplate?: boolean;
}

/** D239 pj-proj-billing-method: how a project is billed. */
export const BILLING_METHODS = ['hourly', 'fixed', 'none'] as const;
export type BillingMethod = (typeof BILLING_METHODS)[number];

/** D239 pj-bud-hours: "7,5", "7.5" or "7:30" as decimal hours, or null when it is not a duration. */
export function parseHours(input: string): number | null {
  const v = input.trim();
  if (v === '') return 0;
  const colon = /^(\d+):([0-5]\d)$/.exec(v);
  if (colon !== null) return Number(colon[1]) + Number(colon[2]) / 60;
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(v)) return null;
  const dec = Number(v.replace(',', '.'));
  // The engine keeps the budget to the minute, so 7,5 (450) passes and 0,01 (0.6 minutes) does not.
  return Math.abs(dec * 60 - Math.round(dec * 60)) < 1e-6 ? dec : null;
}

export interface Phase {
  id: string;
  projectId: string;
  name: string;
  sort: number;
  budgetMinor: number;
  budgetHours: number;
  milestoneOn: string | null;
  doneAt: string | null;
  feeMinor?: number | null;
  budgetMinutes?: number;
}

export interface PhaseStanding {
  phaseId: string;
  name: string;
  milestoneOn: string | null;
  doneAt: string | null;
  budgetMinor: number;
  budgetHours: number;
  actualCostMinor: number;
  actualHours: number;
  remainingMinor: number;
  remainingHours: number;
  overBudget: boolean;
}

export interface BudgetActual {
  budgetMinor: number;
  budgetHours: number;
  actualCostMinor: number;
  actualHours: number;
  remainingMinor: number;
  remainingHours: number;
  overBudget: boolean;
  currency: string;
  phases: PhaseStanding[];
}

export interface ContactOption {
  id: string;
  name: string;
}

/** A fresh per-click idempotency key (the Items surface idiom). */
export function idemKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Parse a decimal money string ("1'234.50", "1234,5") into integer Rappen, or null when it is not
 * an amount. Integer arithmetic on the split halves (P2): no float ever touches the Rappen.
 */
export function parseAmountToMinor(text: string): number | null {
  const cleaned = text.replace(/['\s]/g, '').replace(',', '.');
  if (cleaned.length === 0) return null;
  const m = /^(\d+)(?:\.(\d{0,2}))?$/.exec(cleaned);
  if (m === null) return null;
  const whole = Number(m[1]);
  const rappen = Number((m[2] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(whole * 100 + rappen)) return null;
  return whole * 100 + rappen;
}

/**
 * Order projects for the nested list: each root followed by its children. By code, unless `order` is null: then the
 * rows keep the order they come in (a sorted list orders the roots and, under each, its children).
 */
export function nestProjects(projects: readonly Project[], order: ((a: Project, b: Project) => number) | null = (a, b) => a.code.localeCompare(b.code)): { project: Project; isChild: boolean }[] {
  const byParent = new Map<string, Project[]>();
  const roots: Project[] = [];
  const ids = new Set(projects.map((p) => p.id));
  for (const p of projects) {
    // A child whose parent is filtered OUT of the current list renders as a root: hiding it with an
    // absent parent would make a status filter silently swallow sub-projects.
    if (p.parentId !== null && ids.has(p.parentId)) {
      const list = byParent.get(p.parentId) ?? [];
      list.push(p);
      byParent.set(p.parentId, list);
    } else {
      roots.push(p);
    }
  }
  const ordered = (list: Project[]) => (order === null ? list : list.sort(order));
  const out: { project: Project; isChild: boolean }[] = [];
  const push = (p: Project, isChild: boolean) => {
    out.push({ project: p, isChild });
    for (const child of ordered(byParent.get(p.id) ?? [])) push(child, true);
  };
  for (const root of ordered(roots)) push(root, false);
  return out;
}
