/**
 * Lohn L5: WHAT THE CONTRIBUTIONS OF A RUN ARE COMPUTED FROM, read once into the run's record (`social.ts` computes).
 *
 * Per person: the birth date and the month of the reference age, the waiver, whether they are a family member, every
 * employment, and each month of the calendar year as the book stands: its wage, whether they had asked for contributions on
 * a small one, the rates of their compensation office and family fund on the days they were employed, and what the runs of
 * the year already took. Reads only.
 *
 * What the book does not hold is a problem that names what is missing, never a guess: the person then has no contribution
 * line, and the run is not released with them in it. Someone who is not liable at any time of the year needs none of it.
 */

import type { WorkspaceContext } from '../../context.js';
import { employedWithin } from '../../hr/employments.js';
import type { Employment } from '../../hr/employments.js';
import { getSetting } from '../../settings/settings.js';
import { nextCalendarDay } from '../../time/day.js';
import { profileStarts } from '../profile.js';
import { goneWithoutDay, referenceMonthsOf, taxFactsOn } from './bookFacts.js';
import type { BookPerson, EmployedPerson } from './bookFacts.js';
import { contractsOn, everHadContract, insurerRows, linksOn, ratesFor } from './insurers.js';
import type { InsurerKind, InsurerRow, RateLine } from './insurers.js';
import { activeWaiver, flagOn, personPayOn } from './personPay.js';
import type { PersonPayRow } from './personPay.js';
import type { PayrollRealm } from './realm.js';
import { daysInMonth, isContribution, linesOfPerson } from './runCompute.js';
import type { RunLine, RunRecord, UsedPay } from './runCompute.js';
import { pensionOf } from './pensionFacts.js';
import { monthAsItStands, releasedRuns, standingChain, standingRuns } from './runStore.js';
import type { StandingPerson } from './runStore.js';
import { paidIn } from './pensionDuty.js';
import type { PaidMonth } from './pensionDuty.js';
import { summed } from './settlement.js';
import type { ChargeRow } from './settlement.js';
import { coversByDay, coversOf, coversOfPeriod } from './insuranceFacts.js';
import { agreedToCome, earlierFreibetrag, exitMonthOf, HOUSEHOLD_KEYS, insuranceDays, insuredWageOf, liableInYear, monthsBetween, ofWorkYear, periodOf, rowOfLine, smallWageLimit, SOCIAL_KEYS, socialOf, wageOf, WORK_YEAR_KEYS } from './social.js';
import type { FundChangeInMonth, FundRate, PeriodFunds, PersonSocial, SocialProblem, SocialSettings, YearMonth } from './social.js';
import { minorOf, statutoryIn } from './statutory.js';
import { paysOrCharges, providerMonths, standingYtd } from './ytd.js';
import type { ProviderMonth } from './ytd.js';

/** The two kinds of contract whose rates slice L5 computes with. */
export const FUND_KINDS = ['ausgleichskasse', 'fak'] as const satisfies readonly InsurerKind[];

/** A month of the year other than the run's own, as it stands. */
interface MonthHeld {
  readonly people: ReadonlyMap<string, StandingPerson>;
  readonly lines: readonly RunLine[];
}

type StatutoryUsed = { readonly key: string; readonly year: number; readonly value: string; readonly origin: string };

export interface SocialReading {
  readonly statutory: readonly StatutoryUsed[];
  /** The kinds of contract the book never had: no line of that kind, and the review says so (US-Q04.31 "Empty"). */
  readonly insurersMissing: readonly InsurerKind[];
  /** What the contributions of one person are computed from. */
  readonly of: (person: EmployedPerson, rows: readonly PersonPayRow[], pay: readonly UsedPay[]) => PersonSocial;
  /** Whether a month of the year computed in TILL holds the person: another one, or this one as it was released before. */
  readonly heldInYear: (person: BookPerson) => boolean;
  /** Whether such a year is settled with this run also without pay: its last month is reached, or nobody can say so. */
  readonly settles: (person: EmployedPerson, rows: readonly PersonPayRow[]) => boolean;
}

