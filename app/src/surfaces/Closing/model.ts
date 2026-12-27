/**
 * The page «Abschluss» (G22 §11): defensive parsers of `closing_overview` and `closing_get`, and the few facts the
 * page derives from them. Nothing here figures a state: open, done, waiting and the lock are the engine's answer.
 */
import { parseMissingRates, type MissingRates } from '../Checklists/MissingRates';
import { parsePayoutSales, type PayoutSales } from '../Checklists/PayoutSales';
import { parseRun, type RunView } from '../Checklists/model';

export const CLOSING_PHASES = ['before_books', 'running', 'open', 'ready', 'soft', 'hard'] as const;
export type ClosingPhase = (typeof CLOSING_PHASES)[number];
export const CLOSING_STEP_STATES = ['open', 'done', 'not_needed', 'waiting'] as const;
export type StepState = (typeof CLOSING_STEP_STATES)[number];

export interface ActorView {
  kind: 'books' | 'agent' | 'studio' | 'member' | 'unknown';
  name: string | null;
}

export interface LockView {
  scope: 'month' | 'year';
  kind: 'soft' | 'hard';
  reason: string | null;
  lockedAt: string;
  by: ActorView;
  /** A person's own lock on a month whose VAT return is filed (D327). */
  ownLock: 'soft' | 'hard' | null;
  /** The month still books what touches no VAT, so its steps go on (D327). */
  takesClosingEntries: boolean;
}

export interface PeriodRow {
  period: string;
  periodStart: string;
  periodEnd: string;
  phase: ClosingPhase;
  lock: LockView | null;
  openSteps: number | null;
  dueAt: string | null;
}

export interface YearRow extends PeriodRow {
  closedMonths: number;
  monthCount: number;
}

export interface OverviewView {
  year: string;
  years: string[];
  today: string;
  summary: YearRow;
  /** Newest first, as the engine answers them. */
  months: PeriodRow[];
}

/** Who does an open step and by when, as a person set it (`closing_assign`); `carried`: the person comes from an earlier month. */
export interface AssignmentView {
  userId: string | null;
  name: string | null;
  carried: boolean;
  dueAt: string | null;
}

export interface StepView {
  stepId: string;
  state: StepState;
  code: string;
  count: number | null;
  total: number | null;
  by: ActorView | null;
  at: string | null;
  dueAt: string | null;
  assignment: AssignmentView | null;
  itemIds: string[];
  detail: Record<string, unknown>;
}

export interface PeriodView extends PeriodRow {
  kind: 'month' | 'year';
  fiscalYear: string;
  today: string;
  baseCurrency: string;
  closedMonths: number | null;
  monthCount: number | null;
  run: { runId: string; templateId: string; status: string } | null;
  steps: StepView[];
  /** What the seal of the year says about a closing rate nobody recorded (§11.6). */
  missingRates: MissingRates | null;
  /** Sales of the year whose payout has not booked them yet; the seal asks whether they were seen. */
  payoutSales: PayoutSales | null;
  checklist: RunView;
}

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const YEAR_RE = /^\d{4}$/;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const rec = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const oneOf = <T extends string>(values: readonly T[], v: unknown): T | null => ((values as readonly unknown[]).includes(v) ? (v as T) : null);

function parseActor(raw: unknown): ActorView | null {
  const a = rec(raw);
  const kind = oneOf(['books', 'agent', 'studio', 'member', 'unknown'] as const, a?.kind);
  return a === null || kind === null ? null : { kind, name: str(a.name) };
}

function parseLock(raw: unknown): LockView | null {
  const l = rec(raw);
  if (l === null) return null;
  const kind = oneOf(['soft', 'hard'] as const, l.kind);
  const lockedAt = str(l.lockedAt);
  const own = rec(l.ownLock);
  if (kind === null || lockedAt === null) return null;
  return { scope: l.scope === 'year' ? 'year' : 'month', kind, reason: str(l.reason), lockedAt, by: parseActor(l.by) ?? { kind: 'unknown', name: null }, ownLock: own?.kind === 'soft' || own?.kind === 'hard' ? own.kind : null, takesClosingEntries: l.takesClosingEntries === true };
}

function parseRow(raw: unknown): PeriodRow | null {
  const r = rec(raw);
  if (r === null) return null;
  const period = str(r.period);
  const periodStart = str(r.periodStart);
  const periodEnd = str(r.periodEnd);
  const phase = oneOf(CLOSING_PHASES, r.phase);
  if (period === null || periodStart === null || periodEnd === null || phase === null) return null;
  const lock = parseLock(r.lock);
  // A locked phase without a readable lock would draw an unlocked month: refuse the answer instead.
  if ((phase === 'soft' || phase === 'hard') && lock === null) return null;
  return { period, periodStart, periodEnd, phase, lock, openSteps: num(r.openSteps), dueAt: str(r.dueAt) };
}

