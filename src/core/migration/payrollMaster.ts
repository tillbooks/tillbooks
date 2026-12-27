/**
 * Owner 02.12.2026, the `payroll_master` class of the Datenübernahme: employees and their Lohnstammdaten
 * from ANY CSV/XLSX (the Q05 bexio import, generalised through G10's column map). NO MONEY MOVES: the class
 * writes master data only, through the owning verbs and nothing else (P3):
 *
 *   - E02 `upsertEmployee`            the person (name, start, end, Pensum, AHV number);
 *   - Q04 `setPayrollProfile`         the Lohnstammdaten (personnel number, birth date, permit, cantons, ...);
 *                                     with the holiday carry-over (D268), so the switch year's balance is right;
 *   - Q02 `payrollPayoutProfileSet`   the salary IBAN.
 *
 * Every verb runs under the ACTOR'S OWN capabilities, so the import can never widen who sees what: without
 * `hr.sensitive` the AHV number and the sensitive profile fields are left out (and named in
 * `sensitiveExcluded`), without `hr.payroll` the salary IBAN is left out (`ibanExcluded`). The erasure and
 * retention seams of those tables (D253: an employee row is a retained HR record linked to its contact)
 * therefore cover every record this class makes; the step's own row trail carries ids, never the values.
 *
 * VALIDATED BEFORE ANY WRITE: the AHV number (for a seat with `hr.sensitive` only; without it the column is left
 * out unread) with its EAN-13 check digit (E02's own `normaliseAhv`, honouring `hr.ahv_check`), the IBAN (for a seat with `hr.payroll` only; without it the column is left out unread) by
 * mod 97, never a QR-IBAN, and Swiss or Liechtenstein only under
 * `migration.payroll_iban_scope` = `ch_li` (the default; `any` admits every valid IBAN). A row in error
 * refuses the whole file under `migration.payroll_error_rows` = `refuse` (the default), or is left out and
 * named under `skip`. Idempotent on rows: a person already in E02 (AHV number, else personnel number for a
 * seat with `hr.manage`, else first name + last name + start date) is skipped; the same AHV number under a different name or start is a
 * conflict the operator resolves (keep existing). §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { err } from '../result.js';
import { upsertEmployee, normaliseAhv, validPct } from '../hr/index.js';
import { setPayrollProfile } from '../payroll/profile.js';
import { payrollPayoutProfileSet } from '../payroll/payout.js';
import { profileField, fieldProblem, SENSITIVE_PROFILE_RIGHT } from '../payroll/profileFields.js';
import { AHV_NUMBER_RIGHT } from '../hr/enums.js';
import { qstCodeCheck } from '../payroll/profile.js';
import { isoDate } from '../payroll/bexioEmployees.js';
import { validateIban } from '../banking/bankAccounts.js';
import { getSetting } from '../settings/settings.js';
import type { ParsedRow } from './adapters/parse.js';
import { normalizeCrudRow, crudFieldForHeader, crudAliasFieldForHeader, type AppliedColumnEntry, type CrudRowResult } from './crudCommit.js';

const rowRef = (index: number): string => `row:${index}`;

/** The Lohnstammdaten fields a payroll master file may carry (Q04 field keys). */
const PROFILE_KEYS = ['personnelNumber', 'birthDate', 'sex', 'nationality', 'permit', 'civilStatus', 'residenceCanton', 'workCanton', 'weeklyHours', 'holidayWeeks', 'holidayCarryoverDays'] as const;

export interface PayrollRefusal {
  readonly ref: string;
  readonly reason: string;
  readonly field?: string;
  readonly detail?: unknown;
}

export interface PayrollPlanned {
  readonly ref: string;
  readonly outcome: 'create' | 'skip' | 'conflict';
  readonly reason?: string;
  readonly existingId?: string;
  readonly employee: {
    firstName: string;
    lastName: string;
    startsOn: string;
    endsOn: string | null;
    employmentPct: number;
    ahvNr: string | null;
  };
  readonly profile: Record<string, unknown>;
  readonly iban: string | null;
  readonly sensitiveExcluded: readonly string[];
  readonly ibanExcluded: boolean;
}

export interface PayrollClassified {
  readonly rows: readonly PayrollPlanned[];
  readonly refusals: readonly PayrollRefusal[];
}

