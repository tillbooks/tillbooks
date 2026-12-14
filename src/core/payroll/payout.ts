/**
 * Q02, Nettolöhne auszahlen: the payout profile (lo-emp-iban, lo-pay-split, lo-pay-garnish), the net-pay run
 * (lo-imp-netpay, lo-use-netpay, lo-use-net-clearing, lo-pay-date) and the salary advance (lo-pay-advance).
 *
 * ONE DOOR EACH (P3). The ledger effect goes through A02 (`postEntryInternalChecked`, scopes
 * `payroll_net_pay_internal` / `payroll_advance_post_internal`); the payment file is rendered by A18's own
 * `buildPain001Xml` and checked by A18's `validatePain001`. Q02 writes no XML and no journal line of its own.
 *
 * P8: both money verbs answer a PREVIEW without `confirm:true` and write nothing, without consuming the key.
 *
 * THE SUM RULE. The file total equals the net-pay list total minus the advance offsets the preview shows,
 * and nothing else: a split and a garnishment only re-route a person's amount. The engine asserts it twice
 * (on the computed transfers and on the rendered file's CtrlSum), and the table CHECK holds it a third time.
 *
 * §H-TENANT: every read names `workspace_id`. §H-AUDIT: every Q02 row is append-only by trigger
 * (`./payoutSchema.ts`). A run is taken back by `reverse_entry` on its entry; the run then reads `reversed`
 * and its month is free again (the A34 chain rule, derived from the ledger, never a row update).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { validateIban, getBankAccount } from '../banking/bankAccounts.js';
import { buildPain001Xml, validatePain001 } from '../banking/pain001.js';
import { isBankingDay } from '../banking/bankingCalendar.js';
import type { FrozenBatch } from '../banking/pain001.js';
import { compactReference, mintFrozenReference, isBlankName } from '../banking/pain001Refs.js';
import { postEntryInternalChecked } from '../ledger/innerPosting.js';
import { getSetting } from '../settings/settings.js';
import { settingDef } from '../settings/registry.js';
import { uploadFile, linkFile, getFileContent, setFileRetention, storedFileRow } from '../files/index.js';
import { getCompanyProfile } from '../setup/companyProfile.js';
import { applySavedView } from '../customization/views.js';
import { reimburseClaim } from '../hr/claims.js';
import { plannedOffsetAfter } from '../hr/advances.js';
import type { ClaimReimburseInput } from '../hr/claims.js';
import { postingChain } from '../assets/reversal.js';

/** The entity kind a run's files (the pain.001 and the net-pay list) are linked under (E00, OP3). */
export const NET_PAY_RUN_ENTITY_KIND = 'payroll_net_pay_run';
/** The entity kind an advance's pain.001 is linked under. */
export const ADVANCE_ENTITY_KIND = 'payroll_advance';
/** `journal_entry.source` of a net-pay run and an advance: TILL's own posting, reversible by `reverse_entry`. */
export const NET_PAY_SOURCE = 'manual';
export const IBAN_CHECK_MODES = ['refuse', 'warn'] as const;
export type IbanCheckMode = (typeof IBAN_CHECK_MODES)[number];

export class PayoutAbort {
  constructor(public readonly result: Result) {}
}

export function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof PayoutAbort) return e.result;
    throw e;
  }
}

export function requirePayroll(ctx: WorkspaceContext): Result | null {
  const held = ctx.capabilities.assert('hr.payroll');
  return held.ok ? null : held;
}

function key(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// --- Employees and profiles ------------------------------------------------------------------------

export interface EmployeeRow {
  id: string;
  first_name: string;
  last_name: string;
}

export function readEmployee(ctx: WorkspaceContext, employeeId: unknown): EmployeeRow | undefined {
  if (typeof employeeId !== 'string' || employeeId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT id, first_name, last_name FROM employee WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, employeeId) as EmployeeRow | undefined;
}

function employeeName(e: EmployeeRow): string {
  return `${e.first_name} ${e.last_name}`.trim();
}

export interface ProfileRow {
  id: string;
  employee_id: string;
  version: number;
  iban: string;
  personnel_ref: string | null;
  split_iban: string | null;
  split_share_bp: number | null;
  garnish_payee_name: string | null;
  garnish_iban: string | null;
  garnish_amount_minor: number | null;
  garnish_share_bp: number | null;
  garnish_reference: string | null;
  reason: string | null;
  actor: string;
  created_at: string;
}

/** The current profile: the newest version (§H-TENANT). */
export function currentProfile(ctx: WorkspaceContext, employeeId: string): ProfileRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM payroll_payout_profiles WHERE workspace_id = ? AND employee_id = ? ORDER BY version DESC LIMIT 1')
    .get(ctx.workspaceId, employeeId) as ProfileRow | undefined;
}

/** The employee whose CURRENT profile carries this personnel reference, or undefined. */
function employeeByPersonnelRef(ctx: WorkspaceContext, ref: string): string | undefined {
  const rows = ctx.store.db
    .prepare('SELECT DISTINCT employee_id FROM payroll_payout_profiles WHERE workspace_id = ? AND personnel_ref = ?')
    .all(ctx.workspaceId, ref) as { employee_id: string }[];
  for (const r of rows) {
    if (currentProfile(ctx, r.employee_id)?.personnel_ref === ref) return r.employee_id;
  }
  return undefined;
}

function profileView(p: ProfileRow): Record<string, unknown> {
  return {
    profileId: p.id,
    employeeId: p.employee_id,
    version: p.version,
    iban: p.iban,
    personnelRef: p.personnel_ref,
    split: p.split_iban === null ? null : { iban: p.split_iban, shareBp: p.split_share_bp },
    garnishment:
      p.garnish_iban === null
        ? null
        : {
            payeeName: p.garnish_payee_name,
            iban: p.garnish_iban,
            amountMinor: p.garnish_amount_minor,
            shareBp: p.garnish_share_bp,
            reference: p.garnish_reference,
          },
    reason: p.reason,
    actor: p.actor,
    createdAt: p.created_at,
  };
}

/** A salary IBAN: mod-97 valid (A19's `validateIban`) and never a QR-IBAN (a credit-only account, SIX). */
function salaryIban(value: unknown, field: string): { iban: string } | Result {
  const checked = validateIban(value);
  if (!checked.ok) return err('invalid_iban', { field, reason: (checked as { reason?: string }).reason ?? 'check_digits_or_structure' });
  if ((checked as { isQrIban?: boolean }).isQrIban === true) {
    return err('qr_iban_not_for_salary', { field, reason: 'a QR-IBAN only receives QR-bill payments; a salary goes to an ordinary IBAN' });
  }
  return { iban: (checked as unknown as { iban: string }).iban };
}

export interface GarnishmentInput {
  payeeName: string;
  iban: string;
  amountMinor?: number;
  shareBp?: number;
  reference?: string;
}

export interface PayoutProfileSetInput {
  employeeId: string;
  iban: string;
  personnelRef?: string;
  splitIban?: string;
  splitShareBp?: number;
  garnishment?: GarnishmentInput | null;
  reason?: string;
  idempotencyKey: string;
}

/**
 * Record where a person's net pay goes, as a NEW VERSION of the profile (append-only; the newest is current).
 * Every version is an audit row; a version that changes the garnishment writes a second audit row of its own
 * kind (`payroll_garnishment`), so a Lohnpfändung change is findable in the trail by itself.
 */
