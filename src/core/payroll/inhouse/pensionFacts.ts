/**
 * Lohn L6, US-Q04.51: UNDER WHICH PLAN OF WHICH PENSION FUND A PERSON IS in a month, and on what insured wage, read once into
 * the run's record (`pension.ts` computes). The rules and their sources: docs/planning/lane-rulings/lohn-l6/pension.md.
 *
 * What the fund notified goes first: its contributions, else its insured wage with the rates of the contract. Only without
 * both does TILL work the insured wage out by the law (BVG Art. 2, 7, 8), and says so.
 */

import type { WorkspaceContext } from '../../context.js';
import { employedWithin, joinedEmployments } from '../../hr/employments.js';
import type { Employment } from '../../hr/employments.js';
import { nextCalendarDay } from '../../time/day.js';
import { sexOf, taxFactsOn } from './bookFacts.js';
import { everHadContract, ratesBefore, ratesFor } from './insurers.js';
import type { InsurerRow, RateLine } from './insurers.js';
import { linesFor } from './insuranceFacts.js';
import type { Insured } from './insuranceFacts.js';
import type { PensionCover, PensionMonth, PensionPart } from './pension.js';
import { stretchesUntil } from './pensionDuty.js';
import type { DutyFacts, DutyStretch } from './pensionDuty.js';
import { dayBefore, forAhv, forAnyFund, forFund, pensionDays } from './pensionDay.js';
import type { PensionPerson } from './pensionDay.js';
import { planCodes as codesOf } from './personPay.js';
import type { PersonPayRow } from './personPay.js';
import type { PayrollRealm } from './realm.js';
import { roundPayroll } from './round.js';
import { insuranceDays, micros } from './social.js';
import type { SocialProblem, SocialSettings } from './social.js';
import { changeDays, lastDayIn } from './socialFacts.js';
import { minorOf, statutoryIn } from './statutory.js';
import { newestWagetype } from './wagetypes.js';

/** The credits of BVG Art. 16 by the first year of age they hold for. */
const CREDIT_AGES = [55, 45, 35, 25] as const;
export const creditKey = (age: (typeof CREDIT_AGES)[number]): string => `bvg.credit_from_${age}_pct`;

type Choices = Pick<SocialSettings, 'bvgPartMonth' | 'bvgWageChange' | 'bvgOwnCredits'>;
/** `payroll.bvg_duty`: whether an answer «not insured» ends the question for the days it reaches. */
export type AnswerChoice = 'ask' | 'decide';
type DayCover = Omit<PensionCover, 'days'>;
interface OnDay {
  readonly covers: readonly DayCover[];
  readonly problems: readonly SocialProblem[];
  readonly notes: readonly { readonly code: string; readonly [detail: string]: unknown }[];
  readonly minimumYearMinor?: number;
}
const NONE: OnDay = { covers: [], problems: [], notes: [] };

/** Half of a percent, as a decimal. */
const half = (pct: string): string => {
  const [whole = '0', part = ''] = pct.split('.');
  const n = (BigInt(whole + part.padEnd(5, '0')) / 2n).toString().padStart(6, '0');
  return `${n.slice(0, -5)}.${n.slice(-5)}`;
};

export interface PensionReader {
  /** What a month owes. */
  readonly in: (month: string) => { readonly pension: PensionMonth; readonly pensionProblems?: readonly SocialProblem[] };
  /** Of somebody whose fixed pay does not decide it, in the month of a run: what the pay of the year is measured against, once it is time to ask. */
  readonly duty: (month: string, through: string) => Omit<DutyFacts, 'paid'> | undefined;
}