/** The run whose year is read. */
export interface RunToSettle {
  readonly month: string;
  /** Of a correction: the lines of the run it corrects and of its earlier corrections, as they stand. */
  readonly corrects: RunRecord['corrects'];
  /** The released run a new one takes the place of, with its corrections: it stands no more. */
  readonly reopens: string | null;
}

/**
 * Read the values, the rates and the months of the year a run computes with. The year reaches to the month of the run, or
 * to the last one released: a March taken up again in June settles all six. `workYears`: of payments under the Sonderregelung.
 */
export function readSocial(ctx: WorkspaceContext, realm: PayrollRealm, run: RunToSettle, settings: SocialSettings, workYears: readonly number[]): SocialReading {
  const { month } = run;
  const year = Number(month.slice(0, 4));
  const lastDay = lastDayIn(month);
  const wanted = [
    ...[...SOCIAL_KEYS, ...(settings.household ? HOUSEHOLD_KEYS : [])].map((key) => ({ key, year, asOf: lastDay })),
    ...[...new Set(workYears)].sort().flatMap((y) => WORK_YEAR_KEYS.map((key) => ({ key, year: y, asOf: `${y}-12-31` }))),
  ];
  const statutory: StatutoryUsed[] = [];
  const valueMissing: SocialProblem[] = [];
  for (const w of wanted) {
    const hit = statutoryIn(ctx, realm, w);
    if (hit === undefined) valueMissing.push({ code: 'statutory_value_missing', key: w.key, year: w.year });
    else statutory.push({ key: w.key, year: w.year, ...hit });
  }
  const insurers = insurerRows(realm, ctx.workspaceId);
  /** The highest wage of a year the UVG insures, in Rappen; undefined where the book holds none. */
  const maxOf = (y: number): number | undefined => {
    const hit = statutoryIn(ctx, realm, { key: 'uvg.max_insured_year', year: y, asOf: y === year ? lastDay : `${y}-12-31` });
    return hit === undefined ? undefined : minorOf(hit.value!);
  };

  const runs = releasedRuns(realm, ctx.workspaceId);
  const replaced = new Set(run.reopens === null ? [] : standingChain(runs, run.reopens).map((r) => r.id));
  const released = standingRuns(runs).filter((r) => !replaced.has(r.id) && r.run_month.startsWith(`${year}-`)).map((r) => r.run_month);
  const through = released.reduce((last, m) => (m > last ? m : last), month);
  const inYear = monthsBetween(`${year}-01`, through);
  const held = new Map<string, MonthHeld>();
  for (const m of inYear) {
    if (m === month) continue;
    const now = monthAsItStands(realm, ctx.workspaceId, m);
    // A draft counts for the months after it, never for one before it.
    if (now === undefined || (!now.released && m > month)) continue;
    held.set(m, { people: now.people, lines: now.lines });
  }
  // The run's own month too, where it was released already: a correction and a run taken up again hold whoever stood in it.
  const before = run.corrects?.lines ?? (run.reopens === null ? [] : (monthAsItStands(realm, ctx.workspaceId, month)?.lines ?? []));
  const paidBefore = new Set(before.map((l) => l.employeeId));
  const imported = new Map<string, { importId: string; throughMonth: string; asked: boolean | null; months: ReadonlyMap<string, ProviderMonth> | null }>();
  for (const row of standingYtd(realm, ctx.workspaceId, year)) {
    const by = providerMonths(row);
    imported.set(row.employee_id!, { importId: row.import_id, throughMonth: row.through_month, asked: by?.asked ?? null, months: by === null ? null : new Map(by.months.map((m) => [m.month, m])) });
  }
  const providedTo = (id: string): boolean => [...(imported.get(id)?.months?.values() ?? [])].some(paysOrCharges);
  const heldInYear = (person: BookPerson): boolean => paidBefore.has(person.id) || providedTo(person.id) || [...held.values()].some((h) => h.people.has(person.id) || h.lines.some((l) => l.employeeId === person.id));

  /** `rows`: of the person. Whoever was not paid all year still owes a pension fund what it notified. */
  const settles = (person: EmployedPerson, rows: readonly PersonPayRow[]): boolean => {
    if (!heldInYear(person) && !rows.some((r) => r.employee_year_minor !== null || r.insured_year_minor !== null)) return false;
    if (person.state.employments === null || goneWithoutDay(person) || through.endsWith('-12')) return true;
    const exit = exitMonthOf(person.state.employments, year);
    return exit !== null && exit <= through;
  };

  const of = (person: EmployedPerson, rows: readonly PersonPayRow[], pay: readonly UsedPay[]): PersonSocial => {
    const { birthDate, months: references } = referenceMonthsOf(ctx, person.id);
    // An age reached in a later year changes nothing in this one, so it is no part of the record.
    const reached = [...new Set(references.map((m) => (m > `${year}-12` ? null : m)))];
    const employments = person.state.employments;
    const facts = {
      birthDate,
      referenceMonth: reached.length === 1 ? reached[0]! : null,
      waiver: activeWaiver(rows, lastDayIn(through)) !== undefined,
      family: flagOn(rows, 'family_member', lastDay),
      employments: employments ?? [],
      months: [] as readonly YearMonth[],
      stands: [] as readonly ChargeRow[],
      workYearStands: [] as readonly ChargeRow[],
      workYearFunds: [] as readonly PeriodFunds[],
    };
    const problems: SocialProblem[] = [];
    // What the changed dates mean is a question only a person answers: until then nobody knows which days count.
    if (employments === null) problems.push({ code: 'earlier_employment', known: person.state.known, waiting: person.state.waiting });
    if (goneWithoutDay(person) && (heldInYear(person) || pay.length > 0)) problems.push({ code: 'archived_without_exit' });
    if (birthDate === null) return { ...facts, problems: [...problems, ...valueMissing.filter((v) => v.year === year), { code: 'birth_date_missing', field: 'birthDate' }] };
    // The values of a work year concern only who is paid for it.
    const standing = (run.corrects?.lines ?? []).filter((l) => l.employeeId === person.id && isContribution(l));
    const own = [...new Set([...pay.flatMap((p) => (p.workYear === undefined ? [] : [p.workFrom!])), ...standing.flatMap((l) => (ofWorkYear(l, month) ? [l.from!] : []))].map((d) => Number(d.slice(0, 4))))];
    problems.push(...valueMissing.filter((v) => v.year === year || own.includes(v.year as number)));
    if (problems.length > 0) return { ...facts, problems };

    const liable = liableInYear({ statutory }, year, birthDate);
    const ytd = imported.get(person.id);
    const by = ytd?.months ?? null;
    const provided = [...(by?.values() ?? [])].filter(paysOrCharges);
    // Whoever is not liable either: what the provider took by mistake goes back, month by month and once.
    // Sums of a year cannot be told apart by month, and the settlement counts by month.
    const sumsOnly = ytd !== undefined && by === null;
    if (sumsOnly) problems.push({ code: 'ytd_needs_months', importId: ytd.importId, throughMonth: ytd.throughMonth });
    // A month paid by the provider and by a run of TILL would count twice: which of the two is wrong a person says.
    const twice = provided.filter((m) => (m.month === month ? pay : (held.get(m.month)?.people.get(person.id)?.person.pay ?? [])).length > 0).map((m) => m.month);
    if (twice.length > 0) problems.push({ code: 'ytd_overlaps_run', importId: ytd!.importId, throughMonth: ytd!.throughMonth, months: twice });
    if (liable) {
      // The two sexes reach it in different months of this year: the book has to say which.
      if (reached.length > 1) problems.push({ code: 'birth_date_missing', field: 'sex' });
      const days = insuranceDays(employments!, year);
      const missing = inYear.filter((m) => m !== month && !held.has(m) && by?.get(m) === undefined && days[Number(m.slice(5, 7)) - 1]! > 0);
      if (missing.length > 0 && !sumsOnly) problems.push({ code: 'ytd_missing', months: missing });
      const chargedByOther = provided.some((m) => m.ahvChargedMinor > 0 || m.alvChargedMinor > 0);
      if (chargedByOther && ytd!.asked === null && provided.reduce((n, m) => n + m.ahvMinor, 0) <= smallWageLimit({ month, statutory }, settings, birthDate)) problems.push({ code: 'ytd_asked_missing', importId: ytd!.importId });
      const uncomputed = [...held].filter(([, h]) => h.people.has(person.id) && !computed(h.people.get(person.id)!)).map(([m]) => m);
      if (uncomputed.length > 0) problems.push({ code: 'earlier_month_uncomputed', months: uncomputed });
      const late = [...held].flatMap(([m, h]) => (h.people.get(person.id)?.person.pay ?? []).filter((p) => earlierFreibetrag(m, facts, p)).map((p) => ({ code: 'late_pay_allowance_open', from: p.workFrom, to: p.workTo, months: [m] })));
      problems.push(...late);
    }
    const ratesOn = ratesByDay(ctx, insurers, person.id, year);
    const coversOn = coversByDay(ctx, insurers, person.id, birthDate, year, maxOf(year));
    const pension = pensionOf(ctx, realm, insurers, { id: person.id, birthDate, referenceMonth: facts.referenceMonth, employments: employments!, rows }, year, lastDay, settings, getSetting<'ask' | 'decide'>(ctx, 'payroll.bvg_duty'));
    const months = inYear.map((m): YearMonth => {
      const h = held.get(m);
      const now = h?.people.get(person.id);
      const p = now?.person;
      const file = by?.get(m);
      if (file !== undefined && paysOrCharges(file) && (p?.pay ?? []).length === 0) {
        const past = facts.referenceMonth !== null && m > facts.referenceMonth;
        const afterMinor = past ? (file.afterMinor ?? file.ahvMinor) : 0;
        return {
          month: m,
          // Too young for the AHV all year: the wage owes nothing, and what the provider took goes back.
          ahvMinor: liable ? file.ahvMinor : 0,
          afterMinor: liable ? afterMinor : 0,
          // After the reference age only pay for work before it is ALV wage; a file that names no such part has none.
          alvMinor: !liable || (past && file.afterMinor === undefined) ? 0 : file.alvMinor,
          toComeMinor: 0,
          asked: ytd!.asked === true && (file.ahvChargedMinor > 0 || file.alvChargedMinor > 0),
          provider: { ahvMinor: file.ahvChargedMinor, alvMinor: file.alvChargedMinor },
          // The other program paid the premiums; its wage counts towards the limits. The AHV wage (too young for it: the gross) stands in for the insured one, which a file states at most cut off.
          insured: coversOf(coversOn, employments!, m, settings.fundChangeInMonth, { uvgMinor: Math.max(liable ? file.ahvMinor : file.grossMinor, file.uvgMinor ?? 0), ktgMinor: liable ? file.ahvMinor : file.grossMinor }).insured!,
          ...(liable || file.ahvChargedMinor > 0 ? fundsOf(ratesOn, employments!, m, settings.fundChangeInMonth) : { funds: [] }),
        };
      }
      const wage = now === undefined || p === undefined ? undefined : wageOf({ month: m, statutory }, { ...facts, family: flagOn(rows, 'family_member', lastDayIn(m)) }, p.pay, linesOfPerson(now.record, p));
      return {
        month: m,
        ...coversOf(coversOn, employments!, m, settings.fundChangeInMonth, now === undefined || p === undefined ? { uvgMinor: 0, ktgMinor: 0 } : insuredWageOf(p.pay, linesOfPerson(now.record, p))),
        ahvMinor: wage?.ahvMinor ?? 0,
        afterMinor: wage?.afterMinor ?? 0,
        alvMinor: wage?.alvMinor ?? 0,
        toComeMinor: p === undefined ? 0 : agreedToCome(m, p.pay, p.social?.employments ?? []),
        // What the person had asked the provider for goes on until a statement in the book says otherwise.
        asked: flagOn(rows, 'small_wage', lastDayIn(m)) || (ytd?.asked === true && personPayOn(rows, 'small_wage', lastDayIn(m)).length === 0),
        ...(liable ? fundsOf(ratesOn, employments!, m, settings.fundChangeInMonth) : { funds: [] }),
        // A month in the file of another program is its month, also where it holds no AHV wage.
        ...(file !== undefined && (m === month ? pay : (p?.pay ?? [])).length === 0 ? {} : pension.in(m)),
      };
    });
    // Where the fixed pay does not say whether they belong in a pension fund, what the other months paid does.
    const duty = pension.duty(month, through);
    const others = inYear.filter((m) => duty !== undefined && m !== month).flatMap((m): PaidMonth[] => {
      const now = held.get(m)?.people.get(person.id);
      if (now !== undefined && now.person.pay.length > 0) return [paidIn(m, now.person.pay, linesOfPerson(now.record, now.person))];
      const file = by?.get(m);
      return file === undefined ? [] : [{ month: m, ahvMinor: file.ahvMinor, varyingMinor: 0 }];
    });
    const watched = duty === undefined ? months : months.map((m) => (m.month === month && m.pension !== undefined ? { ...m, pension: { ...m.pension, duty: { ...duty, paid: others } } } : m));
    const taken = (lines: readonly RunLine[], m: string): ChargeRow[] => lines.filter((l) => l.employeeId === person.id && isContribution(l) && !ofWorkYear(l, m)).map((l) => rowOfLine(l, m));
    // The rates of the days employed in the months the work was done in, like those of any month.
    const workYearFunds = new Map<string, PeriodFunds>();
    for (const p of pay) {
      if (p.workYear === undefined) continue;
      const months = monthsBetween(p.workFrom!, p.workTo!);
      const period = periodOf(`${p.workFrom}-01`, lastDayIn(p.workTo!));
      const own = Number(p.workFrom!.slice(0, 4));
      if (!workYearFunds.has(period)) workYearFunds.set(period, { period, ...coversOfPeriod(coversByDay(ctx, insurers, person.id, birthDate, own, maxOf(own)), employments!, months, settings.fundChangeInMonth), ...fundsOfPeriod(ratesByDay(ctx, insurers, person.id, own), employments!, months, settings.fundChangeInMonth) });
    }
    const again = run.corrects !== null || run.reopens !== null;
    const stood = again ? monthAsItStands(realm, ctx.workspaceId, month) : undefined;
    const paid = stood?.people.get(person.id);
    return {
      ...facts,
      ...(!again ? {} : { insuredBeforeMinor: paid === undefined ? 0 : insuredWageOf(paid.person.pay, linesOfPerson(paid.record, paid.person)).uvgMinor }),
      ...(run.reopens === null ? {} : { replaced: taken(before, month) }),
      months: watched,
      stands: summed([...[...held].flatMap(([m, h]) => taken(h.lines, m)), ...taken(standing, month)]),
      workYearStands: standing.filter((l) => ofWorkYear(l, month)).map((l) => rowOfLine(l, month)),
      workYearFunds: [...workYearFunds.values()],
      problems,
    };
  };
  return { statutory, insurersMissing: [...FUND_KINDS, 'uvg' as const].filter((k) => !everHadContract(insurers, k)), of, heldInYear, settles };
}

