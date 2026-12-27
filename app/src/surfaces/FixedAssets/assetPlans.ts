/**
 * Geplante Anschaffungen (H01 US-H01.29, H09 US-H09.16; the owner's pick of 26.12.2026): what the book answers, read into
 * one shape, and the few rules of the screen. No figure is computed here: the book's own amounts are added up per month.
 */
import { formatMoney } from '../../i18n';

export interface PlanYear {
  year: number;
  months: number;
  amountRappen: number;
}

export interface Plan {
  id: string;
  name: string;
  categoryId: string;
  categoryName: string;
  plannedOn: string;
  payOn: string;
  costRappen: number;
  taxCode: string | null;
  payRappen: number | null;
  /** What the person set apart from the category; null follows it. */
  ownUsefulLifeMonths: number | null;
  ownResidualRappen: number | null;
  ownPayOn: string | null;
  usefulLifeMonths: number | null;
  residualValueRappen: number;
  depreciation: { firstRappen: number; years: PlanYear[]; endsOn: string | null } | null;
  note: string | null;
  status: 'planned' | 'bought' | 'dropped';
  late: boolean;
  assetId: string | null;
  assetNumber: string | null;
}

/** What `asset_plan_set` takes; a field that is left out stays, null empties it. */
export interface PlanPatch {
  name?: string;
  categoryId?: string;
  plannedOn?: string;
  payOn?: string | null;
  costRappen?: number;
  taxCode?: string | null;
  usefulLifeMonths?: number | null;
  residualValueRappen?: number | null;
  note?: string | null;
  status?: Plan['status'];
  assetId?: string | null;
}

export interface PlanCategory {
  id: string;
  name: string;
  usefulLifeMonths: number | null;
  residualRappen: number | null;
  residualPct: number;
  active: boolean;
}

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec).filter((r): r is Record<string, unknown> => r !== null) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

/** The figure without its currency, for a column or a field whose head says CHF. */
export const figure = (rappen: number): string => formatMoney(rappen, 'CHF').slice('CHF '.length);

export function parsePlan(v: unknown): Plan | null {
  const r = rec(v);
  const id = str(r?.id);
  const plannedOn = str(r?.plannedOn);
  const cost = int(r?.costRappen);
  if (r === null || id === null || plannedOn === null || cost === null) return null;
  const d = rec(r.depreciation);
  return {
    id,
    name: str(r.name) ?? '',
    categoryId: str(r.categoryId) ?? '',
    categoryName: str(r.categoryName) ?? '',
    plannedOn,
    payOn: str(r.payOn) ?? plannedOn,
    costRappen: cost,
    taxCode: str(r.taxCode),
    payRappen: int(r.payRappen),
    ownUsefulLifeMonths: int(r.ownUsefulLifeMonths),
    ownResidualRappen: int(r.ownResidualRappen),
    ownPayOn: str(r.ownPayOn),
    usefulLifeMonths: int(r.usefulLifeMonths),
    residualValueRappen: int(r.residualValueRappen) ?? 0,
    depreciation:
      d === null
        ? null
        : {
            firstRappen: int(d.firstRappen) ?? 0,
            years: list(d.years).map((y) => ({ year: int(y.year) ?? 0, months: int(y.months) ?? 0, amountRappen: int(y.amountRappen) ?? 0 })),
            endsOn: str(d.endsOn),
          },
    note: str(r.note),
    status: r.status === 'bought' || r.status === 'dropped' ? r.status : 'planned',
    late: r.late === true,
    assetId: str(r.assetId),
    assetNumber: str(r.assetNumber),
  };
}

export function parsePlans(body: unknown): { plans: Plan[]; today: string } | null {
  const b = rec(body);
  const today = str(b?.today);
  if (b === null || today === null || !Array.isArray(b.plans)) return null;
  return { today, plans: b.plans.map(parsePlan).filter((p): p is Plan => p !== null) };
}

export function parsePlanCategories(body: unknown): PlanCategory[] {
  return list(rec(body)?.categories).flatMap((c) => {
    const id = str(c.id);
    if (id === null) return [];
    return [{ id, name: str(c.name) ?? id, usefulLifeMonths: int(c.usefulLifeMonths), residualRappen: int(c.residualValueRappen), residualPct: typeof c.residualValuePct === 'number' ? c.residualValuePct : 0, active: c.active !== false }];
  });
}

/** One line of a month: an asset of the register (its number before its name) or a plan. */
export interface MonthLine {
  key: string;
  name: string;
  amountRappen: number;
  planned: boolean;
}