const holds = (ctx: WorkspaceContext, capability: string): boolean => ctx.capabilities.assert(capability).ok;

const SEX: Readonly<Record<string, 'f' | 'm'>> = {
  f: 'f', w: 'f', weiblich: 'f', frau: 'f', female: 'f', féminin: 'f', feminin: 'f', donna: 'f',
  m: 'm', männlich: 'm', maennlich: 'm', mann: 'm', male: 'm', masculin: 'm', uomo: 'm', h: 'm', homme: 'm',
};

const CIVIL: Readonly<Record<string, string>> = {
  ledig: 'ledig', single: 'ledig', célibataire: 'ledig', celibe: 'ledig', nubile: 'ledig',
  verheiratet: 'verheiratet', married: 'verheiratet', marié: 'verheiratet', mariée: 'verheiratet', sposato: 'verheiratet', sposata: 'verheiratet',
  eingetragen: 'eingetragen', 'eingetragene partnerschaft': 'eingetragen', 'registered partnership': 'eingetragen',
  geschieden: 'geschieden', divorced: 'geschieden', divorcé: 'geschieden', divorcée: 'geschieden', divorziato: 'geschieden', divorziata: 'geschieden',
  getrennt: 'getrennt', separated: 'getrennt', séparé: 'getrennt', séparée: 'getrennt',
  verwitwet: 'verwitwet', widowed: 'verwitwet', veuf: 'verwitwet', veuve: 'verwitwet', vedovo: 'verwitwet', vedova: 'verwitwet',
  aufgelöst: 'dissolved', dissolved: 'dissolved',
};

/** Read one profile value from its source text into the Q04 shape; `undefined` = unreadable. */
function profileValue(key: (typeof PROFILE_KEYS)[number], text: string): unknown {
  const s = text.trim();
  switch (key) {
    case 'birthDate':
      return isoDate(s) ?? undefined;
    case 'sex':
      return SEX[s.toLowerCase()];
    case 'civilStatus':
      return CIVIL[s.toLowerCase()];
    case 'nationality':
    case 'residenceCanton':
    case 'workCanton':
      return s.toUpperCase();
    case 'permit': {
      const p = s.replace(/^(ausweis|permis|permesso|bewilligung)\s+/i, '');
      return p.toLowerCase() === 'ci' ? 'Ci' : p.toUpperCase();
    }
    case 'weeklyHours': {
      const n = Number(s.replace(',', '.'));
      return Number.isFinite(n) ? n : undefined;
    }
    case 'holidayWeeks': {
      const n = Number(s);
      return Number.isInteger(n) ? n : undefined;
    }
    // D268: the holiday days brought along (half days, may be negative: days taken in advance). Q04 validates.
    case 'holidayCarryoverDays': {
      // A plain decimal only: `Number()` alone would read `0x10` as 16 and `1e1` as 10.
      return /^[+-]?\d+([.,]\d+)?$/.test(s) ? Number(s.replace(',', '.')) : undefined;
    }
    default:
      return s;
  }
}

/**
 * A job share as a file writes it: percent («80», «62,5 %») or a part of one («0.625»), at most two decimals of a percent. A percent sign always
 * means percent. Without one, 1.25 could be 125 percent: refused, like everything else outside 1 to 100.
 */
function parsePct(text: string): number | null {
  const s = text.replace('%', '').replace(',', '.').trim();
  const n = s === '' ? NaN : Number(s);
  const part = !text.includes('%') && s.includes('.') && n < 2;
  if (part && n > 1) return null;
  // Only what the multiplication adds is rounded away.
  const pct = part ? Math.round(n * 1e8) / 1e6 : n;
  return validPct(pct) ? pct : null;
}

interface ExistingEmployee {
  id: string;
  first_name: string;
  last_name: string;
  starts_on: string;
}

