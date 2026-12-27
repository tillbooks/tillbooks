/**
 * Lohn L6, US-Q04.31, .49 and .50: UNDER WHICH LINES OF WHICH POLICY A PERSON IS in a month, read once into the run's record
 * (`insurance.ts` computes).
 *
 * The person's code says it (Swissdec Richtlinien 6.0.1, §8.3.2, §8.4.1, §8.5.1). Of the UVG: the part of the firm as a
 * letter, where the insurer names parts, and 0 not insured, 1 both accidents with the person's part taken from the wage,
 * 2 both with the company paying all of it, 3 only accidents at work (under eight hours a week, UVV Art. 13). A code is
 * set by a person and never by TILL, which only says what the weekly hours point to. Of the UVGZ and the KTG: the insurer's
 * own codes, several with a comma; one that ends in 0 and has no rate means not insured.
 */

import type { WorkspaceContext } from '../../context.js';
import type { Employment } from '../../hr/employments.js';
import { sexOf, taxFactsOn, weeklyHoursOn } from './bookFacts.js';
import { contractsOn, everHadContract, linksOn, ratesFor, UVG_CODE } from './insurers.js';
import type { InsurerRow, RateLine } from './insurers.js';
import { INSURED_KINDS } from './insurance.js';
import type { Cover, InsuredKind, InsuredMonth } from './insurance.js';
import { insuranceDays } from './social.js';
import type { FundChangeInMonth, PeriodFunds, SocialProblem, YearMonth } from './social.js';
import { changeDays, ratesInMonth } from './socialFacts.js';
import type { RatesByDay, RatesOfDay } from './socialFacts.js';

export type CoversByDay = Readonly<Record<InsuredKind, RatesByDay<Cover>>>;

/** Who the rates are for, on a day. */
export interface Insured {
  readonly canton: string | null;
  readonly sex: 'f' | 'm' | null;
  /** The year less the year of birth: the age an insurer's line counts in (`ageFrom`, `ageTo`). */
  readonly age: number;
}

const NONE: RatesOfDay<Cover> = { rates: [], problems: [] };

/** The covers of a person for each day of `year`, by kind. `uvgMaxMinor`: the highest wage of the year the UVG insures. */
export function coversByDay(ctx: WorkspaceContext, insurers: readonly InsurerRow[], employeeId: string, birthDate: string, year: number, uvgMaxMinor: number | undefined): CoversByDay {
  const known = new Map<string, RatesOfDay<Cover>>();
  const changes = changeDays(ctx, insurers, employeeId);
  const on = (kind: InsuredKind) => (day: string): RatesOfDay<Cover> => {
    const key = `${kind}|${day}`;
    if (!known.has(key)) {
      const who: Insured = { canton: taxFactsOn(ctx, employeeId, day).workCanton, sex: sexOf(ctx, employeeId), age: year - Number(birthDate.slice(0, 4)) };
      known.set(key, kind === 'uvg' ? uvgOn(ctx, insurers, employeeId, who, year, day, uvgMaxMinor) : byCodes(insurers, kind, employeeId, who, year, day));
    }
    return known.get(key)!;
  };
  return Object.fromEntries(INSURED_KINDS.map((kind) => [kind, { on: on(kind), changes }])) as unknown as CoversByDay;
}

function inMonth(covers: CoversByDay, kind: InsuredKind, employments: readonly Employment[], month: string, choice: FundChangeInMonth): { readonly rates: readonly Cover[]; readonly problems?: readonly SocialProblem[] } {
  const hit = ratesInMonth(covers[kind], employments, month, choice, 'insurance_changed_in_month');
  return hit.problems === undefined ? hit : { rates: [], problems: hit.problems.map((p) => ({ kind, ...p })) };
}

/** What a month insures, and why a kind of it has no rates. */
export function coversOf(covers: CoversByDay, employments: readonly Employment[], month: string, choice: FundChangeInMonth, wage: Pick<InsuredMonth, 'uvgMinor' | 'ktgMinor'>): Pick<YearMonth, 'insured' | 'insuredProblems'> {
  const each = INSURED_KINDS.map((kind) => ({ kind, ...inMonth(covers, kind, employments, month, choice) }));
  return { insured: { ...wage, covers: each.flatMap((k) => k.rates) }, ...problemsOf(each) };
}

