/**
 * Lohn L3, US-Q04.30 and .32 to .35: WHAT A PERSON IS PAID AND WHICH RULES APPLY TO THEM, one dated statement per row of the
 * realm's `*_person_pay` table (`versions.ts`: append-only, corrected by a newer row). Never a `payroll_profile` version
 * (r3 R1): the hand-off export reads that table, so it gains no column and marks nobody as changed.
 *
 * - `basis`: the monthly or hourly pay of one employment. A second employment needs `payroll.multiple_employments = on`
 *   (default off), and two monthly bases never overlap.
 * - `recurring`: an addition or a deduction that runs every month until it gets an end date.
 * - `ahv_waiver` and `small_wage`: declared on a day; from when they hold follows from the wages already paid
 *   (`waiver.ts`), never from an entry.
 * - `apprentice`, `family_member`, `other_jobs`, `bvg_plan`: facts the later slices compute with.
 * - `bvg_not_insured`: a person's answer that somebody needs no pension fund, with its ground. It ends a question and nothing else: no fund, no
 *   contribution and no insured day depends on it (`pensionDay.ts` says how far it reaches).
 * The salary (`basis`, `recurring`) needs `hr.sensitive` beside `hr.payroll`, to write and to read.
 */

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { employedWithin } from '../../hr/employments.js';
import { isCalendarDay, nextMonthStart } from '../../time/day.js';
import { todayOf } from '../profile.js';
import { bookPerson, employmentsOfPerson, paidWagesOf, personAge } from './bookFacts.js';
import { contractOf, contractsOn, insurerRows } from './insurers.js';
import type { InsurerRow } from './insurers.js';
import { refuseForeignReferences } from './references.js';
import { realmWrite } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { INHOUSE_TABLES } from './schema.js';
import { inForceOn, insertRow, isResult, notText, overlapIn, refuseValidity, rowToReplace, standingOf, textOrNull } from './versions.js';
import { ensureWagetypeSeed, usableWagetype } from './wagetypes.js';
import { smallWageEffect, waiverEffect } from './waiver.js';
import type { PaidWage, WaiverDeadline } from './waiver.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'person_pay')!;

/** The kinds this slice writes (the table's CHECK also names those of later slices). */
export const PERSON_PAY_KINDS = ['basis', 'recurring', 'ahv_waiver', 'small_wage', 'apprentice', 'family_member', 'other_jobs', 'bvg_plan', 'bvg_not_insured'] as const;
export type PersonPayKind = (typeof PERSON_PAY_KINDS)[number];

/** Why somebody needs no pension fund (BVV 2 Art. 1j): employed for three months at most, or another ground, which is not asked: it can be health. */
export const NOT_INSURED_GROUNDS = ['fixed_term', 'exempt'] as const;

export const SALARY_KINDS: ReadonlySet<string> = new Set(['basis', 'recurring']);
const PER_EMPLOYMENT: ReadonlySet<string> = new Set(['basis', 'recurring', 'apprentice']);
/** Kinds whose first day follows from the declaration and the wages paid. */
const DECLARED: ReadonlySet<string> = new Set(['ahv_waiver', 'small_wage']);
const DEFAULT_WAGETYPE = { monthly: '1000', hourly: '1100' } as const;

export interface PersonPayRow {
  id: string;
  workspace_id: string;
  employee_id: string;
  kind: PersonPayKind;
  employment: number | null;
  item_id: string | null;
  valid_from: string;
  valid_to: string | null;
  basis: 'monthly' | 'hourly' | null;
  direction: 'addition' | 'deduction' | null;
  label: string | null;
  wagetype_number: string | null;
  account_number: string | null;
  amount_minor: number | null;
  pct: string | null;
  days: number | null;
  flag: number | null;
  plan: string | null;
  ground: string | null;
  insured_year_minor: number | null;
  employee_year_minor: number | null;
  employer_year_minor: number | null;
  contract_id: string | null;
  cost_center_id: string | null;
  project_id: string | null;
  phase_id: string | null;
  declared_on: string | null;
  deadline_on: string | null;
  origin: 'entry' | 'year_open';
  carried_from: string | null;
  replaces_id: string | null;
  withdrawn: number;
  reason: string | null;
  created_by: string;
  created_at: string;
}

