/**
 * Lohn L4, US-Q04.37: WHAT A PERSON SHOULD LOOK AT BEFORE A RUN IS RELEASED. Flags only warn: none refuses a run, and an
 * empty list means nothing was found. Reads the book and the realm, writes nothing.
 */

import type { WorkspaceContext } from '../../context.js';
import { employedWithin } from '../../hr/employments.js';
import { getSetting } from '../../settings/settings.js';
import { bookPeople, bookPerson, employedBetween, hasSalaryIban, taxFactsOn, weeklyHoursOn } from './bookFacts.js';
import { wageFor } from './insurance.js';
import type { Cover } from './insurance.js';
import { pensionYear } from './pension.js';
import type { PensionMonth } from './pension.js';
import { pensionQuestions } from './pensionDuty.js';
import type { PayrollRealm } from './realm.js';
import { isContribution, linesOfPerson, netOf, socialOutcomes } from './runCompute.js';
import type { RunLine, RunRecord } from './runCompute.js';
import { firstDayOf, lastDayOf } from './runRecord.js';
import type { RecordNotes } from './runRecord.js';
import { monthAsItStands } from './runStore.js';
import type { BuyIn } from './runStore.js';
import { insuranceDays, insuredWageOf, monthsBetween, ofWorkYear, pctShare, shortfallsOf } from './social.js';
import type { YearMonth } from './social.js';
import { minorOf, statutoryIn } from './statutory.js';
import { MIN_WAGE_CANTONS, MIN_WAGE_KEY } from './statutoryTable.js';
import { allowanceAccountMissing, allowancesWithoutAccount } from './wagetypes.js';
import { holdsMonth, ytdOf } from './ytd.js';

export interface RunFlag {
  readonly code: string;
  readonly employeeId?: string;
  readonly name?: string;
  readonly [detail: string]: unknown;
}