/** The covers of several months charged as one payment: one set for each kind, else the payment is entered in parts. */
export function coversOfPeriod(covers: CoversByDay, employments: readonly Employment[], months: readonly string[], choice: FundChangeInMonth): Pick<PeriodFunds, 'covers' | 'coverDays' | 'insuredProblems'> {
  const each = INSURED_KINDS.map((kind) => {
    const sets = months.map((month) => inMonth(covers, kind, employments, month, choice));
    const problems = [...new Map(sets.flatMap((s) => s.problems ?? []).map((p) => [JSON.stringify(p), p])).values()];
    if (problems.length > 0) return { kind, rates: [], problems };
    return new Set(sets.map((s) => JSON.stringify(s.rates))).size === 1
      ? { kind, rates: sets[0]!.rates }
      : { kind, rates: [], problems: [{ code: 'late_pay_insurance_changed', kind, from: months[0], to: months[months.length - 1] }] };
  });
  const picked = each.flatMap((k) => k.rates);
  // A limit counts for the time under one code (§8.7.4), and only days that are sure to be under it.
  const year = Number(months[0]!.slice(0, 4));
  const coverDays: Record<string, number> = {};
  insuranceDays(employments, year).forEach((days, i) => {
    const under = days === 0 ? [] : INSURED_KINDS.flatMap((kind) => inMonth(covers, kind, employments, `${year}-${String(i + 1).padStart(2, '0')}`, choice).rates);
    for (const period of new Set(under.map((c) => c.period))) if (picked.some((c) => c.period === period)) coverDays[period] = (coverDays[period] ?? 0) + days;
  });
  return { covers: picked, ...(picked.length === 0 ? {} : { coverDays }), ...problemsOf(each) };
}

function problemsOf(each: readonly { readonly kind: InsuredKind; readonly problems?: readonly SocialProblem[] }[]): Pick<YearMonth, 'insuredProblems'> {
  const open = each.filter((k) => k.problems !== undefined);
  return open.length === 0 ? {} : { insuredProblems: Object.fromEntries(open.map((k) => [k.kind, k.problems])) };
}

const at = (contract: InsurerRow, year: number): { kind: string | null; contractId: string; name: string; year: number } => ({ kind: contract.kind, contractId: contract.contract_id, name: contract.name!, year });

/** The lines of one part that are for this person: the most exact of code and canton goes first (`readRates`). */
export function linesFor(lines: readonly RateLine[], who: Insured, codes: readonly string[]): RateLine[] {
  const fits = (r: RateLine): boolean => (r.canton === undefined || r.canton === who.canton) && (r.code === undefined || codes.includes(r.code)) && (r.sex === undefined || r.sex === who.sex) && who.age >= (r.ageFrom ?? 0) && who.age <= (r.ageTo ?? Infinity);
  const named = (r: RateLine): number => (r.canton === undefined ? 0 : 1) + (r.code === undefined ? 0 : 2 * (codes.length - codes.indexOf(r.code)));
  const own = lines.filter(fits);
  const most = Math.max(...own.map(named));
  return own.filter((r) => named(r) === most);
}

/** Why the lines found cannot be computed with, or null. */
function openLines(lines: readonly RateLine[], found: readonly RateLine[], who: Insured, where: Record<string, unknown>): SocialProblem[] | null {
  if (who.sex === null && lines.some((r) => r.sex !== undefined)) return [{ code: 'birth_date_missing', field: 'sex' }];
  if (found.length === 0) return [{ code: 'insurer_rates_missing', ...where }];
  // A fixed amount: no policy read says how it follows the days of a month.
  if (found.some((r) => r.employeeMinor !== undefined || r.employerMinor !== undefined)) return [{ code: 'insurer_rate_not_computed', ...where }];
  return null;
}

/** Percent values added up, as a decimal. */
function sumPct(a: string | undefined, b: string | undefined): string | null {
  if (a === undefined || b === undefined) return a ?? b ?? null;
  const parts = (v: string): bigint => BigInt((v.split('.')[0] ?? '0') + (v.split('.')[1] ?? '').padEnd(5, '0'));
  const sum = (parts(a) + parts(b)).toString().padStart(6, '0');
  return `${sum.slice(0, -5)}.${sum.slice(-5)}`;
}