function findEmployee(ctx: WorkspaceContext, ahv: string | null, personnelNumber: string | null, firstName: string, lastName: string, startsOn: string): { row: ExistingEmployee; by: 'ahv' | 'personnel' | 'name' } | undefined {
  if (ahv !== null) {
    const row = ctx.store.db
      .prepare('SELECT id, first_name, last_name, starts_on FROM employee WHERE workspace_id = ? AND ahv_nr = ? ORDER BY id LIMIT 1')
      .get(ctx.workspaceId, ahv) as ExistingEmployee | undefined;
    if (row !== undefined) return { row, by: 'ahv' };
  }
  if (personnelNumber !== null) {
    const row = ctx.store.db
      .prepare(
        `SELECT e.id, e.first_name, e.last_name, e.starts_on FROM employee e
          WHERE e.workspace_id = ? AND EXISTS (SELECT 1 FROM payroll_profile p WHERE p.workspace_id = e.workspace_id
                                                 AND p.employee_id = e.id AND p.personnel_number = ?)
          ORDER BY e.id LIMIT 1`,
      )
      .get(ctx.workspaceId, personnelNumber) as ExistingEmployee | undefined;
    if (row !== undefined) return { row, by: 'personnel' };
  }
  const row = ctx.store.db
    .prepare('SELECT id, first_name, last_name, starts_on FROM employee WHERE workspace_id = ? AND lower(first_name) = lower(?) AND lower(last_name) = lower(?) AND starts_on = ? ORDER BY id LIMIT 1')
    .get(ctx.workspaceId, firstName, lastName, startsOn) as ExistingEmployee | undefined;
  return row === undefined ? undefined : { row, by: 'name' };
}