export const lastDayIn = (m: string): string => `${m}-${String(daysInMonth(m)).padStart(2, '0')}`;

/** Whether the contributions of a person in a held month were computed: a run from before L5, or a draft with an open question, has none. */
const computed = ({ person, record }: StandingPerson): boolean => record.social !== undefined && socialOf(record, person, linesOfPerson(record, person)).problems.length === 0;

/** What tells two sets of rates apart: a contract that only got another name is the same one. */
const ratesIn = (rates: readonly { readonly name: string }[]): string => JSON.stringify(rates.map(({ name: _name, ...r }) => r));

export interface RatesOfDay<R = FundRate> {
  readonly rates: readonly R[];
  readonly problems: readonly SocialProblem[];
}

/** The rates a person is under on a day, and the days on which they can change. */
export interface RatesByDay<R = FundRate> {
  readonly on: (day: string) => RatesOfDay<R>;
  readonly changes: readonly string[];
}

/** The days on which the contracts, the person's links or their profile can change. */
export const changeDays = (ctx: WorkspaceContext, insurers: readonly InsurerRow[], employeeId: string): string[] =>
  [...new Set([...insurers.flatMap((r) => [r.valid_from, ...(r.valid_to === null ? [] : [nextCalendarDay(r.valid_to)])]), ...profileStarts(ctx, employeeId)])].sort();