export function payrollPayoutProfileSet(ctx: WorkspaceContext, input: PayoutProfileSetInput): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  const idem = key(input.idempotencyKey);
  if (idem === null) return err('invalid_input', { field: 'idempotencyKey' });
  const employee = readEmployee(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { field: 'employeeId', employeeId: input.employeeId ?? null });

  const scopedKey = JSON.stringify(['payroll_payout_profile_set', employee.id, idem]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'payroll_payout_profile_set');
  if (replayed !== undefined) return replayed;

  const main = salaryIban(input.iban, 'iban');
  if ('ok' in main) return main;

  let splitIban: string | null = null;
  let splitShareBp: number | null = null;
  if (input.splitIban !== undefined || input.splitShareBp !== undefined) {
    const split = salaryIban(input.splitIban, 'splitIban');
    if ('ok' in split) return split;
    if (!Number.isInteger(input.splitShareBp) || (input.splitShareBp as number) < 1 || (input.splitShareBp as number) > 9999) {
      return err('invalid_input', { field: 'splitShareBp', reason: 'the share of the second account in basis points, 1 to 9999' });
    }
    if (split.iban === main.iban) return err('invalid_input', { field: 'splitIban', reason: 'the second account is the main account' });
    splitIban = split.iban;
    splitShareBp = input.splitShareBp as number;
  }

  let garnish: { payee: string; iban: string; amount: number | null; share: number | null; reference: string | null } | null = null;
  if (input.garnishment !== undefined && input.garnishment !== null) {
    const g = input.garnishment;
    if (typeof g !== 'object') return err('invalid_input', { field: 'garnishment' });
    if (typeof g.payeeName !== 'string' || isBlankName(g.payeeName) || g.payeeName.length > 70) {
      return err('invalid_input', { field: 'garnishment.payeeName', reason: 'the Betreibungsamt as named on the order, at most 70 characters' });
    }
    const payee = validateIban(g.iban);
    if (!payee.ok) return err('invalid_iban', { field: 'garnishment.iban' });
    if ((payee as { isQrIban?: boolean }).isQrIban === true) {
      return err('qr_iban_not_for_salary', { field: 'garnishment.iban', reason: 'the seized part is paid by ordinary transfer; a QR-IBAN needs a QR reference' });
    }
    const hasAmount = g.amountMinor !== undefined;
    const hasShare = g.shareBp !== undefined;
    if (hasAmount === hasShare) return err('invalid_input', { field: 'garnishment', reason: 'give exactly one of amountMinor or shareBp' });
    if (hasAmount && (!Number.isInteger(g.amountMinor) || (g.amountMinor as number) <= 0)) {
      return err('invalid_input', { field: 'garnishment.amountMinor' });
    }
    if (hasShare && (!Number.isInteger(g.shareBp) || (g.shareBp as number) < 1 || (g.shareBp as number) > 10000)) {
      return err('invalid_input', { field: 'garnishment.shareBp' });
    }
    if (g.reference !== undefined && (typeof g.reference !== 'string' || g.reference.length > 140)) {
      return err('invalid_input', { field: 'garnishment.reference', reason: 'at most 140 characters (the remittance text)' });
    }
    garnish = {
      payee: g.payeeName.trim(),
      iban: (payee as unknown as { iban: string }).iban,
      amount: hasAmount ? (g.amountMinor as number) : null,
      share: hasShare ? (g.shareBp as number) : null,
      reference: g.reference?.trim() || null,
    };
  }

  const personnelRef = typeof input.personnelRef === 'string' && input.personnelRef.trim() !== '' ? input.personnelRef.trim() : null;
  if (personnelRef !== null) {
    if (personnelRef.length > 35) return err('invalid_input', { field: 'personnelRef', reason: 'at most 35 characters' });
    const holder = employeeByPersonnelRef(ctx, personnelRef);
    if (holder !== undefined && holder !== employee.id) return err('personnel_ref_taken', { personnelRef, employeeId: holder });
  }
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim().slice(0, 500) : null;

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_payout_profile_set', () => {
    const previous = currentProfile(ctx, employee.id);
    const id = ctx.ids.next('ppp');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_payout_profiles
           (id, workspace_id, employee_id, version, iban, personnel_ref, split_iban, split_share_bp, garnish_payee_name,
            garnish_iban, garnish_amount_minor, garnish_share_bp, garnish_reference, reason, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, ctx.workspaceId, employee.id, (previous?.version ?? 0) + 1, main.iban, personnelRef, splitIban, splitShareBp,
        garnish?.payee ?? null, garnish?.iban ?? null, garnish?.amount ?? null, garnish?.share ?? null, garnish?.reference ?? null,
        reason, ctx.actor, at,
      );
    ctx.audit.record({ entityKind: 'payroll_payout_profile', entityId: id, action: previous === undefined ? 'create' : 'update', actor: ctx.actor, at });
    const garnishBefore = previous === undefined ? null : JSON.stringify(profileView(previous).garnishment);
    const garnishNow = JSON.stringify(profileView(currentProfile(ctx, employee.id) as ProfileRow).garnishment);
    if ((garnishBefore ?? 'null') !== garnishNow) {
      ctx.audit.record({ entityKind: 'payroll_garnishment', entityId: id, action: garnish === null ? 'end' : 'set', actor: ctx.actor, at });
    }
    return ok({ profile: profileView(currentProfile(ctx, employee.id) as ProfileRow) });
  });
}

/** The current payout profile and every earlier version, newest first. `profile: null` when none stands. */
export function payrollPayoutProfileGet(ctx: WorkspaceContext, input: { employeeId: string }): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  const employee = readEmployee(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { field: 'employeeId', employeeId: input.employeeId ?? null });
  const rows = ctx.store.db
    .prepare('SELECT * FROM payroll_payout_profiles WHERE workspace_id = ? AND employee_id = ? ORDER BY version DESC')
    .all(ctx.workspaceId, employee.id) as ProfileRow[];
  return ok({
    employeeId: employee.id,
    employeeName: employeeName(employee),
    profile: rows[0] === undefined ? null : profileView(rows[0]),
    history: rows.slice(1).map(profileView),
  });
}

// --- Shared money helpers --------------------------------------------------------------------------

/** One share of an amount in basis points, rounded once, half up (Pattern P2: integer arithmetic only). */
export function shareOf(amountMinor: number, shareBp: number): number {
  return Math.floor((amountMinor * shareBp + 5000) / 10000);
}

