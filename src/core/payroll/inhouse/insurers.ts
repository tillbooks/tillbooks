/**
 * Lohn L3, US-Q04.31: INSURERS, their contracts, the rates of a year, and which contract a person is under. Dated and
 * append-only (`versions.ts`), in the realm of the book's mode; the hand-off settlement keeps its own settings and never
 * reads them.
 *
 * One table, three records: `contract` (a dated version of a contract id), `rates` (the rates of a contract for a year)
 * and `link` (a person's contract with their code: the UVG or KTG code, the BVG group). Every rate is the contract's own
 * value, entered by a person with the policy in hand: TILL ships none.
 */

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { isCalendarDay } from '../../time/day.js';
import { todayOf } from '../profile.js';
import { bookPerson } from './bookFacts.js';
import { missingReferences, refuseForeignReferences, referenceWarning } from './references.js';
import { realmRead, realmWrite } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { INHOUSE_TABLES } from './schema.js';
import { inForceOn, insertRow, isResult, notText, overlapIn, refuseValidity, rowToReplace, standingOf, textOrNull } from './versions.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'insurers')!;

export const INSURER_KINDS = ['ausgleichskasse', 'fak', 'uvg', 'uvgz', 'ktg', 'bvg'] as const;
export type InsurerKind = (typeof INSURER_KINDS)[number];

/** What a rate line is for, per kind of insurer. */
export const RATE_PARTS: Readonly<Record<InsurerKind, readonly string[]>> = Object.freeze({
  ausgleichskasse: ['admin'],
  fak: ['fak', 'levy'],
  uvg: ['bu', 'nbu'],
  uvgz: ['uvgz'],
  ktg: ['ktg'],
  bvg: ['total', 'saving', 'risk', 'admin', 'coordination'],
});

export interface InsurerRow {
  id: string;
  workspace_id: string;
  record: 'contract' | 'rates' | 'link';
  contract_id: string;
  kind: InsurerKind | null;
  name: string | null;
  contract_number: string | null;
  employee_id: string | null;
  code: string | null;
  year: number | null;
  rates_json: string | null;
  valid_from: string;
  valid_to: string | null;
  replaces_id: string | null;
  withdrawn: number;
  reason: string | null;
  created_by: string;
  created_at: string;
}

/** One rate line. Percent values are decimal strings in percent, amounts are Rappen. */
export interface RateLine {
  readonly part: string;
  readonly code?: string;
  readonly canton?: string;
  readonly sex?: 'f' | 'm';
  readonly ageFrom?: number;
  readonly ageTo?: number;
  readonly employeePct?: string;
  readonly employerPct?: string;
  readonly employeeMinor?: number;
  readonly employerMinor?: number;
  readonly floorMinor?: number;
  readonly ceilingMinor?: number;
  /** Of the line `coordination` of a pension fund: how the insured wage follows from the yearly wage. */
  readonly basis?: 'fixed' | 'pro_rata' | 'none';
}

/** A person's UVG code: the part of the firm the insurer names, or none, and what is covered (`insuranceFacts.ts`). */
export const UVG_CODE = /^([A-Z]?)([0-3])$/;

const TEXT_MAX = 120;
const PCT = /^\d{1,3}(\.\d{1,5})?$/;
const isPct = (v: unknown): v is string => typeof v === 'string' && PCT.test(v) && (Number(v) < 100 || /^100(\.0+)?$/.test(v));
const isMinor = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100_000_000_000;
const isAge = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 120;