function ratesByDay(ctx: WorkspaceContext, insurers: readonly InsurerRow[], employeeId: string, year: number): RatesByDay {
  const known = new Map<string, RatesOfDay>();
  const on = (day: string): RatesOfDay => {
    if (!known.has(day)) {
      const canton = taxFactsOn(ctx, employeeId, day).workCanton;
      const hits = FUND_KINDS.map((kind) => {
        const hit = ratesOfPerson(insurers, kind, year, day, employeeId, canton);
        // The book has such contracts, but none on this day: whose rates the month takes is not guessed.
        return hit.rates.length === 0 && hit.problems.length === 0 && everHadContract(insurers, kind) && !contractsOn(insurers, day).some((c) => c.kind === kind) ? { rates: [], problems: [{ code: 'insurer_unclear', kind, contractIds: [] }] } : hit;
      });
      known.set(day, { rates: hits.flatMap((h) => h.rates), problems: hits.flatMap((h) => h.problems) });
    }
    return known.get(day)!;
  };
  return { on, changes: changeDays(ctx, insurers, employeeId) };
}

/**
 * The rates of a month: those of the days the person was employed in it; without such a day (late pay) of the last day
 * employed before it. More than one set in a month is answered for the person (`said`, a day of the month whose rates
 * count), else by the company's choice for the year, or it is a question.
 */