/** The account id for a number, or a refusal naming the setting that chose it. */
function accountByNumber(ctx: WorkspaceContext, number: string, setting: string): string | Result {
  const row = ctx.store.db
    .prepare('SELECT id, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string; archived: number } | undefined;
  if (row === undefined || row.archived === 1) {
    return err('account_not_found', { accountNumber: number, setting, hint: `create account ${number} in the chart, or change ${setting}` });
  }
  return row.id;
}

interface DebitAccount {
  bankAccountId: string;
  ledgerAccountId: string;
  iban: string;
  currency: string;
}

/** The debit account a payroll file pays from: a live, plain-IBAN CHF account of A19. */
function debitAccount(ctx: WorkspaceContext, bankAccountId: unknown): DebitAccount | Result {
  if (typeof bankAccountId !== 'string' || bankAccountId.length === 0) return err('invalid_input', { field: 'bankAccountId' });
  const got = getBankAccount(ctx, { bankAccountId });
  if (!got.ok) return err('needs_bank_account', { reason: 'unknown' });
  const view = (got as unknown as { bankAccount: Record<string, unknown> }).bankAccount;
  if (view.archived === true) return err('needs_bank_account', { reason: 'archived' });
  if (view.receiveOnly === true) return err('needs_bank_account', { reason: 'receive_only_qr_iban' });
  if (view.currency !== 'CHF') {
    return err('unsupported_currency', { currency: view.currency, allowed: ['CHF'], reason: 'net wages are paid in francs' });
  }
  return { bankAccountId, ledgerAccountId: view.ledgerAccountId as string, iban: view.iban as string, currency: 'CHF' };
}

/** The InitgPty/Dbtr name, the A18 rule (`debtorNameOf`): the company profile's creditor name, else its name. */
function debtorName(ctx: WorkspaceContext): string {
  const profile = getCompanyProfile(ctx);
  if (!profile.ok) return 'TILL';
  const p = (profile as unknown as { profile: Record<string, unknown> }).profile;
  return ((p.creditorName as string | null) ?? (p.name as string | null) ?? 'TILL') || 'TILL';
}

/** A reference unique in this workspace across A18's and Q02's frozen columns (the bank's duplicate check). */
function takenAnywhere(ctx: WorkspaceContext, column: 'msg_id' | 'pmt_inf_id' | 'instr_id' | 'end_to_end_id'): (c: string) => boolean {
  const tables: string[] =
    column === 'msg_id'
      ? ['payment_batch', 'payroll_net_pay_runs', 'payroll_advances']
      : column === 'pmt_inf_id'
        ? ['payment_batch', 'payroll_net_pay_runs']
        : ['payment_batch_item', 'payroll_net_pay_items'];
  const stmts = tables.map((t) => ctx.store.db.prepare(`SELECT 1 AS hit FROM ${t} WHERE workspace_id = ? AND ${column} = ? LIMIT 1`));
  return (candidate) => stmts.some((s) => s.get(ctx.workspaceId, candidate) !== undefined);
}

/** The last day the retention of a record dated `date` runs to: 31.12. of its year plus `hr.retention_years`. */
export function retentionUntilFor(ctx: WorkspaceContext, date: string): string {
  const years = getSetting<number>(ctx, 'hr.retention_years');
  return `${Number(date.slice(0, 4)) + years}-12-31`;
}

/** Keep a Q02 file for the retention period (lo-perm-retention): `files_delete` refuses until then. */
export function retainFile(ctx: WorkspaceContext, fileId: string, date: string): void {
  const until = retentionUntilFor(ctx, date);
  const file = storedFileRow(ctx, fileId);
  if (file !== undefined && file.retention_until !== null && file.retention_until >= until) return;
  const set = setFileRetention(ctx, { fileId, retentionUntil: until });
  if (!set.ok) throw new PayoutAbort(set);
}

/** Pattern P1: a pain.001 frozen-batch shape for A18's renderer, built from Q02's own frozen values. */
function frozenForRenderer(head: {
  msgId: string;
  pmtInfId: string;
  debtorName: string;
  debtorIban: string;
  creDtTm: string;
  executionDate: string;
  bankAccountId: string;
}, items: readonly { instrId: string; endToEndId: string; seq: number; amountMinor: number; creditorIban: string; creditorName: string; reference: string | null }[]): FrozenBatch {
  return {
    batch: {
      id: head.msgId,
      workspace_id: '',
      bank_account_id: head.bankAccountId,
      execution_date: head.executionDate,
      status: 'draft',
      ctrl_sum_minor: null,
      nb_of_txs: null,
      msg_id: head.msgId,
      pmt_inf_id: head.pmtInfId,
      debtor_name: head.debtorName,
      debtor_iban: head.debtorIban,
      generated_at: null,
      cre_dt_tm: head.creDtTm,
      idempotency_key: '',
      created_by: null,
      created_at: head.creDtTm,
    },
    items: items.map((it) => ({
      id: it.instrId,
      batch_id: head.msgId,
      vendor_bill_id: '',
      vendor_id: '',
      amount_minor: it.amountMinor,
      currency: 'CHF',
      creditor_iban: it.creditorIban,
      is_qr_iban: 0,
      reference_kind: 'none' as const,
      reference_value: it.reference,
      posted_payment_id: null,
      instr_id: it.instrId,
      end_to_end_id: it.endToEndId,
      seq: it.seq,
      creditor_name: it.creditorName,
    })),
  };
}

/** Render and check a pain.001 through A18, and prove its CtrlSum is the total Q02 computed. */
function renderChecked(frozen: FrozenBatch, expectedTotal: number): string {
  const built = buildPain001Xml(frozen);
  const valid = validatePain001(built.xml);
  if (!valid.ok) throw new PayoutAbort(valid);
  if (built.ctrlSumMinor !== expectedTotal) {
    throw new PayoutAbort(err('sum_mismatch', { fileTotalMinor: built.ctrlSumMinor, expectedMinor: expectedTotal, differenceMinor: built.ctrlSumMinor - expectedTotal }));
  }
  return built.xml;
}

// --- The pay date (lo-pay-date) --------------------------------------------------------------------

/** Saturday or Sunday moves to the next Monday. Closing days and the workspace's own list: `nextBankDay`. */
export function nextWeekday(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = d.getUTCDay();
  if (dow === 6) d.setUTCDate(d.getUTCDate() + 2);
  else if (dow === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * `payroll.bank_holidays`: more days no bank executes, comma-separated, each `MM-DD` (every year) or `YYYY-MM-DD`
 * (that year only), on top of the weekend and, under `payroll.pay_day_calendar = sic`, the SIC closing days. A
 * cantonal or bank holiday differs by canton and bank, so the workspace names its own; empty is the default.
 */
export function parseBankHolidays(raw: unknown): { recurring: Set<string>; dated: Set<string> } | null {
  const recurring = new Set<string>();
  const dated = new Set<string>();
  if (typeof raw !== 'string' || raw.trim() === '') return { recurring, dated };
  for (const part of raw.split(',').map((p) => p.trim()).filter((p) => p !== '')) {
    if (/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(part)) recurring.add(part);
    else if (DATE_RE.test(part) && !Number.isNaN(Date.parse(`${part}T00:00:00Z`))) dated.add(part);
    else return null;
  }
  return { recurring, dated };
}

/** `payroll.pay_day_calendar`: `sic` also skips the SIC closing days (`bankingCalendar.ts`, the one list). */
export type PayDayCalendar = 'sic' | 'own_list';

/**
 * The next day on or after `date` that is not a weekend, not a listed bank holiday and, under `sic`, a day SIX SIC
 * clears: a salary file is CHF, and SIC does not execute on its closing days (D273).
 */
export function nextBankDay(date: string, holidays: { recurring: Set<string>; dated: Set<string> }, calendar: PayDayCalendar): string {
  const closed = (day: string): boolean =>
    holidays.dated.has(day) || holidays.recurring.has(day.slice(5)) || (calendar === 'sic' && !isBankingDay('SIC', day));
  let d = nextWeekday(date);
  // A bounded walk: a year of listed days cannot hold more than 366 entries.
  for (let i = 0; i < 400 && closed(d); i += 1) {
    const next = new Date(`${d}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    d = nextWeekday(next.toISOString().slice(0, 10));
  }
  return d;
}

/** Day `payroll.pay_day` of the run month, clamped to the month end, on the next bank day of `payroll.pay_day_calendar`. */
export function payDateFor(ctx: WorkspaceContext, runMonth: string): string {
  const day = getSetting<number>(ctx, 'payroll.pay_day');
  const [y, m] = runMonth.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const holidays = parseBankHolidays(getSetting<string>(ctx, 'payroll.bank_holidays')) ?? { recurring: new Set<string>(), dated: new Set<string>() };
  const calendar: PayDayCalendar = getSetting<string>(ctx, 'payroll.pay_day_calendar') === 'own_list' ? 'own_list' : 'sic';
  return nextBankDay(`${runMonth}-${String(Math.min(day, last)).padStart(2, '0')}`, holidays, calendar);
}

// --- Advances (lo-pay-advance) -------------------------------------------------------------------------

interface OpenAdvance {
  id: string;
  open: number;
}

/** The person's open advances, oldest first: amount minus the offsets of STANDING runs. */
function openAdvances(ctx: WorkspaceContext, employeeId: string): OpenAdvance[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT a.id, a.amount_minor, a.entry_id FROM payroll_advances a
        WHERE a.workspace_id = ? AND a.employee_id = ? ORDER BY a.paid_on, a.created_at, a.id`,
    )
    .all(ctx.workspaceId, employeeId) as { id: string; amount_minor: number; entry_id: string }[];
  const out: OpenAdvance[] = [];
  for (const r of rows) {
    if (isReversed(ctx, r.entry_id)) continue;
    const offsets = ctx.store.db
      .prepare(
        `SELECT o.amount_minor, r.entry_id FROM payroll_advance_offsets o
           JOIN payroll_net_pay_runs r ON r.id = o.run_id AND r.workspace_id = o.workspace_id
          WHERE o.workspace_id = ? AND o.advance_id = ?`,
      )
      .all(ctx.workspaceId, r.id) as { amount_minor: number; entry_id: string }[];
    const used = offsets.filter((o) => !isReversed(ctx, o.entry_id)).reduce((n, o) => n + o.amount_minor, 0);
    if (r.amount_minor - used > 0) out.push({ id: r.id, open: r.amount_minor - used });
  }
  return out;
}

/** Whether a posted entry has been reversed (a `reversal` entry names it), §H-TENANT. */
export function isReversed(ctx: WorkspaceContext, entryId: string): boolean {
  const row = ctx.store.db
    .prepare("SELECT 1 AS hit FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' LIMIT 1")
    .get(ctx.workspaceId, entryId);
  return row !== undefined;
}

// --- The net-pay list (lo-imp-netpay) ------------------------------------------------------------------

export interface NetPayLineInput {
  employeeId?: string;
  personnelRef?: string;
  netMinor: number;
  iban?: string;
}

/** The provider's CSV: a header row naming `employee_id` or `personnel_ref`, `net_rappen`, optional `iban`. */
export function parseNetPayList(text: string): { lines: NetPayLineInput[] } | Result {
  const rows = text.replace(/^﻿/, '').split(/\r?\n/).filter((r) => r.trim() !== '');
  if (rows.length < 2) return err('empty_list', { reason: 'the net-pay list has no data row' });
  const sep = (rows[0] as string).includes(';') ? ';' : ',';
  const header = (rows[0] as string).split(sep).map((h) => h.trim().toLowerCase());
  const col = (name: string): number => header.indexOf(name);
  const iEmp = col('employee_id');
  const iRef = col('personnel_ref');
  const iNet = col('net_rappen');
  const iIban = col('iban');
  if (iNet < 0 || (iEmp < 0 && iRef < 0)) {
    return err('invalid_list', { reason: 'columns needed: employee_id or personnel_ref, and net_rappen', header });
  }
  const lines: NetPayLineInput[] = [];
  for (const [n, raw] of rows.slice(1).entries()) {
    const cells = raw.split(sep).map((c) => c.trim());
    const net = cells[iNet] ?? '';
    if (!/^\d+$/.test(net)) return err('invalid_amount', { row: n + 2, value: net, reason: 'net_rappen is an integer in Rappen' });
    lines.push({
      ...(iEmp >= 0 && (cells[iEmp] ?? '') !== '' ? { employeeId: cells[iEmp] as string } : {}),
      ...(iRef >= 0 && (cells[iRef] ?? '') !== '' ? { personnelRef: cells[iRef] as string } : {}),
      netMinor: Number(net),
      ...(iIban >= 0 && (cells[iIban] ?? '') !== '' ? { iban: cells[iIban] as string } : {}),
    });
  }
  return { lines };
}

// --- The net-pay run (lo-use-netpay, lo-use-net-clearing, lo-pay-split, lo-pay-garnish) ----------------

export interface PayrollNetPayInput {
  runMonth: string;
  bankAccountId: string;
  lines?: NetPayLineInput[];
  fileRef?: string;
  controlTotalMinor?: number;
  executionDate?: string;
  /**
   * The audited reason of a per-call override: a pay date other than `payroll.pay_day` (`executionDate`) or a
   * supplementary run (`supplementary`). Required with either.
   */
  overrideReason?: string;
  /**
   * Critic 25.11 (area 12, KISS): one month is paid once (`month_already_paid`, the default). `supplementary:
   * true` pays a second run in that month for THIS call, with a required `overrideReason`, audited as its own
   * row; it pays only people no standing run of the month has paid (`employee_already_paid` otherwise).
   */
  supplementary?: boolean;
  confirm?: boolean;
  idempotencyKey: string;
}

interface Transfer {
  employeeId: string;
  kind: 'net' | 'split' | 'garnish' | 'spesen';
  /** Only on a `spesen` transfer: the approved claim it pays (lo-use-spesen-salary). */
  claimId?: string;
  netMinor: number;
  creditorName: string;
  creditorIban: string;
  amountMinor: number;
  reference: string;
}

interface PersonPlan {
  employeeId: string;
  employeeName: string;
  netMinor: number;
  advanceOffsetMinor: number;
  offsets: { advanceId: string; amountMinor: number }[];
  garnishMinor: number;
  splitMinor: number;
  mainMinor: number;
  spesenMinor: number;
}

// --- Spesen paid with the salary (Q03 lo-use-spesen-salary) -------------------------------------------

/** An approved Spesen claim of area 10 the run pays with the person's salary. */
interface SalaryClaim {
  claimId: string;
  title: string;
  /** What the transfer pays: the claim total less the open expense advance it offsets (`spesen.advances`). */
  amountMinor: number;
  claimTotalMinor: number;
  advanceOffsetMinor: number;
}

/**
 * The person's approved Spesen claims the run can pay, and the ones it leaves open with the reason. Read only:
 * the claim and its 2260 liability stay area 10's; the run settles each one through `reimburseClaim`, the
 * same path `expense_claim_reimburse` takes, so the claim is `reimbursed` by its own A14 payment and reopens
 * when that payment is reversed (area 10's `revertReimbursedClaimsForPayment`).
 * Critic 25.11 RC2: under `spesen.advances=on` the reimbursement offsets the person's open expense advance and
 * pays only the rest, so the transfer is that rest, planned in claim order through area 10's own
 * `plannedOffset` (`plannedOffsetAfter`). A claim the advance covers in full is no transfer: it stays open
 * (`covered_by_advance`) for `expense_claim_reimburse`, which closes it on the advance with nothing paid.
 */
function salaryClaims(ctx: WorkspaceContext, employeeId: string): { pay: SalaryClaim[]; skipped: { claimId: string; reason: string }[] } {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, title, currency, total_base_minor, posted_entry_id FROM expense_claim
        WHERE workspace_id = ? AND employee_id = ? AND status = 'approved' ORDER BY approved_at, id`,
    )
    .all(ctx.workspaceId, employeeId) as { id: string; title: string; currency: string; total_base_minor: number | null; posted_entry_id: string | null }[];
  const pay: SalaryClaim[] = [];
  const skipped: { claimId: string; reason: string }[] = [];
  if (rows.length === 0) return { pay, skipped };
  const contact = ctx.store.db
    .prepare(
      `SELECT c.party_role, c.archived, c.merged_into_id FROM employee e LEFT JOIN contact c ON c.workspace_id = e.workspace_id AND c.id = e.contact_id
        WHERE e.workspace_id = ? AND e.id = ?`,
    )
    .get(ctx.workspaceId, employeeId) as { party_role: string | null; archived: number | null; merged_into_id: string | null } | undefined;
  const contactOk =
    contact !== undefined && contact.party_role !== null && contact.archived !== 1 && contact.merged_into_id === null && (contact.party_role === 'vendor' || contact.party_role === 'both');
  let taken = 0;
  for (const r of rows) {
    if (!contactOk) skipped.push({ claimId: r.id, reason: 'needs_employee_contact' });
    else if (r.posted_entry_id !== null && postingChain(ctx, r.posted_entry_id).links % 2 === 1) skipped.push({ claimId: r.id, reason: 'claim_posting_reversed' });
    else if (r.total_base_minor === null || !Number.isInteger(r.total_base_minor) || r.total_base_minor <= 0) skipped.push({ claimId: r.id, reason: 'nothing_to_reimburse' });
    else {
      const offset = plannedOffsetAfter(ctx, employeeId, r.total_base_minor, taken);
      if (offset >= r.total_base_minor) skipped.push({ claimId: r.id, reason: 'covered_by_advance' });
      else {
        taken += offset;
        pay.push({ claimId: r.id, title: r.title, amountMinor: r.total_base_minor - offset, claimTotalMinor: r.total_base_minor, advanceOffsetMinor: offset });
      }
    }
  }
  return { pay, skipped };
}

interface RunRow {
  id: string;
  run_month: string;
  bank_account_id: string;
  execution_date: string;
  execution_reason: string | null;
  supplementary_reason: string | null;
  total_net_minor: number;
  total_offset_minor: number;
  total_spesen_minor: number;
  file_total_minor: number;
  nb_of_txs: number;
  msg_id: string;
  entry_id: string;
  pain_file_id: string;
  list_file_id: string | null;
  actor: string;
  created_at: string;
}

/** The runs of a month that still stand (their entry not reversed). */
function standingRuns(ctx: WorkspaceContext, runMonth: string): RunRow[] {
  const rows = ctx.store.db
    .prepare('SELECT * FROM payroll_net_pay_runs WHERE workspace_id = ? AND run_month = ? ORDER BY created_at')
    .all(ctx.workspaceId, runMonth) as RunRow[];
  return rows.filter((r) => !isReversed(ctx, r.entry_id));
}

/**
 * Critic 25.11: a supplementary run pays only people the month's standing runs have not paid. Any transfer kind
 * counts (net, split, garnishment, Spesen), and so does an advance offset: a person whose whole net an advance
 * covered has no transfer but was paid. A person a standing run touched is a refusal naming them, never a second
 * wage.
 */
function alreadyPaid(ctx: WorkspaceContext, standing: RunRow[], plans: PersonPlan[]): Result | undefined {
  if (standing.length === 0) return undefined;
  const paid = new Map<string, string>();
  for (const r of standing) {
    const rows = ctx.store.db
      .prepare(
        `SELECT employee_id FROM payroll_net_pay_items WHERE workspace_id = ? AND run_id = ?
         UNION
         SELECT a.employee_id FROM payroll_advance_offsets o
           JOIN payroll_advances a ON a.workspace_id = o.workspace_id AND a.id = o.advance_id
          WHERE o.workspace_id = ? AND o.run_id = ?`,
      )
      .all(ctx.workspaceId, r.id, ctx.workspaceId, r.id) as { employee_id: string }[];
    for (const row of rows) if (!paid.has(row.employee_id)) paid.set(row.employee_id, r.id);
  }
  const twice = plans.filter((p) => paid.has(p.employeeId)).map((p) => ({ employeeId: p.employeeId, employeeName: p.employeeName, runId: paid.get(p.employeeId) as string }));
  if (twice.length === 0) return undefined;
  return err('employee_already_paid', { employees: twice, hint: 'a supplementary run pays only people the month\'s standing runs left out' });
}

/**
 * Preview, then (with `confirm:true`) write ONE net-pay run: the payment file through A18's renderer, stored
 * in E00 and linked to the run, and ONE A02 entry: Debit the net-pay clearing account with the list total,
 * Credit the advance account with the offsets, Credit the bank with the file total.
 */
export function payrollNetPay(ctx: WorkspaceContext, input: PayrollNetPayInput): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  const idem = key(input.idempotencyKey);
  if (idem === null) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.runMonth !== 'string' || !MONTH_RE.test(input.runMonth)) return err('invalid_input', { field: 'runMonth', reason: 'YYYY-MM' });
  if (getSetting<string>(ctx, 'payroll.pay_net') !== 'on') {
    return err('net_pay_off', { setting: 'payroll.pay_net', reason: 'paying net wages is off; a person switches payroll.pay_net on once every IBAN is recorded' });
  }

  if (input.confirm === true) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, JSON.stringify(['payroll_net_pay', idem]), 'payroll_net_pay');
    if (replayed !== undefined) return replayed;
  }

  const hasLines = Array.isArray(input.lines);
  const hasFile = typeof input.fileRef === 'string' && input.fileRef.length > 0;
  if (hasLines === hasFile) return err('invalid_input', { field: 'lines/fileRef', reason: 'give exactly one of lines[] or fileRef' });
  if (input.supplementary !== undefined && typeof input.supplementary !== 'boolean') return err('invalid_input', { field: 'supplementary' });
  const supplementary = input.supplementary === true;
  const supplementaryReason = supplementary && typeof input.overrideReason === 'string' ? input.overrideReason.trim().slice(0, 500) : '';
  if (supplementary && supplementaryReason === '') {
    return err('override_reason_required', { field: 'overrideReason', reason: 'a supplementary run in a paid month needs a reason, which is audited' });
  }

  let raw: NetPayLineInput[];
  let sourceSha256: string | null = null;
  if (hasFile) {
    const content = getFileContent(ctx, { fileId: input.fileRef as string });
    if (!content.ok) return content;
    const c = content as unknown as { contentBase64: string; sha256: string };
    sourceSha256 = c.sha256;
    const parsed = parseNetPayList(Buffer.from(c.contentBase64, 'base64').toString('utf8'));
    if ('ok' in parsed) return parsed;
    raw = parsed.lines;
  } else {
    raw = input.lines as NetPayLineInput[];
  }
  if (raw.length === 0) return err('empty_list', { reason: 'the net-pay list has no line' });

  // Resolve every line to a person and a current profile, collecting each kind of refusal over the whole list.
  const unknown: unknown[] = [];
  const noIban: { employeeId: string; employeeName: string }[] = [];
  const mismatches: { employeeId: string; listIban: string; storedIban: string }[] = [];
  const seen = new Set<string>();
  const resolved: { employee: EmployeeRow; profile: ProfileRow; netMinor: number }[] = [];
  for (const [i, line] of raw.entries()) {
    if (line === null || typeof line !== 'object') return err('invalid_input', { field: `lines[${i}]` });
    if (!Number.isInteger(line.netMinor) || line.netMinor <= 0) return err('invalid_amount', { line: i, netMinor: line.netMinor ?? null });
    const employeeId =
      typeof line.employeeId === 'string' && line.employeeId !== ''
        ? line.employeeId
        : typeof line.personnelRef === 'string' && line.personnelRef !== ''
          ? employeeByPersonnelRef(ctx, line.personnelRef)
          : undefined;
    const employee = employeeId === undefined ? undefined : readEmployee(ctx, employeeId);
    if (employee === undefined) {
      unknown.push({ line: i, employeeId: line.employeeId ?? null, personnelRef: line.personnelRef ?? null });
      continue;
    }
    if (seen.has(employee.id)) return err('duplicate_line', { line: i, employeeId: employee.id, reason: 'one line per person and run' });
    seen.add(employee.id);
    const profile = currentProfile(ctx, employee.id);
    if (profile === undefined) {
      noIban.push({ employeeId: employee.id, employeeName: employeeName(employee) });
      continue;
    }
    if (line.iban !== undefined && line.iban !== '') {
      const listed = validateIban(line.iban);
      const listIban = listed.ok ? (listed as unknown as { iban: string }).iban : String(line.iban);
      if (listIban !== profile.iban) mismatches.push({ employeeId: employee.id, listIban, storedIban: profile.iban });
    }
    resolved.push({ employee, profile, netMinor: line.netMinor });
  }
  if (unknown.length > 0) return err('unknown_employee', { lines: unknown });
  if (noIban.length > 0) {
    return err('needs_employee_iban', { employees: noIban, hint: 'record each IBAN with payroll_payout_profile_set first' });
  }
  const ibanMode = getSetting<IbanCheckMode>(ctx, 'payroll.net_pay_iban_check');
  if (mismatches.length > 0 && ibanMode === 'refuse') {
    return err('iban_mismatch', { mismatches, setting: 'payroll.net_pay_iban_check', hint: 'correct the IBAN in the payroll program or in the payout profile' });
  }

  const totalNet = resolved.reduce((n, r) => n + r.netMinor, 0);
  if (input.controlTotalMinor !== undefined) {
    if (!Number.isInteger(input.controlTotalMinor)) return err('invalid_input', { field: 'controlTotalMinor' });
    if (input.controlTotalMinor !== totalNet) {
      return err('control_total_mismatch', { controlTotalMinor: input.controlTotalMinor, listTotalMinor: totalNet, differenceMinor: totalNet - input.controlTotalMinor });
    }
  }

  const account = debitAccount(ctx, input.bankAccountId);
  if ('ok' in account) return account;
  const clearingNumber = getSetting<string>(ctx, 'payroll.net_pay_account');
  const clearing = accountByNumber(ctx, clearingNumber, 'payroll.net_pay_account');
  if (typeof clearing !== 'string') return clearing;
  const advancesOn = getSetting<string>(ctx, 'payroll.advances') === 'on';
  // Critic 25.11 (area 12): when the payroll program already deducted the advance from the net it lists
  // (`payroll.advance_deducted_by_provider=true`), TILL offsets nothing, or the person is docked twice. False
  // (default) offsets as before and the result names that risk.
  const providerDeducts = getSetting<boolean>(ctx, 'payroll.advance_deducted_by_provider') === true;
  // Q03 lo-use-spesen-salary: off by default; on pays each person's approved Spesen with the salary. Paying a
  // claim is the Spesen approver's act, so without `spesen.approve` the claims stay open and the preview says so.
  const spesenSetting = getSetting<string>(ctx, 'payroll.spesen_with_salary') === 'on';
  const spesenRight = spesenSetting ? ctx.capabilities.assert('spesen.approve').ok : false;

  // The pay date (lo-pay-date): the setting, or an audited per-call override. A bank-holiday list that does not
  // read is a refusal, never a silent fallback to weekends only.
  if (parseBankHolidays(getSetting<string>(ctx, 'payroll.bank_holidays')) === null) {
    return err('invalid_setting', { setting: 'payroll.bank_holidays', reason: 'comma-separated MM-DD or YYYY-MM-DD days' });
  }
  let executionDate = payDateFor(ctx, input.runMonth);
  let executionReason: string | null = null;
  if (input.executionDate !== undefined) {
    if (typeof input.executionDate !== 'string' || !DATE_RE.test(input.executionDate)) return err('invalid_input', { field: 'executionDate' });
    const reason = typeof input.overrideReason === 'string' ? input.overrideReason.trim() : '';
    if (reason === '') return err('override_reason_required', { field: 'overrideReason', reason: 'a pay date other than payroll.pay_day needs a reason, which is audited' });
    executionDate = input.executionDate;
    executionReason = reason.slice(0, 500);
  }

  // Plan every person: offset, garnishment, split, main (in that order). The parts sum to net minus offset.
  const plans: PersonPlan[] = [];
  const transfers: Transfer[] = [];
  const spesenSkipped: { employeeId: string; claimId: string; reason: string }[] = [];
  const spesenByClaim = new Map<string, SalaryClaim>();
  const text = `Lohn ${input.runMonth}`;
  for (const r of resolved) {
    let offset = 0;
    const offsets: { advanceId: string; amountMinor: number }[] = [];
    if (advancesOn && !providerDeducts) {
      for (const a of openAdvances(ctx, r.employee.id)) {
        const take = Math.min(a.open, r.netMinor - offset);
        if (take <= 0) break;
        offsets.push({ advanceId: a.id, amountMinor: take });
        offset += take;
      }
    }
    const payable = r.netMinor - offset;
    const p = r.profile;
    const garnish =
      p.garnish_iban === null || payable === 0
        ? 0
        : p.garnish_amount_minor !== null
          ? Math.min(p.garnish_amount_minor, payable)
          : shareOf(payable, p.garnish_share_bp as number);
    const rest = payable - garnish;
    const split = p.split_iban === null || rest === 0 ? 0 : shareOf(rest, p.split_share_bp as number);
    const main = rest - split;
    const name = employeeName(r.employee);
    const claims = spesenSetting ? salaryClaims(ctx, r.employee.id) : { pay: [], skipped: [] };
    if (spesenSetting && !spesenRight) {
      for (const c of claims.pay) spesenSkipped.push({ employeeId: r.employee.id, claimId: c.claimId, reason: 'needs_spesen_approve' });
      claims.pay = [];
    }
    for (const sk of claims.skipped) spesenSkipped.push({ employeeId: r.employee.id, ...sk });
    const spesenMinor = claims.pay.reduce((n, c) => n + c.amountMinor, 0);
    plans.push({ employeeId: r.employee.id, employeeName: name, netMinor: r.netMinor, advanceOffsetMinor: offset, offsets, garnishMinor: garnish, splitMinor: split, mainMinor: main, spesenMinor });
    if (main > 0) transfers.push({ employeeId: r.employee.id, kind: 'net', netMinor: r.netMinor, creditorName: name, creditorIban: p.iban, amountMinor: main, reference: text });
    if (split > 0) transfers.push({ employeeId: r.employee.id, kind: 'split', netMinor: r.netMinor, creditorName: name, creditorIban: p.split_iban as string, amountMinor: split, reference: text });
    if (garnish > 0) {
      transfers.push({
        employeeId: r.employee.id,
        kind: 'garnish',
        netMinor: r.netMinor,
        creditorName: (p.garnish_payee_name as string).slice(0, 70),
        creditorIban: p.garnish_iban as string,
        amountMinor: garnish,
        reference: (p.garnish_reference ?? `Lohnpfändung ${name} ${input.runMonth}`).slice(0, 140),
      });
    }
    // The Spesen go to the salary IBAN as one transfer per claim, never into a garnishment or the split: they
    // are a reimbursement, not wage (Lohnausweis Ziffer 13), and each transfer matches its own A14 payment.
    for (const c of claims.pay) {
      spesenByClaim.set(c.claimId, c);
      transfers.push({ employeeId: r.employee.id, kind: 'spesen', claimId: c.claimId, netMinor: r.netMinor, creditorName: name, creditorIban: p.iban, amountMinor: c.amountMinor, reference: `Spesen ${c.title}`.slice(0, 140) });
    }
  }
  const totalOffset = plans.reduce((n, p) => n + p.advanceOffsetMinor, 0);
  const totalSpesen = plans.reduce((n, p) => n + p.spesenMinor, 0);
  const fileTotal = transfers.reduce((n, t) => n + t.amountMinor, 0);
  if (fileTotal !== totalNet - totalOffset + totalSpesen) {
    const expected = totalNet - totalOffset + totalSpesen;
    return err('sum_mismatch', { fileTotalMinor: fileTotal, expectedMinor: expected, differenceMinor: fileTotal - expected });
  }
  // The run's own entry credits the bank with the wage part; each claim's A14 payment credits its own amount.
  const wageBankMinor = fileTotal - totalSpesen;
  // Critic 25.11 (area 12): a claim paid with the salary leaves the bank in the SAME pain.001 as the wages, so
  // its A14 payment is dated on the pay day (`paymentDate: executionDate`), never today; one transfer file is
  // booked on one date. The pay day's period must be open for it.
  if (totalSpesen > 0) {
    const payDayOpen = ctx.periods.assertOpen(executionDate);
    if (!payDayOpen.ok) return payDayOpen;
  }
  if (transfers.length === 0) return err('nothing_to_pay', { reason: 'every line is offset in full by an open advance' });

  let advanceAccount: string | null = null;
  if (totalOffset > 0) {
    const adv = accountByNumber(ctx, getSetting<string>(ctx, 'payroll.advance_account'), 'payroll.advance_account');
    if (typeof adv !== 'string') return adv;
    advanceAccount = adv;
  }

  const warnings: Record<string, unknown>[] = [];
  if (mismatches.length > 0) warnings.push({ code: 'iban_mismatch', mismatches, paid: 'stored_iban' });
  if (spesenSkipped.length > 0) warnings.push({ code: 'spesen_left_open', claims: spesenSkipped });
  if (totalOffset > 0) {
    warnings.push({
      code: 'advance_double_dock_risk',
      setting: 'payroll.advance_deducted_by_provider',
      totalOffsetMinor: totalOffset,
      reason: 'TILL deducts the open advances from the listed net; if the payroll program already deducted them, the person is docked twice: switch payroll.advance_deducted_by_provider on',
    });
  }
  const standingNow = standingRuns(ctx, input.runMonth);
  if (supplementary) {
    const twice = alreadyPaid(ctx, standingNow, plans);
    if (twice !== undefined) return twice;
  }
  const posting = [
    { accountNumber: clearingNumber, debitMinor: totalNet },
    ...(totalOffset > 0 ? [{ accountNumber: getSetting<string>(ctx, 'payroll.advance_account'), creditMinor: totalOffset }] : []),
    { accountId: account.ledgerAccountId, creditMinor: wageBankMinor },
  ];
  // The account the inner reimbursement debits is area 10's employee-payable account (`spesen.payable_account`,
  // default 2260), the same rule `reimburseClaim` resolves; the preview shows that account, never a constant.
  const payableSetting = String(getSetting<string>(ctx, 'spesen.payable_account') ?? '').trim();
  const spesenDebitNumber = payableSetting === '' ? String(settingDef('spesen.payable_account')?.default ?? '') : payableSetting;
  const spesenPayments = transfers
    .filter((t) => t.kind === 'spesen')
    .map((t) => {
      const c = spesenByClaim.get(t.claimId as string) as SalaryClaim;
      return {
        claimId: t.claimId as string,
        employeeId: t.employeeId,
        amountMinor: t.amountMinor,
        claimTotalMinor: c.claimTotalMinor,
        advanceOffsetMinor: c.advanceOffsetMinor,
        debitAccountNumber: spesenDebitNumber,
        creditAccountId: account.ledgerAccountId,
        paymentDate: executionDate,
      };
    });
  const summary = {
    runMonth: input.runMonth,
    bankAccountId: account.bankAccountId,
    executionDate,
    executionReason,
    totalNetMinor: totalNet,
    totalOffsetMinor: totalOffset,
    totalSpesenMinor: totalSpesen,
    fileTotalMinor: fileTotal,
    nbOfTxs: transfers.length,
    ...(supplementary ? { supplementary: true, supplementaryReason } : {}),
    persons: plans.map(({ offsets: _o, ...rest }) => rest),
    transfers: transfers.map((t, i) => ({ seq: i + 1, ...t })),
    posting,
    ...(spesenPayments.length > 0 ? { spesenPayments } : {}),
  };

  if (input.confirm !== true) {
    if (standingNow.length > 0 && !supplementary) warnings.push({ code: 'month_already_paid', runIds: standingNow.map((r) => r.id) });
    return ok({ preview: summary, ...(warnings.length > 0 ? { warnings } : {}) });
  }

  const scopedKey = JSON.stringify(['payroll_net_pay', idem]);
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_net_pay', () => {
      const standing = standingRuns(ctx, input.runMonth);
      if (standing.length > 0 && !supplementary) {
        throw new PayoutAbort(
          err('month_already_paid', {
            runMonth: input.runMonth,
            runIds: standing.map((r) => r.id),
            hint: 'a net-pay run for this month stands; reverse its entry with reverse_entry if this one replaces it, or pay a person it left out with supplementary:true and an overrideReason',
          }),
        );
      }
      if (supplementary) {
        const twice = alreadyPaid(ctx, standing, plans);
        if (twice !== undefined) throw new PayoutAbort(twice);
      }
      const runId = ctx.ids.next('pnr');
      const at = ctx.clock.now();
      const msgId = mintFrozenReference(compactReference('M', runId), takenAnywhere(ctx, 'msg_id'));
      const pmtInfId = mintFrozenReference(compactReference('P', runId), takenAnywhere(ctx, 'pmt_inf_id'));
      const instrTaken = takenAnywhere(ctx, 'instr_id');
      const e2eTaken = takenAnywhere(ctx, 'end_to_end_id');
      const minted = transfers.map((t, i) => {
        const itemId = ctx.ids.next('pni');
        return { ...t, itemId, seq: i + 1, instrId: mintFrozenReference(compactReference('I', itemId), instrTaken), endToEndId: mintFrozenReference(compactReference('E', itemId), e2eTaken) };
      });
      const dName = debtorName(ctx);
      const xml = renderChecked(
        frozenForRenderer(
          { msgId, pmtInfId, debtorName: dName, debtorIban: account.iban, creDtTm: at, executionDate, bankAccountId: account.bankAccountId },
          minted.map((m) => ({ instrId: m.instrId, endToEndId: m.endToEndId, seq: m.seq, amountMinor: m.amountMinor, creditorIban: m.creditorIban, creditorName: m.creditorName, reference: m.reference })),
        ),
        fileTotal,
      );

      const lines = [
        { account: clearing, debit: totalNet },
        ...(totalOffset > 0 ? [{ account: advanceAccount as string, credit: totalOffset }] : []),
        { account: account.ledgerAccountId, credit: wageBankMinor },
      ];
      const posted = postEntryInternalChecked(ctx, {
        date: executionDate,
        // A fixed marker only: the free-text reason may name a person and read_books reads the entry, so the
        // reason stays in the run record (hr.payroll) and its audit row.
        description: supplementary ? `Nettolöhne ${input.runMonth}, Nachzahlung` : `Nettolöhne ${input.runMonth}`,
        ref: msgId,
        lines,
        source: NET_PAY_SOURCE,
        idempotencyKey: `payroll_net_pay:${runId}`,
      }, 'payroll_net_pay_internal');
      if (!posted.ok) throw new PayoutAbort(posted);
      const entryId = (posted as unknown as { entryId: string }).entryId;

      const uploaded = uploadFile(ctx, {
        contentBase64: Buffer.from(xml, 'utf8').toString('base64'),
        mime: 'application/xml',
        filename: `pain001-nettolohn-${input.runMonth}.xml`,
        title: `Nettolöhne ${input.runMonth}`,
      });
      if (!uploaded.ok) throw new PayoutAbort(uploaded);
      const painFileId = (uploaded as unknown as { file: { id: string } }).file.id;

      ctx.store.db
        .prepare(
          `INSERT INTO payroll_net_pay_runs
             (id, workspace_id, run_month, bank_account_id, execution_date, execution_reason, supplementary_reason, currency, total_net_minor,
              total_offset_minor, total_spesen_minor, file_total_minor, nb_of_txs, msg_id, pmt_inf_id, debtor_name, debtor_iban,
              cre_dt_tm, entry_id, pain_file_id, list_file_id, source_sha256, idempotency_key, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'CHF', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId, ctx.workspaceId, input.runMonth, account.bankAccountId, executionDate, executionReason, supplementary ? supplementaryReason : null, totalNet, totalOffset,
          totalSpesen, fileTotal, minted.length, msgId, pmtInfId, dName, account.iban, at, entryId, painFileId,
          hasFile ? (input.fileRef as string) : null, sourceSha256, idem, ctx.actor, at,
        );
      for (const m of minted) {
        ctx.store.db
          .prepare(
            `INSERT INTO payroll_net_pay_items
               (id, workspace_id, run_id, seq, employee_id, kind, net_minor, creditor_name, creditor_iban, amount_minor,
                reference, instr_id, end_to_end_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(m.itemId, ctx.workspaceId, runId, m.seq, m.employeeId, m.kind, m.netMinor, m.creditorName, m.creditorIban, m.amountMinor, m.reference, m.instrId, m.endToEndId, at);
      }
      // Q03 lo-use-spesen-salary: settle each paid claim through area 10's own reimbursement, inside this
      // transaction, so a refusal there rolls the whole run back. A claim paid meanwhile is a refusal, never a
      // second payment.
      for (const m of minted) {
        if (m.kind !== 'spesen') continue;
        // K1: the inner reimbursement is held under `payroll_net_pay>expense_claim_reimburse`, a scope no
        // public call can reach, so its derived key cannot be squatted.
        // Critic 25.11: the payment is dated on the pay day (`paymentDate`, area 10's input), and it is a BANK
        // payment, because the pain.001 above carries it; `spesen.payout_mode=owner_account` is the standalone
        // reimbursement's choice and never moves a transfer this file already makes.
        const reimburseInput: ClaimReimburseInput & { paymentDate?: string } = {
          claimId: m.claimId as string,
          bankAccountId: account.ledgerAccountId,
          payoutMode: 'bank',
          paymentDate: executionDate,
          confirm: true,
          idempotencyKey: `payroll_net_pay:${runId}:${m.claimId as string}`,
        };
        const paid = ctx.store.innerWrite('payroll_net_pay', () => reimburseClaim(ctx, reimburseInput));
        if (!paid.ok) throw new PayoutAbort(paid);
        const body = paid as unknown as { paymentId?: string | null; alreadyReimbursed?: boolean };
        if (body.alreadyReimbursed === true) throw new PayoutAbort(err('claim_already_reimbursed', { claimId: m.claimId, hint: 'preview the run again' }));
        // Critic 25.11 RC2: the file's Spesen transfer must be exactly what the reimbursement paid (the claim
        // less the advance it offset). An advance that moved since the plan is a retryable abort, never a
        // file that pays more or less than the books.
        const paidRow =
          body.paymentId === undefined || body.paymentId === null
            ? undefined
            : (ctx.store.db.prepare('SELECT amount_minor FROM payment WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, body.paymentId) as { amount_minor: number } | undefined);
        const paidMinor = paidRow?.amount_minor ?? 0;
        if (paidMinor !== m.amountMinor) {
          throw new PayoutAbort(err('spesen_amount_changed', { claimId: m.claimId, transferMinor: m.amountMinor, paidMinor, retryable: true, hint: 'an expense advance moved meanwhile: preview the run again' }));
        }
        ctx.store.db
          .prepare('INSERT INTO payroll_net_pay_claims (id, workspace_id, run_id, item_id, claim_id, payment_id, amount_minor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ctx.ids.next('pnc'), ctx.workspaceId, runId, m.itemId, m.claimId as string, body.paymentId ?? null, m.amountMinor, at);
      }
      for (const p of plans) {
        for (const o of p.offsets) {
          ctx.store.db
            .prepare('INSERT INTO payroll_advance_offsets (id, workspace_id, advance_id, run_id, amount_minor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(ctx.ids.next('pao'), ctx.workspaceId, o.advanceId, runId, o.amountMinor, at);
        }
      }

      // OP3: the pain.001 and the provider's list are filed on the run, read back only with `hr.payroll`
      // (`fileContentRefusal`), and kept for `hr.retention_years` (lo-perm-retention).
      const linked = linkFile(ctx, { fileId: painFileId, entityKind: 'payroll_net_pay_run', entityId: runId });
      if (!linked.ok) throw new PayoutAbort(linked);
      retainFile(ctx, painFileId, executionDate);
      if (hasFile) {
        const listRow = storedFileRow(ctx, input.fileRef as string);
        if (listRow !== undefined && listRow.entity_kind === null) {
          const listLinked = linkFile(ctx, { fileId: listRow.id, entityKind: 'payroll_net_pay_run', entityId: runId });
          if (!listLinked.ok) throw new PayoutAbort(listLinked);
        }
        if (listRow !== undefined) retainFile(ctx, listRow.id, executionDate);
      }

      ctx.audit.record({ entityKind: 'payroll_net_pay_run', entityId: runId, action: 'create', actor: ctx.actor, at });
      if (executionReason !== null) {
        ctx.audit.record({ entityKind: 'payroll_pay_date_override', entityId: runId, action: 'create', actor: ctx.actor, at });
      }
      // The supplementary override is its own audit row; its reason stands in the run record, not the entry.
      if (supplementary) {
        ctx.audit.record({ entityKind: 'payroll_net_pay_supplementary', entityId: runId, action: 'create', actor: ctx.actor, at });
      }
      return ok({
        runId,
        entryId,
        painFileId,
        filename: `pain001-nettolohn-${input.runMonth}.xml`,
        xmlBase64: Buffer.from(xml, 'utf8').toString('base64'),
        transmitted: false,
        run: summary,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }),
  );
}

/** Every net-pay run, newest first, with its transfers and whether it still stands. */
export function listPayrollNetPayRuns(ctx: WorkspaceContext, raw: { runMonth?: string; savedViewId?: string } = {}): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  // G00: a saved view over the runs (or the advances, which this read lists too) stores a runMonth filter.
  const viewed = applySavedView(ctx, NET_PAY_RUN_ENTITY_KIND, raw);
  if (!viewed.ok) return viewed;
  const input = viewed.filter;
  if (input.runMonth !== undefined && (typeof input.runMonth !== 'string' || !MONTH_RE.test(input.runMonth))) {
    return err('invalid_input', { field: 'runMonth' });
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM payroll_net_pay_runs WHERE workspace_id = ?${input.runMonth !== undefined ? ' AND run_month = ?' : ''}
        ORDER BY run_month DESC, created_at DESC, id DESC`,
    )
    .all(...(input.runMonth !== undefined ? [ctx.workspaceId, input.runMonth] : [ctx.workspaceId])) as RunRow[];
  const runs = rows.map((r) => {
    const items = ctx.store.db
      .prepare('SELECT * FROM payroll_net_pay_items WHERE workspace_id = ? AND run_id = ? ORDER BY seq')
      .all(ctx.workspaceId, r.id) as Record<string, unknown>[];
    const claimRows = ctx.store.db
      .prepare(
        `SELECT l.item_id, l.claim_id, l.payment_id, p.status AS payment_status FROM payroll_net_pay_claims l
           LEFT JOIN payment p ON p.workspace_id = l.workspace_id AND p.id = l.payment_id
          WHERE l.workspace_id = ? AND l.run_id = ?`,
      )
      .all(ctx.workspaceId, r.id) as { item_id: string; claim_id: string; payment_id: string | null; payment_status: string | null }[];
    const claimByItem = new Map(claimRows.map((c) => [c.item_id, { claimId: c.claim_id, paymentId: c.payment_id, paymentStatus: c.payment_status }]));
    return {
      runId: r.id,
      runMonth: r.run_month,
      bankAccountId: r.bank_account_id,
      executionDate: r.execution_date,
      executionReason: r.execution_reason,
      supplementaryReason: r.supplementary_reason ?? null,
      totalNetMinor: r.total_net_minor,
      totalOffsetMinor: r.total_offset_minor,
      totalSpesenMinor: r.total_spesen_minor,
      fileTotalMinor: r.file_total_minor,
      nbOfTxs: r.nb_of_txs,
      msgId: r.msg_id,
      entryId: r.entry_id,
      painFileId: r.pain_file_id,
      listFileId: r.list_file_id,
      status: isReversed(ctx, r.entry_id) ? 'reversed' : 'standing',
      actor: r.actor,
      createdAt: r.created_at,
      transfers: items.map((it) => ({
        seq: it.seq,
        employeeId: it.employee_id,
        kind: it.kind,
        creditorName: it.creditor_name,
        creditorIban: it.creditor_iban,
        amountMinor: it.amount_minor,
        reference: it.reference,
        ...(claimByItem.has(it.id as string) ? { claim: claimByItem.get(it.id as string) } : {}),
      })),
    };
  });
  const advanceRows = ctx.store.db
    .prepare(
      `SELECT a.*, e.first_name, e.last_name FROM payroll_advances a
         JOIN employee e ON e.id = a.employee_id AND e.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? ORDER BY a.paid_on DESC, a.created_at DESC, a.id DESC`,
    )
    .all(ctx.workspaceId) as (Record<string, unknown> & { id: string; employee_id: string; entry_id: string; first_name: string; last_name: string })[];
  const advances = advanceRows.map((a) => ({
    advanceId: a.id,
    employeeId: a.employee_id,
    employeeName: `${a.first_name} ${a.last_name}`.trim(),
    amountMinor: a.amount_minor,
    openMinor: isReversed(ctx, a.entry_id) ? 0 : (openAdvances(ctx, a.employee_id).find((o) => o.id === a.id)?.open ?? 0),
    paidOn: a.paid_on,
    entryId: a.entry_id,
    painFileId: a.pain_file_id,
    status: isReversed(ctx, a.entry_id) ? 'reversed' : 'standing',
  }));
  return ok({ runs, total: runs.length, advances });
}

// --- payroll_advance_post ------------------------------------------------------------------------------

export interface PayrollAdvancePostInput {
  employeeId: string;
  amountMinor: number;
  date: string;
  bankAccountId: string;
  confirm?: boolean;
  idempotencyKey: string;
}

/**
 * Pay a salary advance (lo-pay-advance): preview, then ONE A02 entry Debit `payroll.advance_account` / Credit
 * the bank, a one-transfer pain.001 to the person's salary IBAN, and a `payroll_advances` row the next net-pay
 * run offsets. Off by default (`payroll.advances=off`).
 */
export function payrollAdvancePost(ctx: WorkspaceContext, input: PayrollAdvancePostInput): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  const idem = key(input.idempotencyKey);
  if (idem === null) return err('invalid_input', { field: 'idempotencyKey' });
  if (getSetting<string>(ctx, 'payroll.advances') !== 'on') {
    return err('advances_off', { setting: 'payroll.advances', reason: 'salary advances are off; a person switches payroll.advances on' });
  }
  if (input.confirm === true) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, JSON.stringify(['payroll_advance_post', idem]), 'payroll_advance_post');
    if (replayed !== undefined) return replayed;
  }
  const employee = readEmployee(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { field: 'employeeId', employeeId: input.employeeId ?? null });
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_amount', { amountMinor: input.amountMinor ?? null });
  if (typeof input.date !== 'string' || !DATE_RE.test(input.date)) return err('invalid_input', { field: 'date' });
  const profile = currentProfile(ctx, employee.id);
  if (profile === undefined) {
    return err('needs_employee_iban', { employees: [{ employeeId: employee.id, employeeName: employeeName(employee) }] });
  }
  const account = debitAccount(ctx, input.bankAccountId);
  if ('ok' in account) return account;
  const advanceNumber = getSetting<string>(ctx, 'payroll.advance_account');
  const advanceAccount = accountByNumber(ctx, advanceNumber, 'payroll.advance_account');
  if (typeof advanceAccount !== 'string') return advanceAccount;

  const name = employeeName(employee);
  const preview = {
    employeeId: employee.id,
    employeeName: name,
    creditorIban: profile.iban,
    amountMinor: input.amountMinor,
    date: input.date,
    bankAccountId: account.bankAccountId,
    posting: [
      { accountNumber: advanceNumber, debitMinor: input.amountMinor },
      { accountId: account.ledgerAccountId, creditMinor: input.amountMinor },
    ],
  };
  if (input.confirm !== true) return ok({ preview });

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, JSON.stringify(['payroll_advance_post', idem]), 'payroll_advance_post', () => {
      const advanceId = ctx.ids.next('pad');
      const at = ctx.clock.now();
      const msgId = mintFrozenReference(compactReference('M', advanceId), takenAnywhere(ctx, 'msg_id'));
      const xml = renderChecked(
        frozenForRenderer(
          {
            msgId,
            pmtInfId: compactReference('P', advanceId),
            debtorName: debtorName(ctx),
            debtorIban: account.iban,
            creDtTm: at,
            executionDate: input.date,
            bankAccountId: account.bankAccountId,
          },
          [{ instrId: compactReference('I', advanceId), endToEndId: compactReference('E', advanceId), seq: 1, amountMinor: input.amountMinor, creditorIban: profile.iban, creditorName: name, reference: 'Lohnvorschuss' }],
        ),
        input.amountMinor,
      );
      const posted = postEntryInternalChecked(ctx, {
        date: input.date,
        description: `Lohnvorschuss ${name}`,
        ref: msgId,
        lines: [
          { account: advanceAccount, debit: input.amountMinor },
          { account: account.ledgerAccountId, credit: input.amountMinor },
        ],
        source: NET_PAY_SOURCE,
        idempotencyKey: `payroll_advance_post:${advanceId}`,
      }, 'payroll_advance_post_internal');
      if (!posted.ok) throw new PayoutAbort(posted);
      const entryId = (posted as unknown as { entryId: string }).entryId;
      const uploaded = uploadFile(ctx, {
        contentBase64: Buffer.from(xml, 'utf8').toString('base64'),
        mime: 'application/xml',
        filename: `pain001-lohnvorschuss-${input.date}.xml`,
        title: `Lohnvorschuss ${input.date}`,
      });
      if (!uploaded.ok) throw new PayoutAbort(uploaded);
      const painFileId = (uploaded as unknown as { file: { id: string } }).file.id;
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_advances
             (id, workspace_id, employee_id, amount_minor, paid_on, bank_account_id, creditor_iban, msg_id, entry_id, pain_file_id,
              idempotency_key, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(advanceId, ctx.workspaceId, employee.id, input.amountMinor, input.date, account.bankAccountId, profile.iban, msgId, entryId, painFileId, idem, ctx.actor, at);
      const linked = linkFile(ctx, { fileId: painFileId, entityKind: 'payroll_advance', entityId: advanceId });
      if (!linked.ok) throw new PayoutAbort(linked);
      retainFile(ctx, painFileId, input.date);
      ctx.audit.record({ entityKind: 'payroll_advance', entityId: advanceId, action: 'create', actor: ctx.actor, at });
      return ok({
        advanceId,
        entryId,
        painFileId,
        filename: `pain001-lohnvorschuss-${input.date}.xml`,
        xmlBase64: Buffer.from(xml, 'utf8').toString('base64'),
        transmitted: false,
        advance: preview,
      });
    }),
  );
}