/** What the months of `year` owe the funds. `asOf`: the day the values of the statutory table are read for. */
export function pensionOf(ctx: WorkspaceContext, realm: PayrollRealm, insurers: readonly InsurerRow[], person: PensionPerson, year: number, asOf: string, choices: Choices, answers: AnswerChoice): PensionReader {
  const age = year - Number(person.birthDate.slice(0, 4));
  const missing = new Set<string>();
  const value = (key: string): number => {
    const hit = statutoryIn(ctx, realm, { key, year, asOf });
    if (hit === undefined) missing.add(key);
    return hit === undefined ? 0 : Number(hit.value);
  };
  const money = (key: string): number => {
    const hit = statutoryIn(ctx, realm, { key, year, asOf });
    if (hit === undefined) missing.add(key);
    return hit === undefined ? 0 : minorOf(hit.value!);
  };
  const riskAge = value('person.bvg_risk_after_birthday') + 1;
  const savingAge = value('person.bvg_saving_after_birthday') + 1;
  // The days of the person: the one reading for the amounts, the stop, the notes and the question.
  const days = pensionDays({ insurers, person, typeOf: (number) => newestWagetype(ctx, realm, number), threshold: () => money('bvg.entry_threshold_year'), changes: changeDays(ctx, insurers, person.id) });
  const { bounds, daysFrom, stretchOn, past, plansOn, fixedOn, aboveOn, insuredOn } = days;
  const reached = days.answered(year);
  const isAnswered = (day: string): boolean => reached.some((a) => a.from <= day && day <= a.to);
  /** The days on which a range or an answer in it begins, the first day of the range included. */
  const turnsIn = (from: string, to: string): string[] => [...new Set([...daysFrom(from, nextCalendarDay(to)), ...reached.flatMap((a) => [a.from, nextCalendarDay(a.to)]).filter((d) => d > from && d <= to)])].sort();
  /**
   * The day whose pay and level of employment make the yearly wage of `day`: itself, or by choice the first one of the
   * unbroken time in this year in which the fund holds and the fixed pay is above the threshold.
   */
  const wageDayOf = (day: string, contractId: string): string => {
    if (choices.bvgWageChange === 'from_change') return day;
    const entry = stretchOn(day)!.startsOn;
    const each = daysFrom(entry > `${year}-01-01` ? entry : `${year}-01-01`, nextCalendarDay(day));
    const insured = (d: string): boolean => plansOn(d).funds.has(contractId) && !fixedOn(d, forAnyFund).hourly && aboveOn(d);
    return each[each.map(insured).lastIndexOf(false) + 1] ?? day;
  };
  /** Whether a fund insured the person on an earlier day of this employment. */
  const insuredBefore = (day: string): boolean => daysFrom(stretchOn(day)!.startsOn, day).some((d) => Number(d.slice(0, 4)) - Number(person.birthDate.slice(0, 4)) >= riskAge && insuredOn(d));
  const coordinated = (annual: number, deduction: number): number => Math.max(Math.min(annual, money('bvg.upper_limit_year')) - deduction, money('bvg.min_coordinated_year'));
  const credit = (): string | null => {
    const from = CREDIT_AGES.find((a) => age >= a);
    if (from === undefined) return null;
    const key = creditKey(from);
    const hit = statutoryIn(ctx, realm, { key, year, asOf });
    if (hit === undefined) missing.add(key);
    return hit === undefined ? null : String(hit.value);
  };

  /** What one contract takes from a plan row on a day. */
  const ofContract = (row: PersonPayRow, contract: InsurerRow, day: string): OnDay => {
    const where = { kind: 'bvg', contractId: contract.contract_id, name: contract.name!, year };
    const cover = (plan: string, part: PensionPart, baseMinor: number, pct: string | null, side: PensionCover['side']): DayCover => ({ contractId: contract.contract_id, name: contract.name!, year, plan, part, side, baseMinor, pct });
    const plan = codesOf(row.plan!).join(',');
    if (row.employee_year_minor !== null) return { ...NONE, covers: [cover(plan, 'fund', row.employee_year_minor, null, 'deduction'), cover(plan, 'fund', row.employer_year_minor!, null, 'employer')] };
    if (age < riskAge) return NONE;

    const entered = ratesFor(insurers, contract.contract_id, year);
    const all = entered ?? [];
    const before = ratesBefore(insurers, contract.contract_id, year);
    const codes = codesOf(row.plan!);
    const who: Insured = { canton: taxFactsOn(ctx, person.id, day).workCanton, sex: sexOf(ctx, person.id), age };
    const coordination = linesFor(all.filter((r) => r.part === 'coordination'), who, codes)[0]?.basis ?? 'fixed';
    const notes: { code: string; [detail: string]: unknown }[] = [];
    let insured = row.insured_year_minor;
    if (insured === null) {
      const whole = fixedOn(day, forAnyFund);
      if (whole.hourly) return { ...NONE, problems: [{ code: 'bvg_wage_missing', ...where }] };
      if (!aboveOn(day)) return { ...NONE, notes: [{ code: insuredBefore(day) ? 'bvg_cover_ended' : 'bvg_below_threshold', ...where, annualMinor: whole.yearMinor }] };
      const wageDay = wageDayOf(day, contract.contract_id);
      const annual = fixedOn(wageDay, forFund(contract.contract_id)).yearMinor;
      // Insured, but not with what this fund counts alone: which part of the wage it insures only the fund says.
      if (annual <= money('bvg.entry_threshold_year')) return { ...NONE, problems: [{ code: 'bvg_wage_missing', ...where }] };
      // The book holds the level of employment without a day it counts from, so the row of the plan states it: that of the day the wage is of.
      const pct = plansOn(wageDay).funds.get(contract.contract_id)!.row.pct;
      if (coordination === 'pro_rata' && pct === null) return { ...NONE, problems: [{ code: 'bvg_level_missing', ...where, from: wageDay }] };
      const deduction = money('bvg.coordination_deduction_year');
      insured = coordination === 'none' ? annual : coordinated(annual, coordination === 'fixed' ? deduction : roundPayroll(BigInt(deduction) * micros(pct!), 100_000_000, 'one_rappen'));
      notes.push({ code: 'bvg_wage_calculated', ...where, annualMinor: annual, insuredMinor: insured });
    }
    const wage = insured;
    const credited = choices.bvgOwnCredits && !past(day);
    const lines = all.filter((r) => r.part !== 'coordination');
    const mine = lines.filter((r) => r.code === undefined || codes.includes(r.code));
    if (who.sex === null && mine.some((r) => r.sex !== undefined)) return { ...NONE, problems: [{ code: 'birth_date_missing', field: 'sex' }] };
    const inTime = (r: RateLine): boolean => r.part !== 'saving' || age >= savingAge || r.ageFrom !== undefined;
    // A line of a plan goes before one for everybody, which holds once, however many plans a person is under.
    const found = (['total', 'saving', 'risk', 'admin'] as const).flatMap((part): { readonly plan: string; readonly line: RateLine }[] => {
      const own = mine.filter((r) => r.part === part);
      const named = codes.flatMap((code) => linesFor(own.filter((r) => r.code === code), who, [code]).map((line) => ({ plan: code, line }))).filter((f) => inTime(f.line));
      return named.length > 0 ? named : linesFor(own.filter((r) => r.code === undefined), who, codes).map((line) => ({ plan: '', line })).filter((f) => inTime(f.line));
    });
    const problems = codes.flatMap((code): SocialProblem[] => {
      const known = lines.some((r) => r.code === code);
      // A plan the contract does not name while it names others is a wrong code; from the saving age on, a plan without any line is
      // a gap in the rates, unless the credits of the law stand in. They never stand in for a year nobody entered.
      const gap = (!known && lines.some((r) => r.code !== undefined)) || (entered === undefined && before !== undefined) ? true : !credited && (lines.length === 0 || (age >= savingAge && !found.some((f) => f.plan === code || f.plan === '')));
      return gap ? [{ code: 'insurer_rates_missing', ...where, part: 'bvg', rateCode: code }] : [];
    });
    if (problems.length > 0) return { ...NONE, problems };
    const parts = [...new Set((before ?? []).map((r) => r.part))].filter((part) => entered !== undefined && !entered.some((r) => r.part === part));
    if (parts.length > 0) notes.push({ code: 'bvg_rates_check', ...where, parts });
    const covers = found.flatMap((f) => coversOfLine(f.line, wage, (base, pct, side) => cover(f.plan, f.line.part as PensionPart, base, pct, side)));
    if (credited && !covers.some((c) => c.part === 'saving' || c.part === 'total')) {
      const pct = credit();
      if (pct !== null) covers.push(cover(plan, 'credit', wage, half(pct), 'deduction'), cover(plan, 'credit', wage, half(pct), 'employer'));
    }
    // Insured against death and invalidity from 18 on (Art. 7 Abs. 1): nothing at all to take is worth a look.
    if (covers.every((c) => c.baseMinor === 0 || (c.pct !== null && micros(c.pct) === 0n))) notes.push({ code: 'bvg_no_contribution', ...where });
    return { covers, problems, notes };
  };

  const read = (day: string): OnDay => {
    const { stated, funds, problems } = plansOn(day);
    if (stated === undefined && funds.size === 0 && problems.length === 0) return NONE;
    const each = [...funds.values()].map(({ row, contract }) => ofContract(row, contract, day));
    const wageDay = [...funds.keys()].map((id) => (aboveOn(day) ? wageDayOf(day, id) : day)).sort()[0] ?? day;
    const annual = fixedOn(wageDay, forAnyFund).yearMinor;
    const minimum = !past(day) && age >= savingAge && aboveOn(day) ? credit() : null;
    return {
      covers: each.flatMap((e) => e.covers),
      problems: [...problems, ...each.flatMap((e) => e.problems)],
      notes: [...each.flatMap((e) => e.notes), ...(each.filter((e) => e.covers.length > 0).length > 1 ? [{ code: 'bvg_two_funds', contractIds: [...new Set(each.flatMap((e) => e.covers.map((c) => c.contractId)))] }] : [])],
      ...(minimum === null || !each.some((e) => e.covers.length > 0) ? {} : { minimumYearMinor: roundPayroll(BigInt(coordinated(annual, money('bvg.coordination_deduction_year'))) * BigInt(Math.round(Number(minimum) * 100)), 10_000, 'one_rappen') }),
    };
  };

  const contract = everHadContract(insurers, 'bvg');
  /** What the book says about a day: under a fund, stated as not insured, or nothing. */
  const planOn = (day: string): 'none' | 'fund' | 'stated' => {
    const { stated, funds, problems } = plansOn(day);
    return funds.size > 0 || problems.length > 0 ? 'fund' : stated === undefined ? 'none' : 'stated';
  };

  /** A range cut where anything changes: each part with its first day and its last. */
  const partsOf = (from: string, to: string): { readonly day: string; readonly to: string }[] => turnsIn(from, to).map((d, k, all) => ({ day: d, to: all[k + 1] === undefined ? to : dayBefore(all[k + 1]!) }));
  /** Parts that follow one another without a day between, as ranges. */
  const joined = (parts: readonly { readonly day: string; readonly to: string }[]): Employment[] =>
    parts.reduce<Employment[]>((list, x) => {
      const before = list[list.length - 1];
      return before !== undefined && nextCalendarDay(before.endsOn!) === x.day ? [...list.slice(0, -1), { startsOn: before.startsOn, endsOn: x.to }] : [...list, { startsOn: x.day, endsOn: x.to }];
    }, []);

  const known = new Map<string, OnDay>();
  const on = (day: string): OnDay => {
    const key = `${bounds.filter((b) => b <= day).pop() ?? ''}|${stretchOn(day)?.startsOn ?? ''}`;
    if (!known.has(key)) known.set(key, read(day));
    return known.get(key)!;
  };

  /** Whose fixed pay passes the threshold on a day of the month on which nobody said what holds for them, and those days. */
  const withoutPlan = (month: string): Pick<OnDay, 'problems' | 'notes'> => {
    if (age < riskAge) return NONE;
    const open = employedWithin(person.employments, `${month}-01`, lastDayIn(month)).flatMap((s) => partsOf(s.from, s.to)).filter((x) => !past(x.day) && planOn(x.day) === 'none' && !isAnswered(x.day) && aboveOn(x.day));
    if (open.length === 0) return NONE;
    const facts = { annualMinor: fixedOn(open[0]!.day, forAnyFund).yearMinor, thresholdMinor: money('bvg.entry_threshold_year') };
    return contract ? { problems: [{ code: 'bvg_plan_missing', ...facts, days: joined(open).map((x) => ({ from: x.startsOn, to: x.endsOn })) }], notes: [] } : { problems: [], notes: [{ code: 'bvg_contract_missing', ...facts }] };
  };

  const ofMonth: PensionReader['in'] = (month) => {
    const each = daysThatCount(month, joinedEmployments(person.employments), choices.bvgPartMonth).map(({ day, days }) => ({ days, ...on(day) }));
    const covers = new Map<string, PensionCover>();
    for (const e of each) {
      for (const c of e.covers) {
        const key = JSON.stringify(c);
        covers.set(key, { ...c, days: (covers.get(key)?.days ?? 0) + e.days });
      }
    }
    const once = <T>(list: readonly T[]): T[] => [...new Map(list.map((x) => [JSON.stringify(x), x])).values()];
    const unplanned = withoutPlan(month);
    const problems = once([...unplanned.problems, ...each.flatMap((e) => e.problems), ...[...missing].map((key): SocialProblem => ({ code: 'statutory_value_missing', key, year }))]);
    const notes = once([...unplanned.notes, ...each.flatMap((e) => e.notes)]);
    const least = Math.floor(each.reduce((n, e) => n + (e.minimumYearMinor ?? 0) * e.days, 0) / 30);
    const minimum = least > 0 ? least : undefined;
    return {
      pension: { covers: problems.length > 0 ? [] : [...covers.values()], ...(minimum === undefined ? {} : { minimumYearMinor: minimum }), ...(notes.length === 0 ? {} : { notes }) },
      ...(problems.length === 0 ? {} : { pensionProblems: problems }),
    };
  };

  /**
   * The days no fund insures, stretch by stretch, with their fixed wage (pension-duty.md, rule 7): what a run asks about. Under `decide`
   * the days an answer reaches are none of them (pension-answer.md); under `ask` they stay and say so. A plan `0` is shown, never taken for an answer.
   * `month`: of the run; `through`: the last month the year reaches to, whose end the days are looked at to.
   */
  const duty: PensionReader['duty'] = (month, through) => {
    if (age < riskAge) return undefined;
    const last = lastDayIn(through > month ? through : month);
    const first = `${year}-01-01`;
    const threshold = money('bvg.entry_threshold_year');
    const until = person.referenceMonth === null ? null : lastDayIn(person.referenceMonth);
    const all = stretchesUntil(person.employments, until).filter((s) => s.startsOn <= last);
    const decided = answers === 'decide';
    const daysOf = (list: readonly Employment[]): number => insuranceDays(list, year).slice(0, Number(through.slice(5))).reduce((n, d) => n + d, 0);
    const days = daysOf(person.employments) - (decided ? daysOf(reached.map((a) => ({ startsOn: a.from, endsOn: a.to }))) : 0);
    const open = all.flatMap((s): DutyStretch[] => {
      const [begin, end] = [s.startsOn > first ? s.startsOn : first, s.endsOn !== null && s.endsOn < last ? s.endsOn : last];
      const parts = partsOf(begin, end).map((x) => ({ ...x, insured: insuredOn(x.day), answered: isAnswered(x.day), yearMinor: fixedOn(x.day, forAhv).yearMinor, stated: plansOn(x.day).stated !== undefined }));
      const not = parts.filter((x) => !x.insured && !(decided && x.answered));
      const tail = not[not.length - 1];
      if (tail === undefined) return [];
      const fixed = not.filter((x) => x.yearMinor > threshold);
      return [{
        ranges: joined(not),
        fixedRanges: joined(fixed),
        fixedYearMinor: tail.yearMinor,
        openFixedMinor: Math.max(0, ...fixed.map((x) => x.yearMinor)),
        // One bonus early in the year would make everybody a case.
        due: days >= 90 || through.endsWith('-12') || (s.endsOn !== null && s.endsOn <= last),
        stated: { fixed: fixed.some((x) => x.stated), any: not.some((x) => x.stated) },
        ...(not.some((x) => x.answered) ? { answered: { fixed: fixed.some((x) => x.answered), any: true } } : {}),
        ...(decided && parts[parts.length - 1]!.answered ? { endsAnswered: true } : {}),
      }];
    });
    return open.length === 0 ? undefined : { stretches: open, thresholdMinor: threshold, through, until, contract };
  };
  return { in: ofMonth, duty };
}