export interface PersonPaySetInput {
  employeeId: string;
  kind?: string;
  employment?: number;
  itemId?: string;
  validFrom?: string;
  validTo?: string | null;
  basis?: string;
  amountMinor?: number;
  direction?: string;
  label?: string | null;
  wagetypeNumber?: string | null;
  accountNumber?: string | null;
  costCenterId?: string | null;
  projectId?: string | null;
  phaseId?: string | null;
  value?: boolean;
  pct?: string;
  plan?: string;
  ground?: string;
  insuredYearMinor?: number | null;
  employeeYearMinor?: number | null;
  employerYearMinor?: number | null;
  contractId?: string | null;
  declaredOn?: string;
  firstWagePaidOn?: string;
  lastPaidMonth?: string;
  replaces?: string;
  withdraw?: boolean;
  reason?: string;
  preview?: boolean;
  idempotencyKey?: string;
}

/** What a pension fund notified, of a year. It tells the wage, so it needs the same right. */
const NOTIFIED_FIELDS = ['insuredYearMinor', 'employeeYearMinor', 'employerYearMinor'] as const;
export const notified = (r: PersonPayRow): boolean => r.insured_year_minor !== null || r.employee_year_minor !== null;
const REFERENCE_FIELDS = ['costCenterId', 'projectId', 'phaseId'] as const;
const FIELDS: Readonly<Record<PersonPayKind, readonly string[]>> = Object.freeze({
  basis: ['employment', 'validFrom', 'validTo', 'basis', 'amountMinor', 'wagetypeNumber', ...REFERENCE_FIELDS],
  recurring: ['employment', 'itemId', 'validFrom', 'validTo', 'amountMinor', 'direction', 'label', 'wagetypeNumber', 'accountNumber', ...REFERENCE_FIELDS],
  ahv_waiver: ['value', 'declaredOn', 'firstWagePaidOn'],
  small_wage: ['value', 'declaredOn', 'lastPaidMonth'],
  apprentice: ['employment', 'validFrom', 'validTo', 'value'],
  family_member: ['validFrom', 'validTo', 'value'],
  other_jobs: ['validFrom', 'validTo', 'pct'],
  bvg_plan: ['validFrom', 'validTo', 'plan', 'contractId', 'pct', ...NOTIFIED_FIELDS],
  bvg_not_insured: ['validFrom', 'validTo', 'ground'],
});
/** The fields that are texts (null empties the optional ones). */
/** The codes of a plan (several with a comma); `0` alone says not insured. */
/** The codes of a plan, each once. */
export const planCodes = (plan: string): string[] => [...new Set(plan.split(',').map((c) => c.trim()).filter((c) => c !== ''))];
export const notInsured = (plan: string): boolean => planCodes(plan).every((c) => c === '0');
const TEXT_FIELDS: readonly string[] = ['ground', 'itemId', 'label', 'wagetypeNumber', 'accountNumber', ...REFERENCE_FIELDS, 'plan', 'contractId', 'pct', 'replaces', 'reason'];
const SHARED: readonly string[] = ['workspaceId', 'agentReason', 'idempotencyKey', 'employeeId', 'kind', 'replaces', 'withdraw', 'reason', 'preview'];

const COLUMN_FIELD: Readonly<Record<string, string>> = { employee_id: 'employeeId', account_number: 'accountNumber', cost_center_id: 'costCenterId', project_id: 'projectId', phase_id: 'phaseId' };
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const PCT = /^\d{1,3}(\.\d{1,2})?$/;
const MAX_MINOR = 100_000_000_000;

/** Every person-pay row of one person, in write order (§H-TENANT). */
export function personPayRows(realm: PayrollRealm, workspaceId: string, employeeId: string): PersonPayRow[] {
  return realm.db.prepare(`SELECT * FROM ${realm.tables.person_pay} WHERE workspace_id = ? AND employee_id = ? ORDER BY rowid`).all(workspaceId, employeeId) as PersonPayRow[];
}

/**
 * The rows that stand, less a waiver carried over by `payroll_year_open` that no longer speaks for the person: it holds
 * only while the declaration it goes back to is the one in force on its first day. A declaration taken back, or a later
 * one that says otherwise, ends every year carried from it.
 */