export function fundsOf(rates: RatesByDay, employments: readonly Employment[], month: string, choice: FundChangeInMonth, said?: string): Pick<YearMonth, 'funds' | 'fundProblems'> {
  const hit = ratesInMonth(rates, employments, month, choice, 'fund_changed_in_month', said);
  return hit.problems === undefined ? { funds: hit.rates } : { funds: [], fundProblems: hit.problems };
}

/** The one set of rates a month takes, or why it has none. */
export function ratesInMonth<R extends { readonly name: string }>(rates: RatesByDay<R>, employments: readonly Employment[], month: string, choice: FundChangeInMonth, changedCode: string, said?: string): { readonly rates: readonly R[]; readonly problems?: readonly SocialProblem[] } {
  const [first, last] = [`${month}-01`, lastDayIn(month)];
  const within = employedWithin(employments, first, last);
  const before = employments.filter((j) => j.endsOn !== null && j.endsOn < first).pop()?.endsOn;
  const stretches = within.length > 0 ? within : [{ from: before ?? last, to: before ?? last }];
  const days = stretches.flatMap((s) => [s.from, ...rates.changes.filter((d) => d > s.from && d <= s.to)]);
  const sets = days.map((day) => ({ day, ...rates.on(day) }));
  const problems = [...new Map(sets.flatMap((s) => s.problems).map((p) => [JSON.stringify(p), p])).values()];
  if (problems.length > 0) return { rates: [], problems };
  const changed = sets.filter((s, i) => i === 0 || ratesIn(s.rates) !== ratesIn(sets[i - 1]!.rates));
  const answered = said === undefined ? undefined : sets.find((s) => ratesIn(s.rates) === ratesIn(rates.on(said).rates));
  if (answered !== undefined) return { rates: answered.rates };
  if (new Set(changed.map((s) => ratesIn(s.rates))).size > 1 && choice === 'ask') return { rates: [], problems: [{ code: changedCode, month, days: changed.map((s) => s.day) }] };
  return { rates: (choice === 'first_day' ? sets[0]! : sets[sets.length - 1]!).rates };
}