/** Classify every row of a payroll master step (preview, trial load, check and commit all read this). */
export function classifyPayrollRows(ctx: WorkspaceContext, rows: readonly ParsedRow[], appliedMap: readonly AppliedColumnEntry[]): PayrollClassified {
  const planned: PayrollPlanned[] = [];
  const refusals: PayrollRefusal[] = [];
  // No E02 lookup without hr.read (the existence oracle): the whole class is one refusal, nothing matched.
  const denied = payrollClassAccess(ctx, 'read');
  if (denied !== null) return { rows: [], refusals: [{ ref: 'class', reason: 'forbidden', field: 'hr.read' }] };
  const map = effectivePayrollMap(ctx, appliedMap);
  const sensitive = holds(ctx, 'hr.sensitive');
  const payroll = holds(ctx, 'hr.payroll');
  // Critic S1: Q04 hides another employee's profile from a seat without hr.manage, so the personnel number
  // (a profile field) is matched only for a seat that may read it; otherwise its row classifies exactly as
  // a fresh row would (name and start date), and nothing tells whether that number exists.
  const manage = holds(ctx, 'hr.manage');
  const ahvCheck = getSetting<string>(ctx, 'hr.ahv_check') !== 'off';
  const ibanScope = getSetting<string>(ctx, 'migration.payroll_iban_scope') === 'any' ? 'any' : 'ch_li';
  const seen = new Set<string>();

  rows.forEach((raw, index) => {
    const ref = rowRef(index);
    const n = normalizeCrudRow('payroll_master', raw, map);
    const problems: PayrollRefusal[] = [];
    const refuse = (reason: string, field?: string, detail?: unknown): void => {
      problems.push({ ref, reason, ...(field !== undefined ? { field } : {}), ...(detail !== undefined ? { detail } : {}) });
    };

    const firstName = (n.firstName ?? '').trim();
    const lastName = (n.lastName ?? '').trim();
    if (firstName === '') refuse('missing_name', 'firstName');
    if (lastName === '') refuse('missing_name', 'lastName');
    const startsOn = n.startsOn !== undefined ? isoDate(n.startsOn) : null;
    if (startsOn === null) refuse('invalid_date', 'startsOn', n.startsOn ?? 'missing');
    let endsOn: string | null = null;
    if (n.endsOn !== undefined && n.endsOn.trim() !== '') {
      endsOn = isoDate(n.endsOn);
      if (endsOn === null) refuse('invalid_date', 'endsOn', n.endsOn);
      else if (startsOn !== null && endsOn < startsOn) refuse('invalid_dates', 'endsOn');
    }
    const pct = parsePct(n.employmentPct ?? '');
    if (pct === null) refuse('invalid_pct', 'employmentPct', n.employmentPct ?? 'missing');

    // The AHV number: E02's own check digit; never echoed into a refusal (the value stays in the file).
    // Like the IBAN (critic S3), a seat without hr.sensitive never has it validated: it is left out (the
    // sample masks it), and a refusal about its check digit would tell that seat something about it.
    const excluded: string[] = [];
    let ahvNr: string | null = null;
    const ahvText = (n.ahvNr ?? '').trim();
    if (ahvText !== '' && !sensitive) excluded.push('ahvNr');
    else if (ahvText !== '') {
      const checked = normaliseAhv(ahvText);
      if (checked === null && ahvCheck) refuse('invalid_ahv', 'ahvNr');
      else ahvNr = checked ?? ahvText;
    }

    // The salary IBAN: mod 97, never a QR-IBAN, Swiss or Liechtenstein unless the setting says any.
    // Critic S3: a seat without hr.payroll never has the IBAN validated. It is left out (the sample masks
    // it), and an error or a refusal about it would tell that seat its country or its shape.
    let iban: string | null = null;
    let ibanExcluded = false;
    const ibanText = (n.iban ?? '').trim();
    if (ibanText !== '' && !payroll) ibanExcluded = true;
    else if (ibanText !== '') {
      const v = validateIban(ibanText);
      if (!v.ok) refuse('invalid_iban', 'iban');
      else {
        const shaped = v as unknown as { iban: string; isQrIban: boolean };
        if (shaped.isQrIban) refuse('qr_iban_not_for_salary', 'iban');
        else if (ibanScope === 'ch_li' && !/^(CH|LI)/.test(shaped.iban)) refuse('iban_not_ch_li', 'iban', { country: shaped.iban.slice(0, 2), setting: 'migration.payroll_iban_scope' });
        else iban = shaped.iban;
      }
    }

    // The Lohnstammdaten: Q04's own field rules decide; a sensitive field without hr.sensitive is left out.
    const profile: Record<string, unknown> = {};
    for (const key of PROFILE_KEYS) {
      const text = n[key];
      if (text === undefined || text.trim() === '') continue;
      const def = profileField(key);
      if (def === undefined) continue;
      if (def.sensitive && !sensitive) {
        excluded.push(key);
        continue;
      }
      const value = profileValue(key, text);
      const problem = value === undefined ? { reason: 'unreadable' } : fieldProblem(def, value, () => false, qstCodeCheck(ctx));
      if (problem !== null) {
        refuse('invalid_field', key, key === 'birthDate' ? undefined : problem);
        continue;
      }
      profile[key] = value;
    }

    if (problems.length > 0) {
      refusals.push(...problems);
      return;
    }
    const personnelNumber = typeof profile.personnelNumber === 'string' ? profile.personnelNumber : null;
    const matchKey = ahvNr ?? (personnelNumber !== null ? `pn:${personnelNumber}` : `nm:${firstName.toLowerCase()}|${lastName.toLowerCase()}|${startsOn as string}`);
    if (seen.has(matchKey)) {
      refusals.push({ ref, reason: 'duplicate_in_file', field: ahvNr !== null ? 'ahvNr' : personnelNumber !== null ? 'personnelNumber' : 'lastName' });
      return;
    }
    seen.add(matchKey);

    const base = {
      ref,
      employee: { firstName, lastName, startsOn: startsOn as string, endsOn, employmentPct: pct as number, ahvNr },
      profile,
      iban,
      sensitiveExcluded: excluded,
      ibanExcluded,
    };
    const hit = findEmployee(ctx, ahvNr, manage ? personnelNumber : null, firstName, lastName, startsOn as string);
    if (hit === undefined) {
      planned.push({ ...base, outcome: 'create' });
      return;
    }
    const same =
      hit.row.first_name.toLowerCase() === firstName.toLowerCase() &&
      hit.row.last_name.toLowerCase() === lastName.toLowerCase() &&
      hit.row.starts_on === startsOn;
    planned.push({ ...base, outcome: same ? 'skip' : 'conflict', reason: same ? 'already_migrated' : 'employee_differs', existingId: hit.row.id });
  });
  return { rows: planned, refusals };
}

/** Whether the actor may see a payroll_master field: AHV and Q04-sensitive need hr.sensitive, the IBAN hr.payroll. */
function readingPermitted(ctx: WorkspaceContext): (field: string) => boolean {
  // The rights are the ones the personnel field table reads (`agent/personnelNeeds.ts`, critic v2-r1 F4): one source.
  const ahv = holds(ctx, AHV_NUMBER_RIGHT);
  const sensitive = holds(ctx, SENSITIVE_PROFILE_RIGHT);
  const payroll = holds(ctx, 'hr.payroll');
  return (field) => {
    if (field === 'ahvNr') return ahv;
    if (field === 'iban') return payroll;
    if (profileField(field)?.sensitive === true) return sensitive;
    return true;
  };
}