function standingPay(rows: readonly PersonPayRow[]): PersonPayRow[] {
  const standing = new Map(standingOf(rows).map((r) => [r.id, r]));
  const declared = [...standing.values()].filter((r) => r.kind === 'ahv_waiver' && r.carried_from === null);
  const root = (r: PersonPayRow | undefined): PersonPayRow | undefined => (r === undefined || r.carried_from === null ? r : root(standing.get(r.carried_from)));
  return [...standing.values()].filter((r) => r.carried_from === null || (root(r) !== undefined && root(r) === inForceOn(declared, r.valid_from)));
}

/** What tells one series of a kind from another: the employment, the recurring item or the pension fund (somebody can be under two). */
const seriesOf = (r: PersonPayRow): string => (r.kind === 'recurring' ? `item:${r.item_id}` : r.kind === 'bvg_plan' ? `contract:${r.contract_id ?? ''}` : `employment:${r.employment ?? 0}`);

/**
 * The rows of one kind in force on `day`, one per series: by employment, then in the order the series began (over every
 * row, so that a correction never moves one: the first employment takes a shared ceiling first, `caps.ts`).
 */
export function personPayOn(rows: readonly PersonPayRow[], kind: PersonPayKind, day: string): PersonPayRow[] {
  const own = standingPay(rows).filter((r) => r.kind === kind);
  const began = rows.filter((r) => r.kind === kind).sort((a, b) => (a.employment ?? 0) - (b.employment ?? 0));
  return [...new Set(began.map(seriesOf))].map((s) => inForceOn(own.filter((r) => seriesOf(r) === s), day)).filter((r): r is PersonPayRow => r !== undefined);
}

/** The waiver of the AHV Freibetrag in force on `day`, or undefined. */
/**
 * What holds about pension funds for a person on a day: THE ONE PLACE that says so. The amounts (`pensionFacts.ts`) call it; whoever else
 * asks calls it with the same four things and nothing prepared by itself, so no two readers read a row differently.
 * - After the month of the reference age only rows agreed for the time after it count.
 * - «Not insured» without a contract (`stated`) ends every plan before it, for as long as it holds; with one it ends that fund alone.
 * - A row that names no contract goes with the book's only pension contract of the day; of two rows for one contract the later one holds.
 * - `unclear`: rows whose fund nobody can tell. `contracts`: the pension contracts in force on the day.
 */
export function pensionFundsOn(rows: readonly PersonPayRow[], insurers: readonly InsurerRow[], referenceMonth: string | null, day: string): { readonly stated: PersonPayRow | undefined; readonly funds: ReadonlyMap<string, { readonly row: PersonPayRow; readonly contract: InsurerRow }>; readonly unclear: readonly PersonPayRow[]; readonly contracts: readonly InsurerRow[] } {
  /** When a row was first said: a correction takes the place of the row it corrects. */
  const said = (r: PersonPayRow): number => {
    const corrected = r.replaces_id === null ? undefined : rows.find((o) => o.id === r.replaces_id);
    return corrected === undefined ? rows.indexOf(r) : said(corrected);
  };
  const past = referenceMonth !== null && day.slice(0, 7) > referenceMonth;
  const all = personPayOn(rows, 'bvg_plan', day).filter((r) => !past || r.valid_from.slice(0, 7) > referenceMonth!);
  const stated = all.find((r) => r.contract_id === null && notInsured(r.plan!));
  const open = stated === undefined ? all : all.filter((r) => r.valid_from > stated.valid_from || (r.valid_from === stated.valid_from && said(r) > said(stated)));
  const contracts = contractsOn(insurers, day).filter((c) => c.kind === 'bvg');
  const funds = new Map<string, { row: PersonPayRow; contract: InsurerRow }>();
  const unclear: PersonPayRow[] = [];
  for (const row of open) {
    const contract = row.contract_id === null ? (contracts.length === 1 ? contracts[0] : undefined) : contracts.find((c) => c.contract_id === row.contract_id);
    if (contract === undefined) {
      if (!notInsured(row.plan!)) unclear.push(row);
      continue;
    }
    const held = funds.get(contract.contract_id);
    if (held === undefined || row.valid_from >= held.row.valid_from) funds.set(contract.contract_id, { row, contract });
  }
  return { stated, funds: new Map([...funds].filter(([, { row }]) => !notInsured(row.plan!))), unclear, contracts };
}

/** The answers «not insured» that stand, in write order. */
export const answersOf = (rows: readonly PersonPayRow[]): PersonPayRow[] => standingOf(rows).filter((r) => r.kind === 'bvg_not_insured');