/** The percents of a line on its band of the insured wage, and its amounts of a year. */
function coversOfLine(r: RateLine, insuredMinor: number, cover: (base: number, pct: string | null, side: PensionCover['side']) => DayCover): DayCover[] {
  const band = Math.max(0, Math.min(insuredMinor, r.ceilingMinor ?? insuredMinor) - (r.floorMinor ?? 0));
  return [
    ...(r.employeePct === undefined ? [] : [cover(band, r.employeePct, 'deduction')]),
    ...(r.employerPct === undefined ? [] : [cover(band, r.employerPct, 'employer')]),
    ...(r.employeeMinor === undefined ? [] : [cover(r.employeeMinor, null, 'deduction')]),
    ...(r.employerMinor === undefined ? [] : [cover(r.employerMinor, null, 'employer')]),
  ];
}

/** Which days of a month say what it owes, and for how many thirtieths each. */
export function daysThatCount(month: string, employments: readonly Employment[], choice: Choices['bvgPartMonth']): { readonly day: string; readonly days: number }[] {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const dayOf = (n: number): string => `${month}-${String(n).padStart(2, '0')}`;
  const within = employedWithin(employments, dayOf(1), dayOf(last));
  if (within.length === 0) return [];
  const employed = (n: number): boolean => within.some((s) => s.from <= dayOf(n) && dayOf(n) <= s.to);
  if (choice === 'on_the_15th') return employed(15) ? [{ day: dayOf(15), days: 30 }] : [];
  if (choice === 'full_month') return [{ day: within[within.length - 1]!.to, days: 30 }];
  // Every month has thirty days: the 31st adds one only to who comes on it. The 28th and 29th of February both count as the 30th
  // to who comes or leaves on them (Swissdec 6.0.1, §8.7.3.1), so the last day there of who came before stands for the rest.
  const thirtieths = (n: number): number => {
    if (n === 31) return employed(30) ? 0 : 1;
    if (last >= 30 || n < 28) return 1;
    if (!employed(27)) return n === 28 || !employed(28) ? 1 : 0;
    return employed(n + 1) && n < last ? 1 : 31 - n;
  };
  return Array.from({ length: last }, (_, i) => i + 1)
    .filter(employed)
    .map((n) => ({ day: dayOf(n), days: thirtieths(n) }))
    .filter((d) => d.days > 0);
}