/** The month before a month (YYYY-MM). */
export function previousMonth(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/** Net pay that moved by more than `payroll.review_threshold_pct` against the month before, per person. */
function variance(ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord, lines: readonly RunLine[]): RunFlag[] {
  if (record.kind !== 'regular') return [];
  const before = monthAsItStands(realm, ctx.workspaceId, previousMonth(record.month))?.lines;
  if (before === undefined) return [];
  const pct = getSetting<number>(ctx, 'payroll.review_threshold_pct');
  return record.people.flatMap((p): RunFlag[] => {
    if (!before.some((l) => l.employeeId === p.employeeId)) return [];
    const was = netOf(before, p.employeeId);
    const now = netOf(lines, p.employeeId);
    return Math.abs(now - was) * 100 > pct * Math.abs(was) ? [{ code: 'net_variance_high', employeeId: p.employeeId, name: p.name, previousNetMinor: was, netMinor: now, thresholdPct: pct }] : [];
  });
}

/** An hourly wage under the minimum the book entered for the canton of work (`payroll.min_wage_check = warn`). */
function minimumWage(ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord): RunFlag[] {
  if (getSetting<string>(ctx, 'payroll.min_wage_check') !== 'warn') return [];
  const day = lastDayOf(record.month);
  const year = Number(record.month.slice(0, 4));
  const flags: RunFlag[] = [];
  const without = new Set<string>();
  for (const p of record.people) {
    const canton = taxFactsOn(ctx, p.employeeId, day).workCanton;
    if (canton === null || !MIN_WAGE_CANTONS.includes(canton)) continue;
    const hourly = p.pay.filter((x) => x.basis === 'hourly');
    if (hourly.length === 0) continue;
    const value = statutoryIn(ctx, realm, { key: MIN_WAGE_KEY, canton, year, asOf: day })?.value;
    if (value === undefined) {
      without.add(canton);
      continue;
    }
    const minimum = minorOf(value);
    for (const h of hourly) if (h.amountMinor < minimum) flags.push({ code: 'min_wage_below', employeeId: p.employeeId, name: p.name, canton, hourlyMinor: h.amountMinor, minimumMinor: minimum });
  }
  // The check is on and the book holds no value for the canton: say so rather than call every wage fine.
  return [...flags, ...[...without].sort().map((canton) => ({ code: 'statutory_value_missing', key: MIN_WAGE_KEY, year, canton }))];
}

/** Someone whose imported year values already hold this month: it would count twice in the year (R-L93). */
function inYearValues(ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord, said: readonly RunFlag[]): RunFlag[] {
  return record.people.flatMap((p): RunFlag[] => {
    if (said.some((f) => f.code === 'ytd_overlaps_run' && f.employeeId === p.employeeId)) return [];
    const ytd = ytdOf(realm, ctx.workspaceId, p.employeeId, Number(record.month.slice(0, 4)));
    return ytd === undefined || !holdsMonth(ytd, record.month) ? [] : [{ code: 'ytd_overlaps_run', employeeId: p.employeeId, name: p.name, importId: ytd.import_id, throughMonth: ytd.through_month }];
  });
}

/** What no slice takes yet: said on every run, so nobody reads its net as the final one. A record from before L6 has less. */
const NOT_TAKEN_YET = ['qst'] as const;
const notTaken = (record: RunRecord): readonly string[] => [...(record.insurances === true ? [] : ['uvg', 'uvgz', 'ktg']), ...(record.pension === true ? [] : ['bvg']), ...NOT_TAKEN_YET];

/** The person's part of a premium for accidents outside work that came too late for their wage: the company pays it (UVG Art. 91 Abs. 3). */
function lateNbu(record: RunRecord, lines: readonly RunLine[]): RunFlag[] {
  const late = lines.filter((l) => l.origin === 'employer' && l.sourceId?.startsWith('nbu_late:') === true && l.amountMinor !== 0);
  return record.people.flatMap((p): RunFlag[] => {
    const own = late.filter((l) => l.employeeId === p.employeeId);
    return own.length === 0 ? [] : [{ code: 'nbu_late', employeeId: p.employeeId, name: p.name, months: [...new Set(own.map((l) => (l.from ?? record.month).slice(0, 7)))].sort(), amountMinor: own.reduce((n, l) => n + l.amountMinor, 0) }];
  });
}

/** Whose insured wage comes to a limit, over the year or in TILL's months alone: then the months of another program decide the premium, and TILL knows their AHV wage only. */
function insuredByOther(record: RunRecord): RunFlag[] {
  return record.people.flatMap((p): RunFlag[] => {
    const months = p.social?.months ?? [];
    const before = months.filter((m) => m.provider !== undefined && m.ahvMinor + (m.insured?.uvgMinor ?? 0) > 0).map((m) => m.month);
    if (before.length === 0) return [];
    const own = insuredWageOf(p.pay, linesOfPerson(record, p));
    const days = insuranceDays(p.social!.employments, Number(record.month.slice(0, 4)));
    const passes = (c: Cover, of: readonly YearMonth[]): boolean => {
      const wage = of.reduce((n, m) => n + (m.insured === undefined ? 0 : wageFor(c.kind, m.month === record.month ? { ...m.insured, ...own } : m.insured)), 0);
      return wage * 360 > (c.ceilingMinor ?? Infinity) * of.reduce((n, m) => n + days[Number(m.month.slice(5)) - 1]!, 0);
    };
    const reached = (c: Cover): boolean => c.floorMinor > 0 || passes(c, months) || passes(c, months.filter((m) => m.provider === undefined));
    return months.some((m) => m.provider === undefined && m.insured?.covers.some(reached) === true) ? [{ code: 'insured_year_from_import', employeeId: p.employeeId, name: p.name, months: before }] : [];
  });
}

/** A buy-in the run does not take, because the person is not in it. */
export const buyInLeft = (ctx: WorkspaceContext, b: BuyIn): RunFlag => ({ code: 'bvg_buyin_not_taken', employeeId: b.employeeId, name: bookPerson(ctx, b.employeeId)?.name ?? '', amountMinor: b.amountMinor });

/** Whom a run asks about their pension fund, in it or not. */
export const pensionAskedAbout = (record: RunRecord): { employeeId: string; name: string }[] => [
  ...record.people.filter((p) => pensionQuestions(record.month, p, linesOfPerson(record, p)).length > 0).map((p) => ({ employeeId: p.employeeId, name: p.name })),
  ...(record.pensionAsked ?? []).map((p) => ({ employeeId: p.employeeId, name: p.name })),
];

/** What the review says about the pension funds: figures to compare, a plan below the law, a company that pays less than its people. */
export function pensionFlags(record: RunRecord): RunFlag[] {
  const own = record.people.flatMap((p) => {
    const pension = p.social?.months.find((m) => m.month === record.month)?.pension;
    if (pension === undefined) return [];
    const { notes = [] } = pension;
    // The fixed pay stays below the threshold and the wage of the year does not: a question, never a guess at the wage a fund insures.
    const questions = pensionQuestions(record.month, p, linesOfPerson(record, p));
    const told: NonNullable<typeof pension.notes> = [...notes.filter((n) => n.code !== 'bvg_below_threshold' || !questions.some((q) => q.code === 'bvg_plan_check')), ...questions];
    return [{ who: { employeeId: p.employeeId, name: p.name }, pension: { ...pension, notes: told } }];
  });
  // Whoever has no pay in the month is in no line of the run, and the question about them stands all the same.
  const asked = (record.pensionAsked ?? []).map(({ questions, ...who }) => ({ who, pension: { covers: [], notes: questions } }));
  const everybody: readonly { readonly who: { readonly employeeId: string; readonly name: string }; readonly pension: PensionMonth }[] = [...own, ...asked];
  const francs = (millionths: bigint): number => Number((millionths + 500_000n) / 1_000_000n);
  const covers = own.flatMap((o) => o.pension.covers);
  const parity = [...new Map(covers.map((c) => [c.contractId, c.name]))].flatMap(([contractId, contract]): RunFlag[] => {
    const year = (side: 'deduction' | 'employer'): bigint => pensionYear(covers.filter((c) => c.contractId === contractId && c.side === side), pctShare);
    const [employees, employer] = [year('deduction'), year('employer')];
    return francs(employer / 12n) < francs(employees / 12n) ? [{ code: 'bvg_parity_warning', contractId, contract, employeesMinor: francs(employees / 12n), employerMinor: francs(employer / 12n) }] : [];
  });
  return [
    // A book without a pension contract: one flag, with everybody it is about, their wage and days (the question before the month's own note).
    ...((people) => (people.length === 0 ? [] : [{ code: 'insurer_missing', kind: 'bvg', people }]))(
      everybody.flatMap(({ who, pension }) => (pension.notes ?? []).filter((n) => n.code === 'bvg_contract_missing').sort((a, b) => Number(b.days !== undefined) - Number(a.days !== undefined)).slice(0, 1).map(({ code: _code, thresholdMinor: _threshold, ...n }) => ({ ...who, ...n }))),
    ),
    ...everybody.flatMap(({ who, pension }) => (pension.notes ?? []).filter((n) => n.code !== 'bvg_contract_missing').map(({ name: contract, ...n }): RunFlag => ({ ...n, ...(contract === undefined ? {} : { contract }), code: n.code, ...who }))),
    ...own.flatMap(({ who, pension }): RunFlag[] => {
      const year = pensionYear(pension.covers, pctShare);
      return pension.minimumYearMinor === undefined || year >= BigInt(pension.minimumYearMinor) * 1_000_000n ? [] : [{ code: 'bvg_below_minimum', ...who, yearMinor: francs(year), minimumMinor: pension.minimumYearMinor }];
    }),
    ...parity,
  ];
}

/** Whose UVG code does not fit the weekly hours: from eight hours on both accidents are covered, below only those at work (UVV Art. 13). */
function codeAgainstHours(ctx: WorkspaceContext, record: RunRecord): RunFlag[] {
  return record.people.flatMap((p): RunFlag[] => {
    const cover = p.social?.months.find((m) => m.month === record.month)?.insured?.covers.find((c) => c.kind === 'uvg');
    if (cover?.code == null || p.pay.length === 0) return [];
    const weeklyHours = weeklyHoursOn(ctx, p.employeeId, lastDayOf(record.month));
    return weeklyHours < 8 === cover.code.endsWith('3') ? [] : [{ code: 'uvg_code_check', employeeId: p.employeeId, name: p.name, given: cover.code, weeklyHours }];
  });
}

/** Whose other months of the year this run settles, and by how much their own deductions move. */
function earlierMonths(record: RunRecord, lines: readonly RunLine[], names: ReadonlyMap<string, string>): RunFlag[] {
  const own = lines.filter((l) => isContribution(l) && l.from !== null && !ofWorkYear(l, record.month));
  return [...new Set(own.map((l) => l.employeeId))].map((employeeId) => {
    const moved = own.filter((l) => l.employeeId === employeeId);
    return { code: 'earlier_months_settled', employeeId, name: names.get(employeeId) ?? '', months: [...new Set(moved.map((l) => l.from!.slice(0, 7)))].sort(), amountMinor: moved.filter((l) => l.origin === 'deduction').reduce((n, l) => n - l.amountMinor, 0) };
  });
}

/** What a run says about its deductions, from its record and lines alone, so a released run says it like the draft did. */
export function deductionFlags(record: RunRecord, lines: readonly RunLine[], items: RecordNotes['deductionsNotTaken'] = []): RunFlag[] {
  const names = new Map(record.people.map((p) => [p.employeeId, p.name]));
  const more = items.length === 0 ? {} : { items };
  const outcomes = record.social === undefined ? [] : socialOutcomes(record);
  if (record.social === undefined) return lines.some((l) => l.origin === 'deduction' || l.origin === 'employer') ? [] : [{ code: 'deductions_not_computed', ...more }];
  return [
    { code: 'deductions_incomplete', kinds: notTaken(record), ...more },
    ...(record.unsettled ?? []).map((p) => ({ code: 'year_not_settled', employeeId: p.employeeId, name: p.name })),
    ...(record.insurersMissing ?? []).map((kind) => ({ code: 'insurer_missing', kind })),
    ...earlierMonths(record, lines, names),
    ...(record.givenBack ?? []).map((b) => ({ code: 'bvg_given_back', ...b })),
    ...lateNbu(record, lines),
    ...insuredByOther(record),
    ...pensionFlags(record),
    ...outcomes.filter((p) => p.paidWithoutEmployment.length > 0).map((p) => ({ code: 'paid_without_employment', employeeId: p.employeeId, name: p.name, months: p.paidWithoutEmployment })),
    ...outcomes.filter((p) => p.beforeEmployment.length > 0).map((p) => ({ code: 'wage_before_employment', employeeId: p.employeeId, name: p.name, months: p.beforeEmployment })),
    ...outcomes.flatMap((p) => p.problems.map((problem): RunFlag => ({ ...problem, employeeId: p.employeeId, name: p.name, blocksRelease: true }))),
    ...(record.kind === 'regular' ? shortfallsOf(lines) : []).map((s) => ({ code: s.kind === 'catchup' ? 'catchup_shortfall' : 'negative_net', employeeId: s.employeeId, name: names.get(s.employeeId) ?? '', amountMinor: s.amountMinor })),
  ];
}

/** Every flag of a calculation, in a fixed order. `changed`: the pay or the settings moved on since it was calculated. */
export function runFlags(ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord, lines: readonly RunLine[], notes: RecordNotes, changed: boolean): RunFlag[] {
  const last = lastDayOf(record.month);
  const paid = record.people.filter((p) => netOf(lines, p.employeeId) > 0);
  const types = new Set(record.people.flatMap((p) => p.pay.map((x) => x.wagetype.number)));
  // Whoever has no employment going on after the month: their last day up to its end.
  const leaving = new Map(
    bookPeople(ctx).flatMap((p) => {
      const day = (p.state.employments ?? p.state.known).filter((j) => j.startsOn <= last).pop()?.endsOn ?? null;
      return employedBetween(p, firstDayOf(record.month), last) && day !== null && day <= last ? [[p.id, day] as const] : [];
    }),
  );
  const deductions = deductionFlags(record, lines, notes.deductionsNotTaken);
  return [
    ...(changed ? [{ code: 'run_inputs_changed', hint: 'pay, people or settings changed since this calculation; calculate again to use them' }] : []),
    ...deductions,
    ...notes.withoutPay.map((p) => ({ code: 'person_pay_missing', employeeId: p.id, name: p.name })),
    ...notes.buyInsNotTaken.map((b) => buyInLeft(ctx, b)),
    ...notes.entriesNotTaken.map((e) => ({ code: 'entry_not_employed', employeeId: e.employeeId, name: bookPerson(ctx, e.employeeId)?.name ?? '', number: e.wagetypeNumber, amountMinor: e.amountMinor })),
    ...record.people.filter((p) => p.pay.some((x) => x.basis === 'hourly')).map((p) => ({ code: 'hours_missing', employeeId: p.employeeId, name: p.name })),
    ...record.people.flatMap((p) => {
      const jobs = p.social?.employments ?? [];
      const out = jobs.length === 0 ? undefined : p.pay.find((x) => x.workFrom !== undefined && monthsBetween(x.workFrom, x.workTo!).some((m) => employedWithin(jobs, firstDayOf(m), lastDayOf(m)).length === 0));
      return out === undefined ? [] : [{ code: 'late_pay_not_employed', employeeId: p.employeeId, name: p.name, from: out.workFrom, to: out.workTo }];
    }),
    ...variance(ctx, realm, record, lines),
    ...paid.filter((p) => !hasSalaryIban(ctx, p.employeeId)).map((p) => ({ code: 'missing_iban', employeeId: p.employeeId, name: p.name })),
    ...record.people.filter((p) => taxFactsOn(ctx, p.employeeId, last).qstCodeMissing).map((p) => ({ code: 'qst_code_missing', employeeId: p.employeeId, name: p.name })),
    ...record.people.filter((p) => leaving.has(p.employeeId)).map((p) => ({ code: 'exit_without_final_run', employeeId: p.employeeId, name: p.name, endsOn: leaving.get(p.employeeId) })),
    ...codeAgainstHours(ctx, record),
    ...minimumWage(ctx, realm, record),
    ...inYearValues(ctx, realm, record, deductions),
    ...allowanceAccountMissing(allowancesWithoutAccount(ctx, realm).filter((a) => types.has(a.number))),
    ...notes.retiredTypes.map((number) => ({ code: 'wagetype_retired', number })),
    ...(notes.missing.length === 0 ? [] : [{ code: 'reference_missing', references: notes.missing }]),
  ];
}