/**
 * The column map as this actor may apply it: an entry whose target this class does not read is dropped,
 * and so is an entry that would read a PROTECTED column (one the alias table reads as the AHV number, the
 * IBAN or a sensitive field the actor may not see) into another field. Otherwise a map pointing the AHV
 * column at `lastName` would carry the number into a record readable without `hr.sensitive`.
 */
export function effectivePayrollMap(ctx: WorkspaceContext, map: readonly AppliedColumnEntry[]): AppliedColumnEntry[] {
  const permitted = readingPermitted(ctx);
  return map.filter((e) => {
    if (e.target === null || e.target === undefined || e.target === '') return false;
    if (crudFieldForHeader('payroll_master', e.source, [e]) === undefined) return false;
    const aliased = crudAliasFieldForHeader('payroll_master', e.source);
    return aliased === undefined || aliased === e.target || permitted(aliased);
  });
}

/** The mask a hidden preview cell shows. */
export const PAYROLL_MASK = '***';

/**
 * The preview's sample, built from the actor's capabilities, column by column (never by matching values):
 *   - a column no field reads is masked (an unrecognised column is never shown as if harmless);
 *   - the AHV number and every field Q04 marks sensitive are masked without `hr.sensitive`;
 *   - the salary IBAN is masked without `hr.payroll`.
 * Callers have already required `hr.read` (`payrollClassAccess`); without it there is no sample at all.
 */
export function redactPayrollSample(ctx: WorkspaceContext, rows: readonly ParsedRow[], map: readonly AppliedColumnEntry[]): ParsedRow[] {
  if (!holds(ctx, 'hr.read')) return [];
  const permitted = readingPermitted(ctx);
  // DENY BY ANY READING: a column shows only when EVERY way the class could read it is one the actor
  // may see. The map's reading and the alias table's reading are both judged, so pointing the AHV
  // column at a harmless field (or at a target no field knows) never unmasks it.
  const visible = (header: string): boolean => {
    const mapped = crudFieldForHeader('payroll_master', header, map);
    if (mapped === undefined) return false;
    const aliased = crudAliasFieldForHeader('payroll_master', header);
    return permitted(mapped) && (aliased === undefined || permitted(aliased));
  };
  return rows.map((raw) => {
    const out: Record<string, string> = {};
    for (const [header, value] of Object.entries(raw)) out[header] = value === '' || visible(header) ? value : PAYROLL_MASK;
    return out as ParsedRow;
  });
}

/**
 * The A24 gate of the class, checked BEFORE any employee is looked up: matching a row against E02 tells
 * whether a person with that AHV number, personnel number or name exists, so it needs `hr.read`; a commit
 * writes E02 / Q04 records, so it also needs `hr.manage`. Without them the whole class is refused, and no
 * employee id reaches the caller. Returns the refusal, or `null` when the actor may go on.
 */
export function payrollClassAccess(ctx: WorkspaceContext, need: 'read' | 'commit'): Result | null {
  const required = need === 'read' ? (['hr.read'] as const) : (['hr.read', 'hr.manage'] as const);
  for (const capability of required) {
    if (!holds(ctx, capability)) return err('forbidden', { dataClass: 'payroll_master', capability });
  }
  return null;
}

/**
 * How a step reads its source files back from E00 (critic S2). A `payroll_master` source reads back only
 * under every personnel right (`fileContentRefusal`); this class's own reader has already required
 * `hr.read` and masks by column, so for it (and only while the actor holds `hr.read`) E00 leaves that gate
 * to the class. Every other class, and every other caller, meets E00's gate unchanged.
 */
export function sourceReadContext(ctx: WorkspaceContext, dataClass: string): { payrollMasterStep?: boolean } {
  return dataClass === 'payroll_master' && payrollClassAccess(ctx, 'read') === null ? { payrollMasterStep: true } : {};
}

/** Carries one row's refusal out of its savepoint, rolling that row back. */
class RowAbort {
  constructor(readonly result: Result) {}
}