/** A calendar year of depreciation as the book answers it: booked months and open months are one figure. */
export interface PlanYearView {
  year: number;
  own: number[];
  planned: number[];
  lines: MonthLine[][];
  /** The assets that are written off by units: no forecast without them. */
  withoutUnits: string[];
}

export const monthsOf = (year: number): string[] => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);

export function parseYear(body: unknown, year: number): PlanYearView | null {
  const b = rec(body);
  if (b === null || !Array.isArray(b.periods)) return null;
  const months = monthsOf(year);
  const periods = new Map(list(b.periods).map((p) => [str(p.period), p]));
  const at = (field: string) => months.map((m) => int(periods.get(m)?.[field]) ?? 0);
  const [open, booked] = [at('totalAmountRappen'), at('bookedAmountRappen')];
  const sums = months.map(() => new Map<string, MonthLine>());
  const add = (rows: Record<string, unknown>[], id: string, planned: boolean) => {
    for (const r of rows) {
      const key = str(r[id]);
      if (key === null) continue;
      const name = planned ? (str(r.name) ?? '') : `${str(r.number) ?? ''} ${str(r.name) ?? ''}`.trim();
      for (const l of list(r.lines)) {
        const i = months.indexOf(str(l.period) ?? '');
        const amount = int(l.amountRappen) ?? 0;
        if (i < 0 || amount === 0) continue;
        const known = sums[i]?.get(key);
        sums[i]?.set(key, { key, name, planned, amountRappen: (known?.amountRappen ?? 0) + amount });
      }
    }
  };
  add(list(b.booked), 'assetId', false);
  add(list(b.detail), 'assetId', false);
  add(list(b.planned), 'planId', true);
  return {
    year,
    own: months.map((_, i) => (open[i] ?? 0) + (booked[i] ?? 0)),
    planned: at('plannedAmountRappen'),
    lines: sums.map((m) => [...m.values()]),
    withoutUnits: list(b.assetsWithoutUnits).map((a) => `${str(a.number) ?? ''} ${str(a.name) ?? ''}`.trim()),
  };
}

export const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);
/** Still planned and not late: what both forecasts count (`countedPlans`). */
export const counts = (p: Plan): boolean => p.status === 'planned' && !p.late;

/** What the plans pay in each month of a year. */
export function paymentsOf(plans: readonly Plan[], year: number): { months: number[]; lines: MonthLine[][] } {
  const lines = monthsOf(year).map((m) =>
    plans.filter((p) => counts(p) && p.payOn.slice(0, 7) === m && p.payRappen !== null).map((p) => ({ key: p.id, name: p.name, planned: true, amountRappen: p.payRappen ?? 0 })),
  );
  return { lines, months: lines.map((l) => sum(l.map((x) => x.amountRappen))) };
}

/** The same day `n` months on; a month without that day gives its last one. */
export function addMonths(day: string, n: number): string {
  const at = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1 + n;
  const [y, m] = [Math.floor(at / 12), (at % 12) + 1];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(Math.min(Number(day.slice(8, 10)), last)).padStart(2, '0')}`;
}

export const monthsBetween = (from: string, to: string): number => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

/** The next month in which a day that has passed has not: «Auf 15.01.2027 verschieben». */
export function laterDay(day: string, today: string): string {
  let n = Math.max(0, monthsBetween(day, today));
  while (addMonths(day, n) < today) n += 1;
  return addMonths(day, n);
}

/** What moving a plan by months writes: the day of use, and the payment with it when it has a day of its own. */
export function movedBy(p: Plan, n: number): PlanPatch {
  return { plannedOn: addMonths(p.plannedOn, n), ...(p.ownPayOn === null ? {} : { payOn: addMonths(p.ownPayOn, n) }) };
}

/** The plan as its fields hold it: what an undo writes back, and what a stored patch is compared with. */
export function fieldsOf(p: Plan): Required<PlanPatch> {
  return {
    name: p.name,
    categoryId: p.categoryId,
    plannedOn: p.plannedOn,
    payOn: p.ownPayOn,
    costRappen: p.costRappen,
    taxCode: p.taxCode,
    usefulLifeMonths: p.ownUsefulLifeMonths,
    residualValueRappen: p.ownResidualRappen,
    note: p.note,
    status: p.status,
    assetId: p.assetId,
  };
}

/** Of `want`, only what differs from the plan. */
export function differs(p: Plan, want: PlanPatch): PlanPatch {
  const now = fieldsOf(p) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(want).filter(([k, v]) => now[k] !== v)) as PlanPatch;
}

export const complete = (p: PlanPatch): boolean => (p.name ?? '') !== '' && (p.categoryId ?? '') !== '' && (p.plannedOn ?? '') !== '' && (p.costRappen ?? 0) > 0;