/** The rates of several months charged as one payment. A payment has one set: where they changed on the way, it is entered in parts. */
function fundsOfPeriod(rates: RatesByDay, employments: readonly Employment[], months: readonly string[], choice: FundChangeInMonth): Pick<YearMonth, 'funds' | 'fundProblems'> {
  const each = months.map((month) => ({ month, ...fundsOf(rates, employments, month, choice) }));
  const problems = [...new Map(each.flatMap((m) => m.fundProblems ?? []).map((p) => [JSON.stringify(p), p])).values()];
  if (problems.length > 0) return { funds: [], fundProblems: problems };
  const parts = each.filter((m, i) => i === 0 || ratesIn(m.funds) !== ratesIn(each[i - 1]!.funds));
  return parts.length === 1 ? { funds: parts[0]!.funds } : { funds: [], fundProblems: [{ code: 'late_pay_fund_changed', from: months[0], to: months[months.length - 1], months: parts.map((p) => p.month) }] };
}

/**
 * The rates of one kind for a person: of the contract they are linked to, else of the only one the book has, else of the
 * only one with a rate for the canton they work in. Several that could apply is a question, never a choice of TILL.
 */
function ratesOfPerson(insurers: readonly InsurerRow[], kind: InsurerKind, year: number, day: string, employeeId: string, canton: string | null): { rates: FundRate[]; problems: SocialProblem[] } {
  const contracts = contractsOn(insurers, day).filter((c) => c.kind === kind);
  if (contracts.length === 0) return { rates: [], problems: [] };
  const links = linksOn(insurers, employeeId, day).filter((l) => contracts.some((c) => c.contract_id === l.contract_id));
  const linked = contracts.filter((c) => links.some((l) => l.contract_id === c.contract_id));
  const byCanton = contracts.filter((c) => canton !== null && (ratesFor(insurers, c.contract_id, year) ?? []).some((r) => r.canton === canton));
  const contract = [linked, contracts, byCanton].find((list) => list.length === 1)?.[0];
  if (linked.length > 1 || contract === undefined) return { rates: [], problems: [{ code: 'insurer_unclear', kind, contractIds: (linked.length > 1 ? linked : contracts).map((c) => c.contract_id) }] };
  const at = { kind, contractId: contract.contract_id, name: contract.name!, year };
  const all = ratesFor(insurers, contract.contract_id, year);
  if (all === undefined) return { rates: [], problems: [{ code: 'insurer_rates_missing', ...at }] };

  const code = links.find((l) => l.contract_id === contract.contract_id)?.code ?? null;
  // A levy's code is its name; any other line's code says for whom it is.
  const applies = (r: RateLine): boolean => (r.canton === undefined || r.canton === canton) && (r.part === 'levy' || r.code === undefined || r.code === code);
  const named = (r: RateLine): number => (r.canton === undefined ? 0 : 1) + (r.part === 'levy' || r.code === undefined ? 0 : 1);
  const groups = new Map<string, RateLine[]>();
  for (const r of all) groups.set(`${r.part}|${r.part === 'levy' ? (r.code ?? '') : ''}`, [...(groups.get(`${r.part}|${r.part === 'levy' ? (r.code ?? '') : ''}`) ?? []), r]);
  const problems: SocialProblem[] = [];
  const rates: FundRate[] = [];
  for (const lines of groups.values()) {
    const own = lines.filter(applies);
    const most = Math.max(...own.map(named));
    const hits = own.filter((r) => named(r) === most);
    const line = hits[0];
    const { part } = lines[0]!;
    // A levy only some cantons have; the fund's own rate nobody goes without.
    if (line === undefined) {
      if (part !== 'levy') problems.push({ code: 'insurer_rates_missing', ...at, part, canton });
      continue;
    }
    // A rate by age, by sex, in francs or up to a wage: no rule read says how the office counts it over the year.
    if (hits.length > 1 || line.sex !== undefined || line.ageFrom !== undefined || line.ageTo !== undefined || [line.employeeMinor, line.employerMinor, line.floorMinor, line.ceilingMinor].some((v) => v !== undefined)) {
      problems.push({ code: 'insurer_rate_not_computed', ...at, part, ...(line.code === undefined ? {} : { rateCode: line.code }) });
      continue;
    }
    rates.push({ contractId: contract.contract_id, name: contract.name!, year, part: part as FundRate['part'], code: line.code ?? null, employeePct: line.employeePct ?? null, employerPct: line.employerPct ?? null });
  }
  return { rates, problems };
}