export const activeWaiver = (rows: readonly PersonPayRow[], day: string): PersonPayRow | undefined => personPayOn(rows, 'ahv_waiver', day).find((r) => r.flag === 1);

/** Carry an active waiver into a year as its own row (`origin: year_open`); the id written. */
export function carryWaiver(ctx: WorkspaceContext, realm: PayrollRealm, waiver: PersonPayRow, day: string): string {
  const id = ctx.ids.next('psh_pay');
  insertRow(ctx, realm, TABLE, { ...EMPTY, id, employee_id: waiver.employee_id, kind: 'ahv_waiver', flag: 1, valid_from: day, declared_on: waiver.declared_on, origin: 'year_open', carried_from: waiver.id });
  return id;
}

/** Whether a yes or no statement (a waiver, a request, the family flag) holds on `day`. */
export const flagOn = (rows: readonly PersonPayRow[], kind: PersonPayKind, day: string): boolean => personPayOn(rows, kind, day).some((r) => r.flag === 1);

/** Two monthly bases of different employments that hold on one day, out of standing rows: the one that is not `employment`'s. */
function secondMonthly(rows: readonly PersonPayRow[], employment: number | null): PersonPayRow | undefined {
  const bases = rows.filter((r) => r.kind === 'basis');
  const next = (r: PersonPayRow): string | undefined => bases.filter((o) => o.employment === r.employment && o.valid_from > r.valid_from).map((o) => o.valid_from).sort()[0];
  // In force until its own end, or until the next basis of its employment starts.
  const runsOn = (r: PersonPayRow, day: string): boolean => r.valid_from <= day && (r.valid_to === null || day <= r.valid_to) && (next(r) === undefined || day < next(r)!);
  const monthly = bases.filter((r) => r.basis === 'monthly');
  for (const a of monthly.filter((r) => r.employment === employment)) {
    const hit = monthly.find((b) => b.employment !== employment && (runsOn(a, b.valid_from) || runsOn(b, a.valid_from)));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** `payroll_person_pay_set`: one dated statement about a person's pay, or the correction or end of one. */
export function payrollPersonPaySet(ctx: WorkspaceContext, input: PersonPaySetInput): Result {
  if (input.kind !== undefined && !(PERSON_PAY_KINDS as readonly string[]).includes(input.kind)) return err('invalid_input', { field: 'kind', values: PERSON_PAY_KINDS });
  if (input.kind === undefined && input.replaces === undefined) return err('invalid_input', { field: 'kind', values: PERSON_PAY_KINDS });
  if (input.withdraw === true && input.replaces === undefined) return err('invalid_input', { field: 'replaces', reason: 'a withdrawal names the row it takes back' });
  const noText = TEXT_FIELDS.find((f) => notText((input as unknown as Record<string, unknown>)[f]));
  if (noText !== undefined) return err('invalid_input', { field: noText, reason: 'a text' });
  if (typeof input.employeeId !== 'string' || bookPerson(ctx, input.employeeId) === undefined) {
    return (typeof input.employeeId === 'string' ? refuseForeignReferences(ctx, TABLE, { employee_id: input.employeeId }, () => 'employeeId') : null) ?? err('not_found', { field: 'employeeId' });
  }
  const mayReadSalary = ctx.capabilities.assert('hr.sensitive');
  if (input.kind !== undefined && SALARY_KINDS.has(input.kind) && !mayReadSalary.ok) return mayReadSalary;
  const reason = textOrNull(input.reason);
  const raw = input as unknown as Record<string, unknown>;

  return realmWrite(
    ctx,
    'payroll_person_pay_set',
    raw,
    (realm, audit) => {
      ensureWagetypeSeed(ctx, realm, audit);
      const all = personPayRows(realm, ctx.workspaceId, input.employeeId);
      let old: PersonPayRow | undefined;
      if (input.replaces !== undefined) {
        const hit = rowToReplace(all, input.replaces);
        if (isResult(hit)) return hit;
        if (input.kind !== undefined && input.kind !== hit.kind) return err('invalid_input', { field: 'kind', reason: 'a correction keeps the kind of the row it replaces' });
        if (hit.carried_from !== null) return err('invalid_input', { field: 'replaces', carriedFrom: hit.carried_from, reason: 'carried over by the year opening; take back the declaration it comes from, or declare anew' });
        old = hit;
      }
      const kind = (old?.kind ?? input.kind) as PersonPayKind;
      if (!mayReadSalary.ok && (SALARY_KINDS.has(kind) || (old !== undefined && notified(old)) || NOTIFIED_FIELDS.some((f) => raw[f] !== undefined))) return mayReadSalary;
      const own = FIELDS[kind];
      for (const [k, v] of Object.entries(raw)) {
        if (v !== undefined && !SHARED.includes(k) && !own.includes(k)) {
          return err('invalid_input', { field: k, reason: DECLARED.has(kind) && (k === 'validFrom' || k === 'validTo') ? 'follows from declaredOn and the wages paid' : `not a field of ${kind}` });
        }
      }
      const given = own.filter((f) => raw[f] !== undefined);
      if (old !== undefined) {
        if (DECLARED.has(kind) && input.withdraw !== true) return err('invalid_input', { field: 'replaces', reason: 'a declaration is taken back with withdraw: true and entered again' });
        if (input.withdraw === true && given.length > 0) return err('invalid_input', { field: given[0], reason: 'a withdrawal changes no value' });
      }

      const id = ctx.ids.next('psh_pay');
      const row: PersonPayRow = {
        ...EMPTY,
        ...(old ?? {}),
        id,
        workspace_id: ctx.workspaceId,
        employee_id: input.employeeId,
        kind,
        origin: 'entry',
        replaces_id: old?.id ?? null,
        withdrawn: input.withdraw === true ? 1 : 0,
        reason,
        created_by: ctx.actor,
        created_at: ctx.clock.now(),
      };
      const warnings: Record<string, unknown>[] = [];
      let extra: Record<string, unknown> = {};

      if (input.withdraw !== true) {
        if (PER_EMPLOYMENT.has(kind)) {
          row.employment = input.employment ?? old?.employment ?? 1;
          if (!Number.isInteger(row.employment) || row.employment < 1 || row.employment > 9) return err('invalid_input', { field: 'employment', reason: '1 to 9' });
          if (old !== undefined && row.employment !== old.employment) return err('invalid_input', { field: 'employment', reason: 'a correction keeps the employment; withdraw the row instead' });
        }
        const refused = fill(ctx, realm, input, row, old, all);
        if (refused !== null) return refused;
        // Read after `fill`: a recurring item brings its own employment.
        const onlyEnds = old !== undefined && given.every((f) => f === 'validTo' || f === 'employment');
        if ((row.employment ?? 1) > 1 && !onlyEnds && getSetting<string>(ctx, 'payroll.multiple_employments') !== 'on') {
          return err('multiple_employments_off', { key: 'payroll.multiple_employments', reason: 'one employment per person' });
        }

        if (DECLARED.has(kind)) {
          const effect = declare(ctx, input, row);
          if (isResult(effect)) return effect;
          warnings.push(...effect.warnings);
          extra = effect.extra;
        } else {
          row.valid_from = input.validFrom ?? old?.valid_from ?? '';
          row.valid_to = input.validTo === undefined ? (old?.valid_to ?? null) : input.validTo;
          const bad = refuseValidity(row.valid_from, row.valid_to);
          if (bad !== null) return bad;
          const others = standingOf(all).filter((r) => r.id !== old?.id);
          // Several answers may hold on one day: any that reaches it answers it.
          const clash = kind === 'bvg_not_insured' ? undefined : overlapIn(others.filter((r) => r.kind === kind && seriesOf(r) === seriesOf(row)), row.valid_from, row.valid_to);
          if (clash !== undefined) return err('person_pay_overlap', { field: 'validFrom', personPayId: clash.id, reason: 'a row already covers this day; end it first, or name it in replaces to correct it' });
          if (kind === 'bvg_not_insured') {
            // While somebody still has to say what the changed dates of the person mean, nobody knows which days are employed.
            const employed = employmentsOfPerson(ctx, input.employeeId);
            if (employed !== null && employedWithin(employed, row.valid_from, row.valid_from).length === 0) return err('invalid_input', { field: 'validFrom', reason: 'a day of employment' });
          }
          if (kind === 'bvg_plan') {
            const last = row.valid_to ?? '9999-12-31';
            const beside = others.filter((r) => r.kind === kind && r.contract_id !== row.contract_id && r.valid_from <= last && (r.valid_to === null || r.valid_to >= row.valid_from) && !notInsured(r.plan!));
            if (beside.length > 0 && !notInsured(row.plan!)) warnings.push({ code: 'bvg_second_contract', personPayIds: beside.map((r) => r.id), reason: 'the person is under another pension fund in this time too: after a change of fund, end the other row with validTo' });
          }
        }
      }
      // Also after a withdrawal: the row before the one taken back runs on.
      if (row.kind === 'basis') {
        const second = secondMonthly([...standingOf(all).filter((r) => r.id !== old?.id), ...(row.withdrawn === 1 ? [] : [row])], row.employment);
        if (second !== undefined) return err('person_pay_overlap', { field: row.withdrawn === 1 ? 'replaces' : 'validFrom', personPayId: second.id, employment: second.employment, reason: 'two monthly bases at the same time' });
      }

      insertRow(ctx, realm, TABLE, row as unknown as Record<string, unknown>);
      audit.record('payroll_person_pay', id, row.withdrawn === 1 ? 'withdraw' : old === undefined ? 'set' : 'correct');
      return ok({
        ...(input.preview === true ? { preview: true } : { personPayId: id }),
        employeeId: input.employeeId,
        kind,
        employment: row.employment,
        itemId: input.preview === true && old === undefined && input.itemId === undefined ? null : row.item_id,
        validFrom: row.valid_from,
        validTo: row.valid_to,
        withdrawn: row.withdrawn === 1,
        ...extra,
        realm: realm.kind,
        ...(warnings.length === 0 ? {} : { warnings }),
      });
    },
    { preview: input.preview === true },
  );
}

const EMPTY: PersonPayRow = Object.freeze({
  id: '', workspace_id: '', employee_id: '', kind: 'basis', employment: null, item_id: null, valid_from: '', valid_to: null, basis: null, direction: null, label: null, wagetype_number: null,
  account_number: null, amount_minor: null, pct: null, days: null, flag: null, plan: null, ground: null, insured_year_minor: null, employee_year_minor: null, employer_year_minor: null, contract_id: null, cost_center_id: null, project_id: null, phase_id: null, declared_on: null,
  deadline_on: null, origin: 'entry', carried_from: null, replaces_id: null, withdrawn: 0, reason: null, created_by: '', created_at: '',
});

/** Put the values of one kind into `row` (a correction keeps what is not given), or answer the refusal. */
function fill(ctx: WorkspaceContext, realm: PayrollRealm, input: PersonPaySetInput, row: PersonPayRow, old: PersonPayRow | undefined, all: readonly PersonPayRow[]): Result | null {
  if (row.kind === 'basis' || row.kind === 'recurring') {
    if (input.amountMinor !== undefined) row.amount_minor = input.amountMinor;
    if (!Number.isInteger(row.amount_minor) || row.amount_minor! <= 0 || row.amount_minor! > MAX_MINOR) return err('invalid_amount', { field: 'amountMinor', reason: 'an amount above zero, in Rappen' });
    if (input.costCenterId !== undefined) row.cost_center_id = input.costCenterId;
    if (input.projectId !== undefined) row.project_id = input.projectId;
    if (input.phaseId !== undefined) row.phase_id = input.phaseId;
  }
  switch (row.kind) {
    case 'basis': {
      const basis = input.basis ?? old?.basis;
      if (basis !== 'monthly' && basis !== 'hourly') return err('invalid_input', { field: 'basis', values: ['monthly', 'hourly'] });
      row.basis = basis;
      row.wagetype_number = input.wagetypeNumber ?? (old !== undefined && old.basis === basis ? old.wagetype_number : DEFAULT_WAGETYPE[basis]);
      const type = usableWagetype(ctx, realm, row.wagetype_number!, 'wagetypeNumber');
      if (isResult(type)) return type;
      if (type.kind !== 'cash') return err('invalid_input', { field: 'wagetypeNumber', reason: 'a pay basis is a cash wage type' });
      break;
    }
    case 'recurring': {
      const series = input.itemId === undefined ? undefined : all.filter((r) => r.kind === 'recurring' && r.item_id === input.itemId);
      if (series !== undefined && series.length === 0) return err('not_found', { field: 'itemId' });
      if (old !== undefined && input.itemId !== undefined && input.itemId !== old.item_id) return err('invalid_input', { field: 'itemId', reason: 'a correction keeps the item' });
      const base = old ?? standingOf(series ?? []).reduce<PersonPayRow | undefined>((b, r) => (b === undefined || r.valid_from >= b.valid_from ? r : b), undefined);
      if (base !== undefined && input.employment !== undefined && input.employment !== base.employment) return err('invalid_input', { field: 'employment', reason: 'an item keeps its employment' });
      if (base !== undefined) row.employment = base.employment;
      row.item_id = old?.item_id ?? input.itemId ?? ctx.ids.next('psh_item');
      const direction = input.direction ?? base?.direction;
      if (direction !== 'addition' && direction !== 'deduction') return err('invalid_input', { field: 'direction', values: ['addition', 'deduction'] });
      if (base !== undefined && direction !== base.direction) return err('invalid_input', { field: 'direction', reason: 'an item keeps its direction; end it and enter a new one' });
      row.direction = direction;
      row.label = input.label === undefined ? (base?.label ?? null) : textOrNull(input.label);
      if (row.label === null || row.label.length > 80) return err('invalid_input', { field: 'label' });
      row.wagetype_number = input.wagetypeNumber === undefined ? (base?.wagetype_number ?? null) : input.wagetypeNumber;
      row.account_number = input.accountNumber === undefined ? (base?.account_number ?? null) : input.accountNumber;
      if (direction === 'addition' && row.wagetype_number === null) return err('invalid_input', { field: 'wagetypeNumber', reason: 'an addition is paid under a wage type' });
      if (row.wagetype_number === null && row.account_number === null) return err('invalid_input', { field: 'accountNumber', reason: 'a deduction names its account or a wage type' });
      if (row.wagetype_number !== null) {
        const type = usableWagetype(ctx, realm, row.wagetype_number, 'wagetypeNumber');
        if (isResult(type)) return type;
      }
      break;
    }
    case 'other_jobs': {
      if (input.pct !== undefined) row.pct = input.pct;
      if (typeof row.pct !== 'string' || !PCT.test(row.pct) || Number(row.pct) > 100) return err('invalid_input', { field: 'pct', reason: 'a percent from 0 to 100' });
      break;
    }
    case 'bvg_not_insured': {
      if (input.ground !== undefined) row.ground = input.ground;
      if (!(NOT_INSURED_GROUNDS as readonly (string | null)[]).includes(row.ground)) return err('invalid_input', { field: 'ground', values: NOT_INSURED_GROUNDS });
      break;
    }
    case 'bvg_plan': {
      if (input.plan !== undefined) row.plan = textOrNull(input.plan);
      if (row.plan === null || row.plan.length > 80) return err('invalid_input', { field: 'plan' });
      if (input.contractId !== undefined) row.contract_id = input.contractId;
      if (row.contract_id !== null && contractOf(insurerRows(realm, ctx.workspaceId), row.contract_id)?.kind !== 'bvg') return err('insurer_unknown', { field: 'contractId', contractId: row.contract_id });
      for (const [field, column] of [['insuredYearMinor', 'insured_year_minor'], ['employeeYearMinor', 'employee_year_minor'], ['employerYearMinor', 'employer_year_minor']] as const) {
        const given = input[field];
        if (given !== undefined) row[column] = given;
        if (row[column] !== null && (!Number.isInteger(row[column]) || row[column]! < 0 || row[column]! > MAX_MINOR)) return err('invalid_amount', { field, reason: 'an amount of a year, in Rappen' });
      }
      if ((row.employee_year_minor === null) !== (row.employer_year_minor === null)) return err('invalid_input', { field: row.employee_year_minor === null ? 'employeeYearMinor' : 'employerYearMinor', reason: 'the contributions of a fund have two sides: enter both, 0 where one pays nothing' });
      if (input.pct !== undefined) row.pct = input.pct;
      if (row.pct !== null && (typeof row.pct !== 'string' || !PCT.test(row.pct) || Number(row.pct) > 100 || Number(row.pct) === 0)) return err('invalid_input', { field: 'pct', reason: 'the level of employment in percent, up to 100' });
      if (notInsured(row.plan) && notified(row)) return err('invalid_input', { field: 'plan', reason: 'plan 0 is not insured: it has no contributions and no insured wage' });
      break;
    }
    default: {
      if (input.value !== undefined && typeof input.value !== 'boolean') return err('invalid_input', { field: 'value' });
      row.flag = (input.value ?? (old === undefined ? true : old.flag === 1)) ? 1 : 0;
    }
  }
  return refuseForeignReferences(ctx, TABLE, row as unknown as Record<string, unknown>, (c) => COLUMN_FIELD[c] ?? c);
}

const PAYMENTS_UNKNOWN: Record<string, unknown> = Object.freeze({ code: 'wage_payments_unknown', reason: 'the book holds no wage payment for this person that decides the date' });

interface Declared {
  readonly warnings: Record<string, unknown>[];
  readonly extra: Record<string, unknown>;
}

/** Give a waiver or a small-wage request its first day from the declaration and the wages paid. */
function declare(ctx: WorkspaceContext, input: PersonPaySetInput, row: PersonPayRow): Declared | Result {
  const today = todayOf(ctx);
  const declaredOn = input.declaredOn ?? today;
  if (typeof declaredOn !== 'string' || !isCalendarDay(declaredOn) || declaredOn > today) return err('invalid_input', { field: 'declaredOn', reason: 'a day up to today' });
  row.declared_on = declaredOn;
  const wages = paidWagesOf(ctx, row.employee_id);
  const lastMonth = wages.map((w) => w.month).sort().pop();

  // A stated payment ADDS to what the book holds, never against it: a wage the book holds wrongly is reversed there.
  if (row.kind === 'small_wage') {
    let paid: readonly PaidWage[] = wages;
    if (input.lastPaidMonth !== undefined) {
      if (typeof input.lastPaidMonth !== 'string' || !MONTH.test(input.lastPaidMonth) || input.lastPaidMonth > today.slice(0, 7)) return err('invalid_input', { field: 'lastPaidMonth', reason: 'a month (YYYY-MM) up to this one' });
      if (lastMonth !== undefined && lastMonth > input.lastPaidMonth) return err('invalid_input', { field: 'lastPaidMonth', lastPaidMonth: lastMonth, reason: 'the book holds a later month as paid' });
      paid = [...wages, { month: input.lastPaidMonth, paidOn: declaredOn }];
    }
    const effect = smallWageEffect(declaredOn, paid);
    row.valid_from = effect.validFrom;
    return { warnings: paid.length === 0 ? [PAYMENTS_UNKNOWN] : [], extra: { declaredOn, paidMonthsFree: effect.paidMonthsFree } };
  }

  const { birthDate, reference } = personAge(ctx, row.employee_id);
  if (reference === null) {
    return err('birth_date_missing', { field: birthDate === null ? 'birthDate' : 'sex', employeeId: row.employee_id, reason: 'the reference age needs the birth date and the sex in the payroll profile' });
  }
  const reading = getSetting<string>(ctx, 'payroll.freibetrag_waiver_deadline') as WaiverDeadline;
  let effect = waiverEffect(declaredOn, reference.date, wages, reading);
  if (input.firstWagePaidOn !== undefined) {
    const day = input.firstWagePaidOn;
    if (typeof day !== 'string' || !isCalendarDay(day) || day.slice(0, 4) !== declaredOn.slice(0, 4)) return err('invalid_input', { field: 'firstWagePaidOn', reason: 'a day of the year of the declaration' });
    if (day < reference.date) return err('invalid_input', { field: 'firstWagePaidOn', referenceDate: reference.date, reason: 'a payment on or after the day the reference age is reached' });
    if (effect.deadlineOn !== null && effect.deadlineOn < day) return err('invalid_input', { field: 'firstWagePaidOn', firstWagePaidOn: effect.deadlineOn, reason: 'the book holds an earlier payment that decides' });
    // The stated payment is the deciding one whichever reading is set.
    effect = waiverEffect(declaredOn, reference.date, [{ month: '9999-12', paidOn: day }], 'first_wage_after_age');
  }
  row.valid_from = effect.validFrom;
  row.deadline_on = effect.deadlineOn;
  const warnings: Record<string, unknown>[] = [];
  if (effect.late) warnings.push({ code: 'waiver_next_year', validFrom: effect.validFrom, deadlineOn: effect.deadlineOn });
  // No payment decided, and the book does not hold the wage of the month before either: it cannot tell.
  else if (effect.deadlineOn === null && declaredOn >= reference.date && (lastMonth === undefined || nextMonthStart(lastMonth) < `${declaredOn.slice(0, 7)}-01`)) warnings.push(PAYMENTS_UNKNOWN);
  return { warnings, extra: { declaredOn, deadlineOn: effect.deadlineOn } };
}