/**
 * Commit a payroll master step through E02 / Q04 / Q02, under the actor's own capabilities. Returns the
 * per-row outcomes, or a whole-batch refusal (`rows_refused`) when a row is in error and the setting says
 * refuse. Each row is its own savepoint: a verb refusing mid-row takes back that row's earlier writes.
 */
export function commitPayrollRows(
  ctx: WorkspaceContext,
  classified: PayrollClassified,
  stepId: string,
  commitKey: string,
): Result & { results?: CrudRowResult[]; sensitiveExcluded?: Record<string, readonly string[]>; ibanExcluded?: string[] } {
  const denied = payrollClassAccess(ctx, 'commit');
  if (denied !== null) return denied;
  const mode = getSetting<string>(ctx, 'migration.payroll_error_rows') === 'skip' ? 'skip' : 'refuse';
  if (classified.refusals.length > 0 && mode === 'refuse') {
    return err('rows_refused', {
      dataClass: 'payroll_master',
      refusals: classified.refusals,
      setting: 'migration.payroll_error_rows',
      reason: 'no person was taken over: fix the named rows and retry, or set migration.payroll_error_rows to skip',
    });
  }
  const targetKind = 'employee';
  const results: CrudRowResult[] = [];
  const sensitiveExcluded: Record<string, readonly string[]> = {};
  const ibanExcluded: string[] = [];
  const failedRefs = new Set<string>();
  for (const r of classified.refusals) {
    if (failedRefs.has(r.ref)) continue;
    failedRefs.add(r.ref);
    results.push({ ref: r.ref, outcome: 'failed', targetKind, reason: r.field !== undefined ? `${r.reason}:${r.field}` : r.reason });
  }
  const writeRow = (p: PayrollPlanned, key: string): string => {
    const made = upsertEmployee(ctx, {
      employee: {
        firstName: p.employee.firstName,
        lastName: p.employee.lastName,
        startsOn: p.employee.startsOn,
        endsOn: p.employee.endsOn,
        employmentPct: p.employee.employmentPct,
        ...(p.employee.ahvNr !== null ? { ahvNr: p.employee.ahvNr } : {}),
      },
      idempotencyKey: `${key}:employee`,
    });
    if (!made.ok) throw new RowAbort(made);
    const id = (made as unknown as { employeeId: string }).employeeId;
    if (Object.keys(p.profile).length > 0) {
      const prof = setPayrollProfile(ctx, { employeeId: id, profile: p.profile, idempotencyKey: `${key}:profile` });
      if (!prof.ok) throw new RowAbort(prof);
    }
    if (p.iban !== null) {
      const pay = payrollPayoutProfileSet(ctx, { employeeId: id, iban: p.iban, reason: 'Datenübernahme', idempotencyKey: `${key}:payout` });
      if (!pay.ok) throw new RowAbort(pay);
    }
    return id;
  };
  try {
    // One outer savepoint for the batch (refuse mode takes EVERY row back), one inner per row (skip mode
    // takes back only the row a verb refused mid-way).
    ctx.store.tx(() => {
      for (const p of classified.rows) {
        if (p.sensitiveExcluded.length > 0) sensitiveExcluded[p.ref] = p.sensitiveExcluded;
        if (p.ibanExcluded) ibanExcluded.push(p.ref);
        if (p.outcome !== 'create') {
          results.push({ ref: p.ref, outcome: 'skipped', targetKind, ...(p.existingId !== undefined ? { targetId: p.existingId } : {}), reason: p.reason ?? 'kept_existing' });
          continue;
        }
        const key = `migstep:${stepId}:${commitKey}:${p.ref}`;
        try {
          const employeeId = ctx.store.tx(() => writeRow(p, key));
          results.push({ ref: p.ref, outcome: 'created', targetKind, targetId: employeeId });
        } catch (e) {
          if (!(e instanceof RowAbort)) throw e;
          const reason = String((e.result as { error?: unknown }).error ?? 'create_failed');
          if (mode === 'refuse') {
            throw new RowAbort(err('rows_refused', { dataClass: 'payroll_master', refusals: [{ ref: p.ref, reason }], setting: 'migration.payroll_error_rows' }));
          }
          results.push({ ref: p.ref, outcome: 'failed', targetKind, reason });
        }
      }
    });
  } catch (e) {
    if (e instanceof RowAbort) return e.result;
    throw e;
  }
  return { ok: true as const, results, sensitiveExcluded, ibanExcluded };
}