function uvgOn(ctx: WorkspaceContext, insurers: readonly InsurerRow[], employeeId: string, who: Insured, year: number, day: string, uvgMaxMinor: number | undefined): RatesOfDay<Cover> {
  const contracts = contractsOn(insurers, day).filter((c) => c.kind === 'uvg');
  // The insurance is compulsory: a book with such a contract and none on this day has a gap somebody must close.
  if (contracts.length === 0) return everHadContract(insurers, 'uvg') ? { rates: [], problems: [{ code: 'insurer_unclear', kind: 'uvg', contractIds: [] }] } : NONE;
  const links = linksOn(insurers, employeeId, day).filter((l) => contracts.some((c) => c.contract_id === l.contract_id));
  const own = links.length > 0 ? contracts.filter((c) => links.some((l) => l.contract_id === c.contract_id)) : contracts;
  const contract = own[0]!;
  if (own.length > 1) return { rates: [], problems: [{ code: 'insurer_unclear', kind: 'uvg', contractIds: own.map((c) => c.contract_id) }] };
  const where = at(contract, year);
  const code = links[0]?.code ?? null;
  const read = code === null ? null : UVG_CODE.exec(code);
  if (read === null) {
    const hours = weeklyHoursOn(ctx, employeeId, day);
    return { rates: [], problems: [{ code: 'uvg_code_missing', kind: 'uvg', contractId: where.contractId, name: where.name, ...(code === null ? {} : { given: code }), weeklyHours: hours, suggested: hours < 8 ? '3' : '1' }] };
  }
  const [, letter, cover] = read as unknown as [string, string, string];
  if (cover === '0') return NONE;
  if (uvgMaxMinor === undefined) return { rates: [], problems: [{ code: 'statutory_value_missing', key: 'uvg.max_insured_year', year }] };
  const all = ratesFor(insurers, contract.contract_id, year);
  if (all === undefined) return { rates: [], problems: [{ code: 'insurer_rates_missing', ...where }] };
  const problems: SocialProblem[] = [];
  const rates = (cover === '3' ? (['bu'] as const) : (['bu', 'nbu'] as const)).flatMap((part): Cover[] => {
    const lines = all.filter((r) => r.part === part);
    const found = linesFor(lines, who, [code!, ...(letter === '' ? [] : [letter])]);
    const open = openLines(lines, found, who, { ...where, part, rateCode: code });
    if (open !== null) {
      problems.push(...open);
      return [];
    }
    return found.map((r) => ({
      ...where, kind: 'uvg', part, code,
      period: [contract.contract_id, letter, cover === '3' ? 'bu' : 'both'].join('|'),
      // Accidents at work are the employer's (UVG Art. 91 Abs. 1), and under code 2 those outside it too.
      employeePct: part === 'nbu' && cover === '1' ? (r.employeePct ?? null) : null,
      employerPct: part === 'nbu' && cover === '1' ? (r.employerPct ?? null) : sumPct(r.employeePct, r.employerPct),
      floorMinor: r.floorMinor ?? 0,
      ceilingMinor: Math.min(r.ceilingMinor ?? uvgMaxMinor, uvgMaxMinor),
    }));
  });
  return problems.length > 0 ? { rates: [], problems } : { rates, problems: [] };
}

/** UVGZ and KTG: a company takes them or not, so without a contract on the day there is nothing to take. */
function byCodes(insurers: readonly InsurerRow[], kind: 'uvgz' | 'ktg', employeeId: string, who: Insured, year: number, day: string): RatesOfDay<Cover> {
  const contracts = contractsOn(insurers, day).filter((c) => c.kind === kind);
  const links = linksOn(insurers, employeeId, day).filter((l) => contracts.some((c) => c.contract_id === l.contract_id));
  // Somebody can be under two policies of a kind; whoever is linked to none is under the only one there is.
  const own = links.length > 0 ? contracts.filter((c) => links.some((l) => l.contract_id === c.contract_id)) : contracts;
  if (links.length === 0 && own.length > 1) return { rates: [], problems: [{ code: 'insurer_unclear', kind, contractIds: own.map((c) => c.contract_id) }] };
  const problems: SocialProblem[] = [];
  const rates = own.flatMap((contract): Cover[] => {
    const where = at(contract, year);
    const all = ratesFor(insurers, contract.contract_id, year);
    if (all === undefined) {
      problems.push({ code: 'insurer_rates_missing', ...where });
      return [];
    }
    const given = (links.find((l) => l.contract_id === contract.contract_id)?.code ?? '').split(',').map((c) => c.trim()).filter((c) => c !== '');
    if (given.length === 0 && all.every((r) => r.code !== undefined)) {
      problems.push({ code: 'insurance_code_missing', ...where, codes: [...new Set(all.map((r) => r.code))] });
      return [];
    }
    // A code without a line of its own is under the lines that name none, once however many codes the person has.
    const codes = given.filter((code) => all.some((r) => r.code === code) || !code.endsWith('0'));
    const coded = codes.map((code) => (all.some((r) => r.code === code) ? code : null));
    return [...new Set(given.length === 0 ? [null] : coded)].flatMap((code): Cover[] => {
      const found = linesFor(all, who, code === null ? [] : [code]);
      const open = openLines(all.filter((r) => r.code === undefined || r.code === code), found, who, { ...where, part: kind, ...(given.length === 0 ? {} : { rateCode: code ?? codes.join(',') }) });
      if (open !== null) {
        problems.push(...open);
        return [];
      }
      return found.map((r) => ({ ...where, kind, part: kind, code, period: `${contract.contract_id}|${code ?? ''}`, employeePct: r.employeePct ?? null, employerPct: r.employerPct ?? null, floorMinor: r.floorMinor ?? 0, ceilingMinor: r.ceilingMinor ?? null }));
    });
  });
  return problems.length > 0 ? { rates: [], problems } : { rates, problems: [] };
}