const RATE_FIELDS: Readonly<Record<string, (v: unknown) => boolean>> = Object.freeze({
  code: (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 20,
  canton: (v) => typeof v === 'string' && /^[A-Z]{2}$/.test(v),
  sex: (v) => v === 'f' || v === 'm',
  ageFrom: isAge,
  ageTo: isAge,
  employeePct: isPct,
  employerPct: isPct,
  employeeMinor: isMinor,
  employerMinor: isMinor,
  floorMinor: isMinor,
  ceilingMinor: isMinor,
});
const COORDINATION = ['fixed', 'pro_rata', 'none'] as const;

/**
 * Whether two lines of one part would both apply to the same franc of the same person, with neither going first. A line
 * that names the person's code or canton goes before one that leaves it open; a line by code beside a line by canton has
 * no such order, so the pair is refused (name both in one line).
 */
function bothApply(a: RateLine, b: RateLine): boolean {
  if (a.part !== b.part) return false;
  const named = [[a.code, b.code], [a.canton, b.canton]] as const;
  if (named.some(([x, y]) => x !== undefined && y !== undefined && x !== y)) return false;
  const aFirst = named.some(([x, y]) => x !== undefined && y === undefined);
  const bFirst = named.some(([x, y]) => x === undefined && y !== undefined);
  if (aFirst !== bFirst) return false;
  if (a.sex !== undefined && b.sex !== undefined && a.sex !== b.sex) return false;
  if (Math.max(a.ageFrom ?? 0, b.ageFrom ?? 0) > Math.min(a.ageTo ?? Infinity, b.ageTo ?? Infinity)) return false;
  return Math.max(a.floorMinor ?? 0, b.floorMinor ?? 0) < Math.min(a.ceilingMinor ?? Infinity, b.ceilingMinor ?? Infinity);
}

/**
 * Whether two pension lines of a part are for the same people, one of them for a plan and the other for none, and one for a band
 * of the wage alone: the line of the plan takes the place of the other, and a band would be lost.
 */
function bandLost(a: RateLine, b: RateLine): boolean {
  if ((a.code === undefined) === (b.code === undefined)) return false;
  if ([a, b].every((r) => r.floorMinor === undefined && r.ceilingMinor === undefined)) return false;
  if (a.canton !== undefined && b.canton !== undefined && a.canton !== b.canton) return false;
  const wide = ({ code: _code, canton: _canton, floorMinor: _floor, ceilingMinor: _ceiling, ...r }: RateLine): RateLine => r;
  return bothApply(wide(a), wide(b));
}

/** Check the rate lines of a year; the canonical lines, or the refusal naming the field. */
export function readRates(kind: InsurerKind, given: unknown): RateLine[] | Result {
  if (!Array.isArray(given) || given.length === 0 || given.length > 200) return err('invalid_input', { field: 'rates', reason: 'one line per rate of the policy' });
  const out: RateLine[] = [];
  for (const [i, line] of given.entries()) {
    const at = (f: string): string => `rates[${i}].${f}`;
    if (line === null || typeof line !== 'object' || Array.isArray(line)) return err('invalid_input', { field: `rates[${i}]` });
    const l = line as Record<string, unknown>;
    if (typeof l.part !== 'string' || !RATE_PARTS[kind].includes(l.part)) return err('invalid_input', { field: at('part'), values: RATE_PARTS[kind] });
    if (l.part === 'coordination') {
      const other = Object.keys(l).find((k) => !['part', 'code', 'basis'].includes(k));
      if (other !== undefined) return err('invalid_input', { field: at(other), reason: 'the line coordination says only the plan (code) and basis' });
      if (!(COORDINATION as readonly unknown[]).includes(l.basis)) return err('invalid_input', { field: at('basis'), values: COORDINATION });
    }
    for (const [k, v] of Object.entries(l)) {
      if (k === 'part' || (k === 'basis' && l.part === 'coordination')) continue;
      const check = Object.hasOwn(RATE_FIELDS, k) ? RATE_FIELDS[k] : undefined;
      if (check === undefined || !check(v)) return err('invalid_input', { field: at(k) });
    }
    if (l.part !== 'coordination' && ['employeePct', 'employerPct', 'employeeMinor', 'employerMinor'].every((f) => l[f] === undefined)) {
      return err('invalid_input', { field: at('employerPct'), reason: 'a line carries a percent or an amount' });
    }
    if (l.part === 'bu' && (Number(l.employeePct ?? 0) > 0 || Number(l.employeeMinor ?? 0) > 0)) return err('invalid_input', { field: at(l.employeeMinor === undefined ? 'employeePct' : 'employeeMinor'), reason: 'the premium for accidents at work is the employer\'s (UVG Art. 91)' });
    if (typeof l.floorMinor === 'number' && typeof l.ceilingMinor === 'number' && l.floorMinor >= l.ceilingMinor) return err('invalid_input', { field: at('ceilingMinor'), reason: 'above the floor' });
    if (typeof l.ageFrom === 'number' && typeof l.ageTo === 'number' && l.ageFrom > l.ageTo) return err('invalid_input', { field: at('ageTo'), reason: 'from ageFrom on' });
    const own = { ...l, ...(typeof l.code === 'string' ? { code: l.code.trim() } : {}) } as unknown as RateLine;
    const twin = out.findIndex((o) => bothApply(o, own));
    if (twin >= 0) return err('invalid_input', { field: `rates[${i}]`, reason: `one person would have this line and rates[${twin}]: give each its own code, canton, sex, ages or wage band` });
    const lost = kind === 'bvg' ? out.findIndex((o) => bandLost(o, own)) : -1;
    if (lost >= 0) return err('invalid_input', { field: `rates[${i}]`, reason: `this line and rates[${lost}] share a part, only one names a plan, and one is for a band of the wage: the line of the plan would take the place of the other, so give both the plans (code) they are for` });
    out.push(own);
  }
  return out;
}

/** Every insurer row of the workspace, in write order. */
export function insurerRows(realm: PayrollRealm, workspaceId: string): InsurerRow[] {
  return realm.db.prepare(`SELECT * FROM ${realm.tables.insurers} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId) as InsurerRow[];
}

const ofRecord = (rows: readonly InsurerRow[], record: InsurerRow['record'], contractId?: string): InsurerRow[] =>
  rows.filter((r) => r.record === record && (contractId === undefined || r.contract_id === contractId));

/** The newest standing version of a contract (its kind never changes), or undefined. */
export function contractOf(rows: readonly InsurerRow[], contractId: unknown): InsurerRow | undefined {
  const versions = ofRecord(standingOf(rows), 'contract').filter((r) => r.contract_id === contractId);
  return versions.reduce<InsurerRow | undefined>((best, r) => (best === undefined || r.valid_from >= best.valid_from ? r : best), undefined);
}

const byKind = (a: InsurerRow, b: InsurerRow): number => INSURER_KINDS.indexOf(a.kind!) - INSURER_KINDS.indexOf(b.kind!) || (a.name! < b.name! ? -1 : a.name! > b.name! ? 1 : 0);

/** The contracts in force on `day`, by kind then name. */
export function contractsOn(rows: readonly InsurerRow[], day: string): InsurerRow[] {
  const standing = ofRecord(standingOf(rows), 'contract');
  return [...new Set(standing.map((r) => r.contract_id))]
    .map((id) => inForceOn(standing.filter((r) => r.contract_id === id), day))
    .filter((r): r is InsurerRow => r !== undefined)
    .sort(byKind);
}

/** Whether the book ever had a contract of a kind, in force on some day or other. */
export const everHadContract = (rows: readonly InsurerRow[], kind: InsurerKind): boolean => ofRecord(standingOf(rows), 'contract').some((r) => r.kind === kind);

/** The contracts in force on some day of `year`, by kind then name. */
export function contractsIn(rows: readonly InsurerRow[], year: number): InsurerRow[] {
  const first = `${year}-01-01`;
  const starts = ofRecord(standingOf(rows), 'contract').map((r) => r.valid_from).filter((d) => d > first && d <= `${year}-12-31`);
  const seen = new Map<string, InsurerRow>();
  for (const day of [first, ...starts.sort()]) for (const c of contractsOn(rows, day)) seen.set(c.contract_id, c);
  return [...seen.values()].sort(byKind);
}

/** Whether a person's pension plan or the current version of a wage type names the contract. */
function namedElsewhere(realm: PayrollRealm, workspaceId: string, contractId: string): boolean {
  const pay = realm.db.prepare(`SELECT id, replaces_id, withdrawn, contract_id FROM ${realm.tables.person_pay} WHERE workspace_id = ? AND kind = 'bvg_plan'`).all(workspaceId) as { id: string; replaces_id: string | null; withdrawn: number; contract_id: string | null }[];
  const replaced = new Set(pay.map((r) => r.replaces_id));
  if (pay.some((r) => r.contract_id === contractId && r.withdrawn === 0 && !replaced.has(r.id))) return true;
  const w = realm.tables.wagetypes;
  const lists = realm.db.prepare(`SELECT bvg FROM ${w} a WHERE workspace_id = ? AND retired = 0 AND bvg LIKE '[%' AND version = (SELECT MAX(version) FROM ${w} b WHERE b.workspace_id = a.workspace_id AND b.number = a.number)`).all(workspaceId) as { bvg: string }[];
  return lists.some((l) => (JSON.parse(l.bvg) as string[]).includes(contractId));
}

/** The rates of a contract entered for `year`, or undefined. */
export function ratesFor(rows: readonly InsurerRow[], contractId: string, year: number): RateLine[] | undefined {
  const own = ofRecord(standingOf(rows), 'rates', contractId).filter((r) => r.year === year);
  const last = own[own.length - 1];
  return last === undefined ? undefined : (JSON.parse(last.rates_json!) as RateLine[]);
}

/** The rates of the last year before `year` that has any, or undefined. */
export function ratesBefore(rows: readonly InsurerRow[], contractId: string, year: number): RateLine[] | undefined {
  const years = ofRecord(standingOf(rows), 'rates', contractId).map((r) => r.year!).filter((y) => y < year);
  return years.length === 0 ? undefined : ratesFor(rows, contractId, Math.max(...years));
}

/** The links of a person in force on `day`, one per contract. */
export function linksOn(rows: readonly InsurerRow[], employeeId: string, day: string): InsurerRow[] {
  const own = ofRecord(standingOf(rows), 'link').filter((r) => r.employee_id === employeeId);
  return [...new Set(own.map((r) => r.contract_id))].map((id) => inForceOn(own.filter((r) => r.contract_id === id), day)).filter((r): r is InsurerRow => r !== undefined);
}

export interface InsurerSetInput {
  record: string;
  contractId?: string;
  kind?: string;
  name?: string;
  contractNumber?: string | null;
  employeeId?: string;
  code?: string | null;
  year?: number;
  rates?: unknown;
  validFrom?: string;
  validTo?: string | null;
  replaces?: string;
  withdraw?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

const FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  contract: ['contractId', 'kind', 'name', 'contractNumber', 'validFrom', 'validTo'],
  rates: ['contractId', 'year', 'rates'],
  link: ['contractId', 'employeeId', 'code', 'validFrom', 'validTo'],
});
const TEXT_FIELDS: readonly string[] = ['contractId', 'kind', 'name', 'contractNumber', 'employeeId', 'code', 'replaces', 'reason'];
const SHARED = ['workspaceId', 'agentReason', 'idempotencyKey', 'record', 'replaces', 'withdraw', 'reason'];

/** `payroll_insurer_set`: a contract, the rates of a year, or a person's link; a correction names the row it replaces. */
export function payrollInsurerSet(ctx: WorkspaceContext, input: InsurerSetInput): Result {
  const own = typeof input.record === 'string' && Object.hasOwn(FIELDS, input.record) ? FIELDS[input.record] : undefined;
  if (own === undefined) return err('invalid_input', { field: 'record', values: Object.keys(FIELDS) });
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && !SHARED.includes(k) && !own.includes(k)) return err('invalid_input', { field: k, reason: `not a field of ${input.record}` });
  }
  const noText = TEXT_FIELDS.find((f) => notText((input as unknown as Record<string, unknown>)[f]));
  if (noText !== undefined) return err('invalid_input', { field: noText, reason: 'a text' });
  const reason = textOrNull(input.reason);
  if (input.withdraw === true && input.replaces === undefined) return err('invalid_input', { field: 'replaces', reason: 'a withdrawal names the row it takes back' });
  if (input.employeeId !== undefined && bookPerson(ctx, input.employeeId) === undefined) {
    return refuseForeignReferences(ctx, TABLE, { employee_id: input.employeeId }, () => 'employeeId') ?? err('not_found', { field: 'employeeId' });
  }
  return realmWrite(ctx, 'payroll_insurer_set', input as unknown as Record<string, unknown>, (realm, audit) => {
    const all = insurerRows(realm, ctx.workspaceId);
    let old: InsurerRow | undefined;
    if (input.replaces !== undefined) {
      const hit = rowToReplace(all, input.replaces);
      if (isResult(hit)) return hit;
      if (hit.record !== input.record) return err('invalid_input', { field: 'record', reason: 'a correction keeps the record of the row it replaces' });
      if (input.contractId !== undefined && input.contractId !== hit.contract_id) return err('invalid_input', { field: 'contractId', reason: 'a correction keeps the contract' });
      if (input.employeeId !== undefined && input.employeeId !== hit.employee_id) return err('invalid_input', { field: 'employeeId', reason: 'a correction keeps the person; withdraw the row instead' });
      old = hit;
    }
    const id = ctx.ids.next('psh_ins');
    const write = (row: Record<string, unknown>, action: string): Result => {
      insertRow(ctx, realm, TABLE, { id, record: input.record, replaces_id: old?.id ?? null, withdrawn: input.withdraw === true ? 1 : 0, reason, ...row });
      audit.record('payroll_insurer', id, action);
      return ok({ insurerRowId: id, record: input.record, contractId: row.contract_id, validFrom: row.valid_from, validTo: row.valid_to ?? null, ...(row.year === undefined || row.year === null ? {} : { year: row.year }), withdrawn: input.withdraw === true, realm: realm.kind });
    };
    if (input.withdraw === true && old !== undefined) {
      const gone = old;
      const lastOne = gone.record === 'contract' && !standingOf(all).some((r) => r.record === 'contract' && r.contract_id === gone.contract_id && r.id !== gone.id);
      if (lastOne && (standingOf(all).some((r) => r.record !== 'contract' && r.contract_id === gone.contract_id) || namedElsewhere(realm, ctx.workspaceId, gone.contract_id))) {
        return err('insurer_in_use', { contractId: gone.contract_id, reason: 'rates, people, pension plans or wage types still name this contract; withdraw them first, or end the contract with validTo' });
      }
      const { id: _i, replaces_id: _r, withdrawn: _w, reason: _why, created_by: _b, created_at: _a, ...same } = old;
      return write(same, 'withdraw');
    }
    const standing = standingOf(all).filter((r) => r.id !== old?.id);

    if (input.record === 'contract') {
      const contractId = old?.contract_id ?? input.contractId;
      const known = contractId === undefined ? undefined : all.find((r) => r.record === 'contract' && r.contract_id === contractId);
      if (contractId !== undefined && known === undefined) return err('insurer_unknown', { contractId });
      const kind = input.kind ?? known?.kind;
      if (!(INSURER_KINDS as readonly unknown[]).includes(kind)) return err('invalid_input', { field: 'kind', values: INSURER_KINDS });
      if (known !== undefined && kind !== known.kind) return err('invalid_input', { field: 'kind', reason: 'a contract keeps its kind; enter a new contract' });
      const base = old ?? (contractId === undefined ? undefined : contractOf(all, contractId));
      const name = input.name === undefined ? (base?.name ?? null) : textOrNull(input.name);
      if (name === null || name.length > TEXT_MAX) return err('invalid_input', { field: 'name' });
      const number = input.contractNumber === undefined ? (base?.contract_number ?? null) : textOrNull(input.contractNumber);
      if (number !== null && number.length > TEXT_MAX) return err('invalid_input', { field: 'contractNumber' });
      const from = input.validFrom ?? old?.valid_from;
      const to = input.validTo === undefined ? (old?.valid_to ?? null) : input.validTo;
      const bad = refuseValidity(from, to);
      if (bad !== null) return bad;
      const clash = overlapIn(ofRecord(standing, 'contract', contractId ?? ''), from!, to);
      if (clash !== undefined) return err('insurer_overlap', { field: 'validFrom', insurerRowId: clash.id, reason: 'this contract already has a version there; name it in replaces to correct it' });
      return write({ contract_id: contractId ?? ctx.ids.next('psh_contract'), kind, name, contract_number: number, valid_from: from, valid_to: to }, old === undefined ? 'contract' : 'correct');
    }

    const contractId = old?.contract_id ?? input.contractId;
    const contract = contractOf(all, contractId);
    if (contract === undefined) return err('insurer_unknown', { contractId: contractId ?? null });

    if (input.record === 'rates') {
      const year = input.year ?? old?.year;
      if (!Number.isInteger(year) || (year as number) < 2000 || (year as number) > 2100) return err('invalid_input', { field: 'year' });
      const rates = readRates(contract.kind!, input.rates ?? (old === undefined ? undefined : JSON.parse(old.rates_json!)));
      if (isResult(rates)) return rates;
      const same = ofRecord(standing, 'rates', contract.contract_id).find((r) => r.year === year);
      if (same !== undefined) return err('insurer_overlap', { field: 'year', insurerRowId: same.id, reason: 'this year already has its rates; name them in replaces to correct them' });
      return write({ contract_id: contract.contract_id, year, rates_json: JSON.stringify(rates), valid_from: `${year}-01-01`, valid_to: `${year}-12-31` }, old === undefined ? 'rates' : 'correct');
    }

    const employeeId = old?.employee_id ?? input.employeeId;
    if (employeeId === undefined || employeeId === null) return err('invalid_input', { field: 'employeeId' });
    const code = input.code === undefined ? (old?.code ?? null) : textOrNull(input.code);
    if (code !== null && code.length > 20) return err('invalid_input', { field: 'code' });
    if (code !== null && contract.kind === 'uvg' && !UVG_CODE.test(code)) return err('invalid_input', { field: 'code', reason: 'the part of the firm as a capital letter, if the insurer names parts, then 0 (not insured), 1 (both accidents, the person pays for those outside work), 2 (both, the company pays) or 3 (only at work, under eight hours a week): A1, or 1' });
    const from = input.validFrom ?? old?.valid_from;
    const to = input.validTo === undefined ? (old?.valid_to ?? null) : input.validTo;
    const bad = refuseValidity(from, to);
    if (bad !== null) return bad;
    const clash = overlapIn(ofRecord(standing, 'link', contract.contract_id).filter((r) => r.employee_id === employeeId), from!, to);
    if (clash !== undefined) return err('insurer_overlap', { field: 'validFrom', insurerRowId: clash.id, reason: 'this person already has a row there; name it in replaces to correct it' });
    return write({ contract_id: contract.contract_id, employee_id: employeeId, code, valid_from: from, valid_to: to }, old === undefined ? 'link' : 'correct');
  });
}

/** `list_payroll_insurers`: the contracts in force on a day with the rates of its year and the people linked. */
export function listPayrollInsurers(ctx: WorkspaceContext, input: { asOf?: string; contractId?: string; history?: boolean }): Result {
  if (input.asOf !== undefined && (typeof input.asOf !== 'string' || !isCalendarDay(input.asOf))) return err('invalid_input', { field: 'asOf' });
  const day = input.asOf ?? todayOf(ctx);
  const year = Number(day.slice(0, 4));
  return realmRead(ctx, (realm) => {
    const all = realm === null ? [] : insurerRows(realm, ctx.workspaceId);
    const wanted = (r: InsurerRow): boolean => input.contractId === undefined || r.contract_id === input.contractId;
    const contracts = contractsOn(all, day);
    const standing = standingOf(all);
    const links = ofRecord(standing, 'link');
    const missing = standing.flatMap((r) => missingReferences(ctx, TABLE, realm?.tables.insurers ?? '', r as unknown as Record<string, unknown>));
    const warning = referenceWarning(missing);
    return ok({
      asOf: day,
      contracts: contracts.filter(wanted).map((c) => ({
        insurerRowId: c.id,
        contractId: c.contract_id,
        kind: c.kind,
        name: c.name,
        contractNumber: c.contract_number,
        validFrom: c.valid_from,
        validTo: c.valid_to,
        year,
        rates: ratesFor(all, c.contract_id, year) ?? null,
        people: [...new Set(links.filter((l) => l.contract_id === c.contract_id).map((l) => l.employee_id!))]
          .map((e) => linksOn(all, e, day).find((l) => l.contract_id === c.contract_id))
          .filter((l): l is InsurerRow => l !== undefined)
          .map((l) => ({ insurerRowId: l.id, employeeId: l.employee_id, code: l.code, validFrom: l.valid_from, validTo: l.valid_to })),
      })),
      // No insurer of a kind: no deduction of that kind; the run flags it (US-Q04.31 "Empty").
      insurerMissing: INSURER_KINDS.filter((k) => !contracts.some((c) => c.kind === k)),
      ...(input.history === true
        ? {
            history: all.filter(wanted).map((r) => ({
              insurerRowId: r.id, record: r.record, contractId: r.contract_id, kind: r.kind, name: r.name, contractNumber: r.contract_number, employeeId: r.employee_id, code: r.code, year: r.year,
              rates: r.rates_json === null ? null : (JSON.parse(r.rates_json) as RateLine[]), validFrom: r.valid_from, validTo: r.valid_to, replaces: r.replaces_id, withdrawn: r.withdrawn === 1,
              reason: r.reason, createdBy: r.created_by, createdAt: r.created_at,
            })),
          }
        : {}),
      ...(warning === undefined ? {} : { warnings: [warning] }),
    });
  });
}