export function parseOverview(body: unknown): OverviewView | null {
  const b = rec(body);
  const year = str(b?.year);
  const today = str(b?.today);
  const row = parseRow(b?.summary);
  const closedMonths = num(rec(b?.summary)?.closedMonths);
  const monthCount = num(rec(b?.summary)?.monthCount);
  if (b === null || year === null || today === null || row === null || closedMonths === null || monthCount === null || !Array.isArray(b.months)) return null;
  const months = b.months.map(parseRow);
  if (months.some((m) => m === null)) return null;
  const years = Array.isArray(b.years) ? b.years.filter((y): y is string => typeof y === 'string') : [year];
  return { year, years, today, summary: { ...row, closedMonths, monthCount }, months: months as PeriodRow[] };
}

function parseAssignment(raw: unknown): AssignmentView | null {
  const a = rec(raw);
  return a === null ? null : { userId: str(a.userId), name: str(a.name), carried: a.carried === true, dueAt: str(a.dueAt) };
}

function parseStep(raw: unknown): StepView | null {
  const s = rec(raw);
  const stepId = str(s?.stepId);
  const state = oneOf(CLOSING_STEP_STATES, s?.state);
  const code = str(s?.code);
  if (s === null || stepId === null || state === null || code === null) return null;
  return {
    stepId,
    state,
    code,
    count: num(s.count),
    total: num(s.total),
    by: parseActor(s.by),
    at: str(s.at),
    dueAt: str(s.dueAt),
    assignment: parseAssignment(s.assignment),
    itemIds: Array.isArray(s.itemIds) ? s.itemIds.filter((i): i is string => typeof i === 'string') : [],
    detail: rec(s.detail) ?? {},
  };
}

export function parsePeriodView(body: unknown): PeriodView | null {
  const b = rec(body);
  const row = parseRow(body);
  const kind = oneOf(['month', 'year'] as const, b?.kind);
  const fiscalYear = str(b?.fiscalYear);
  const today = str(b?.today);
  const baseCurrency = str(b?.baseCurrency);
  const checklist = parseRun(b?.checklist);
  if (b === null || row === null || kind === null || fiscalYear === null || today === null || baseCurrency === null || checklist === null || !Array.isArray(b.steps)) return null;
  const steps = b.steps.map(parseStep);
  if (steps.some((s) => s === null)) return null;
  const run = rec(b.run);
  const runId = str(run?.runId);
  return {
    ...row,
    kind,
    fiscalYear,
    today,
    baseCurrency,
    missingRates: parseMissingRates(b.missingRates),
    payoutSales: parsePayoutSales(b.payoutSales),
    closedMonths: num(b.closedMonths),
    monthCount: num(b.monthCount),
    run: run === null || runId === null ? null : { runId, templateId: str(run.templateId) ?? '', status: str(run.status) ?? 'open' },
    steps: steps as StepView[],
    checklist,
  };
}

/** Where the page opens when the address names no period: the newest month that waits, else the newest ended one. */
export function openingMonth(months: readonly PeriodRow[]): string | null {
  const waiting = months.find((m) => m.phase === 'open' || m.phase === 'ready');
  const ended = months.find((m) => m.phase === 'soft' || m.phase === 'hard');
  return (waiting ?? ended ?? null)?.period ?? null;
}

/** A step a click can answer with «Nicht nötig», with the evidence the checklist takes for it. */
export const NOT_NEEDED_CHOICE: Readonly<Record<string, string>> = { accruals: 'accruals_needed', fx: 'has_fc_positions' };

/** The item a step's skip or answer is taken back on: the skipped one, else the question a person answered. */
export function reopenItemOf(step: StepView, run: RunView): string | null {
  const items = run.items.filter((i) => step.itemIds.includes(i.itemId));
  const skipped = items.find((i) => i.status === 'skipped');
  if (skipped !== undefined) return skipped.itemId;
  const answered = items.find((i) => i.evidenceKind === 'choice' && i.choice?.source === 'human');
  if (answered !== undefined) return answered.itemId;
  return items.find((i) => i.evidenceKind === 'validation' && i.status === 'done' && i.signoff !== null)?.itemId ?? null;
}

export const lastDayBefore = (iso: string, days = 1): string => {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
};

/** The question of the year a step hangs on: what follows from «Yes» comes only after it. */
const QUESTIONS: Readonly<Record<string, string>> = { accruals: 'accruals_needed', provisions: 'provisions_needed' };

export const questionOf = (view: PeriodView, step: StepView) => view.checklist.items.find((i) => i.itemId === QUESTIONS[step.stepId]);
