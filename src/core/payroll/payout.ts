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
 * THE SUM RULE. The file total equals the net-pay list total minus the offsets (advances, and from L4 claims) plus the
 * amounts owed back on a claim (L4) the preview shows, plus Spesen, and nothing else: a split and a garnishment only re-route a person's amount. The engine asserts it twice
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
import { getSetting } from '../settings/settings.js';
import { SUMMARY_MARKER, payrollGlDetail } from './glDetail.js';
import { settingDef } from '../settings/registry.js';
import { uploadFile, linkFile, getFileContent, setFileRetention, storedFileRow } from '../files/index.js';
import { getCompanyProfile } from '../setup/companyProfile.js';
import { applySavedView } from '../customization/views.js';
import { reimburseClaim } from '../hr/claims.js';
import { plannedOffsetAfter } from '../hr/advances.js';
import type { ClaimReimburseInput } from '../hr/claims.js';
import { postingChain } from '../assets/reversal.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { createHash } from 'node:crypto';
import { writeRunClaims, writeRunClaimMoves, providerBookedClaim, openClaimsOf } from './netClaims.js';
import type { CarriedLine } from './netClaims.js';
import { monthPayments, settledWages } from './settledWages.js';
import { correctionPayments, runOfRow } from './runLinks.js';
import type { NetPaySource } from './runLinks.js';
import { advanceStates, overKept, overKeptWarning } from './advanceState.js';
import { byAccount } from './claimAccounts.js';
import { planOffsets, garnishOf, garnishOfMonth } from './offsets.js';
import { resentBy, returnedLeft } from './resendChain.js';
import type { ClaimShare, PersonOffsets } from './offsets.js';
import { deductionOrder } from './deductionOrder.js';
import { storedPayFileRefusal } from './payFileRefusal.js';
import type { DeductionRow } from './deductionOrder.js';
import { effectivePayrollMode } from './mode.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { MONTH_GUARD_RUN_KINDS } from './payoutSchema.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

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
  existenzminimum_minor: number | null;
  garnish_floor_minor: number | null;
  garnish_until: string | null;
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
            // US-Q02.14: shown only when set, so a profile without them reads as before.
            ...(p.garnish_floor_minor !== null ? { floorMinor: p.garnish_floor_minor } : {}),
            ...(p.garnish_until !== null ? { until: p.garnish_until } : {}),
          },
    ...(p.existenzminimum_minor !== null ? { existenzminimumMinor: p.existenzminimum_minor } : {}),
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
  /** US-Q02.14: everything above this amount goes to the payee. Instead of `amountMinor` or `shareBp`. */
  floorMinor?: number;
  /** The last day the order holds (YYYY-MM-DD). Left out keeps the day of an order to the same IBAN, null ends it. */
  until?: string | null;
  reference?: string;
}

export interface PayoutProfileSetInput {
  employeeId: string;
  iban: string;
  personnelRef?: string;
  splitIban?: string;
  splitShareBp?: number;
  garnishment?: GarnishmentInput | null;
  /**
   * US-Q02.13: the part of the net no offset may touch under `payroll.offset_cap = existenzminimum`, from the
   * Betreibungsamt's order or the canton's figure. Left out keeps the figure on file, null removes it (R-L71).
   */
  existenzminimumMinor?: number | null;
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

  let garnish: { payee: string; iban: string; amount: number | null; share: number | null; floor: number | null; until: string | null | undefined; reference: string | null } | null = null;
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
    const hasFloor = g.floorMinor !== undefined;
    if ([hasAmount, hasShare, hasFloor].filter(Boolean).length !== 1) return err('invalid_input', { field: 'garnishment', reason: 'give exactly one of amountMinor, shareBp or floorMinor' });
    if (hasFloor && (!Number.isInteger(g.floorMinor) || (g.floorMinor as number) < 0)) return err('invalid_input', { field: 'garnishment.floorMinor' });
    if (g.until !== undefined && g.until !== null && (typeof g.until !== 'string' || !isCalendarDay(g.until))) return err('invalid_input', { field: 'garnishment.until', reason: 'the last day of the order, YYYY-MM-DD' });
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
      floor: hasFloor ? (g.floorMinor as number) : null,
      until: g.until,
      reference: g.reference?.trim() || null,
    };
  }

  if (input.existenzminimumMinor !== undefined && input.existenzminimumMinor !== null && (!Number.isInteger(input.existenzminimumMinor) || input.existenzminimumMinor <= 0)) {
    return err('invalid_input', { field: 'existenzminimumMinor', reason: 'a positive amount in Rappen, or null to remove it' });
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
    // R-L71: a caller that does not know these two fields must not drop them with a new version.
    const existenzminimum = input.existenzminimumMinor === undefined ? (previous?.existenzminimum_minor ?? null) : input.existenzminimumMinor;
    const until = garnish === null ? null : garnish.until !== undefined ? garnish.until : previous?.garnish_iban === garnish.iban ? previous.garnish_until : null;
    const id = ctx.ids.next('ppp');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_payout_profiles
           (id, workspace_id, employee_id, version, iban, personnel_ref, split_iban, split_share_bp, garnish_payee_name,
            garnish_iban, garnish_amount_minor, garnish_share_bp, garnish_reference, existenzminimum_minor, garnish_floor_minor,
            garnish_until, reason, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, ctx.workspaceId, employee.id, (previous?.version ?? 0) + 1, main.iban, personnelRef, splitIban, splitShareBp,
        garnish?.payee ?? null, garnish?.iban ?? null, garnish?.amount ?? null, garnish?.share ?? null, garnish?.reference ?? null,
        existenzminimum, garnish?.floor ?? null, until, reason, ctx.actor, at,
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

/** B1: the link the plan was made on must still stand when the act is booked; another connection may have moved it. */
function assertSameLink(ctx: WorkspaceContext, planned: DebitAccount): void {
  const now = debitAccount(ctx, planned.bankAccountId);
  if ('ok' in now) throw new PayoutAbort(now);
  if (now.ledgerAccountId !== planned.ledgerAccountId) throw new PayoutAbort(err('needs_bank_account', { reason: 'link_changed', hint: 'the bank account was linked to another ledger account meanwhile; run the preview again' }));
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

/**
 * The last day on or before `date` that is not a weekend, not a listed bank holiday and, under `sic`, a day SIX SIC
 * clears: the mirror of `nextBankDay` for `payroll.pay_day_roll = previous` (li-run-schedule, D282 point 3).
 */
export function previousBankDay(date: string, holidays: { recurring: Set<string>; dated: Set<string> }, calendar: PayDayCalendar): string {
  const closed = (day: string): boolean => {
    const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
    return dow === 0 || dow === 6 || holidays.dated.has(day) || holidays.recurring.has(day.slice(5)) || (calendar === 'sic' && !isBankingDay('SIC', day));
  };
  const d = new Date(`${date}T00:00:00Z`);
  // A bounded walk, as in `nextBankDay`.
  for (let i = 0; i < 400 && closed(d.toISOString().slice(0, 10)); i += 1) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * `payroll.pay_day_roll` (li-run-schedule, D282 point 3): where a pay day that is no bank day moves. `previous`
 * (default): the bank day before, so the salary never slips into the next month (OR 323 Abs. 1: the wage is due at
 * the end of the month); when the day before would leave the month (a pay day early in the month after a closing
 * run), the next bank day of the same month. `next`: the bank day after, the behaviour before 17.12.2026, which may
 * cross into the next month and then says so (`pay_day_next_month`).
 */
export type PayDayRoll = 'previous' | 'next';

/** Day `payroll.pay_day` of the run month, clamped to the month end, rolled to a bank day per `payroll.pay_day_roll`. */
export function payDateFor(ctx: WorkspaceContext, runMonth: string): string {
  const day = getSetting<number>(ctx, 'payroll.pay_day');
  const [y, m] = runMonth.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const holidays = parseBankHolidays(getSetting<string>(ctx, 'payroll.bank_holidays')) ?? { recurring: new Set<string>(), dated: new Set<string>() };
  const calendar: PayDayCalendar = getSetting<string>(ctx, 'payroll.pay_day_calendar') === 'own_list' ? 'own_list' : 'sic';
  const target = `${runMonth}-${String(Math.min(day, last)).padStart(2, '0')}`;
  const roll: PayDayRoll = getSetting<string>(ctx, 'payroll.pay_day_roll') === 'next' ? 'next' : 'previous';
  if (roll === 'next') return nextBankDay(target, holidays, calendar);
  const before = previousBankDay(target, holidays, calendar);
  if (before.slice(0, 7) === runMonth) return before;
  const after = nextBankDay(target, holidays, calendar);
  // A month with no bank day at all cannot exist under any real calendar; the date before stays the answer then.
  return after.slice(0, 7) === runMonth ? after : before;
}

// --- Advances (lo-pay-advance) -------------------------------------------------------------------------

/**
 * Whether a posted reversal ever named the entry, §H-TENANT. NOT whether it stands (that is `isLiveNow`, R-L23): used
 * only to tell a REVIVED run (reversed, then its reversal reversed) for the warning `run_revived`.
 */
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
  /**
   * US-Q02.13: a person lifts `payroll.offset_cap` for THIS person's open claims in this run (a claim for damage done on
   * purpose, OR 323b Abs. 2), with the reason. Audited; never an agent, never an advance (R-L69).
   */
  offsetUnlimitedReason?: string;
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
    // A line of 0 or below reads; whether it stops the run is `payroll.zero_net` / `payroll.negative_net`.
    if (!/^-?\d+$/.test(net)) return err('invalid_amount', { row: n + 2, value: net, reason: 'net_rappen is an integer in Rappen' });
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
  /**
   * D281 (loh-run-release): release a run another person prepared while `payroll.run_release_by_other` was on.
   * Give it with runMonth and bankAccountId (they must match the prepared run) and nothing of the list: the run is
   * recomputed from the prepared input and must come out exactly as prepared. Without confirm it previews.
   */
  releaseRequestId?: string;
  /** With `releaseRequestId`: withdraw the prepared run instead of releasing it (a stale or wrong list). */
  withdraw?: boolean;
  /**
   * US-Q02.21 (lohn-8): pay transfers the bank sent back again, each named with the entry its money came back with.
   * Instead of a list: the amounts are those of the returned transfers, the IBANs those recorded today.
   */
  resend?: ResendInput[];
  /** US-Q02.12: the preview also shows each person's steps from net to transfer (`deductionOrder`). */
  showSteps?: boolean;
  confirm?: boolean;
  idempotencyKey: string;
}

export interface ResendInput {
  /** The returned transfer (`transferId` of `list_payroll_net_pay_runs`). */
  transferId: string;
  /** The entry that booked the returned money: Debit the bank, Credit `payroll.net_pay_account`. */
  returnedEntryId: string;
  /**
   * What the payment is: the person, the amount and the IBAN it goes to, as the preview shows them. Asked with `confirm`,
   * compared when given: whoever approves or releases sees whom and what they pay, and a changed IBAN is not paid unseen.
   */
  employeeId?: string;
  amountMinor?: number;
  iban?: string;
}

/** A run prepared under `payroll.run_release_by_other = on`, waiting for another person's release. */
interface ReleaseRequestRow {
  id: string;
  run_month: string;
  bank_account_id: string;
  input_json: string;
  plan_sha256: string;
  total_net_minor: number;
  file_total_minor: number;
  actor: string;
  created_at: string;
}

export function readReleaseRequest(ctx: WorkspaceContext, id: string): ReleaseRequestRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM payroll_net_pay_requests WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as ReleaseRequestRow | undefined;
}

function releaseOf(ctx: WorkspaceContext, requestId: string): { run_id: string | null; actor: string; kind: string } | undefined {
  return ctx.store.db.prepare('SELECT run_id, actor, kind FROM payroll_net_pay_releases WHERE workspace_id = ? AND request_id = ?').get(ctx.workspaceId, requestId) as
    | { run_id: string | null; actor: string; kind: string }
    | undefined;
}

/** The idempotency scope of a release or withdrawal, apart from the preparer's own key (a reused key never replays the prepare). */
const releaseKey = (idem: string): string => JSON.stringify(['payroll_net_pay_release', idem]);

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
  /** L4: shown only when the run takes or adds something for a claim. */
  claimOffsetMinor?: number;
  refundMinor?: number;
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
  total_refund_minor: number;
  file_total_minor: number;
  nb_of_txs: number;
  msg_id: string | null;
  entry_id: string;
  pain_file_id: string | null;
  list_file_id: string | null;
  actor: string;
  created_at: string;
}

/** A standing run of a month: a net-pay run or a claim-only run (R-L21), with whether it was revived. */
interface StandingRun {
  id: string;
  kind: 'net_pay' | 'claim_only';
  entry_id: string;
  created_at: string;
  /** A posted reversal named its entry and a reversal of that reversal revived it (R-L23, `run_revived`). */
  revived: boolean;
  /** 1 for a run that pays returned transfers again (US-Q02.21). */
  resend: number;
}

/**
 * The runs of a month that still stand: their entry is live now (Lohn ruling R-L13, r6 critic M5: a reversed entry is
 * dead, a reversed reversal revives it, at any depth; `isLiveNow`, `src/core/ledger/reversalChain.ts`). Both run
 * tables (R-L21): a standing claim-only run counts as a run of its month exactly as a net-pay run of the same kind
 * does, and only the kinds the guard counts (`MONTH_GUARD_RUN_KINDS`, R-L25); every net-pay run is one of them today.
 */
function standingRuns(ctx: WorkspaceContext, runMonth: string): StandingRun[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.id, 'net_pay' AS kind, r.entry_id, r.created_at,
              EXISTS (SELECT 1 FROM payroll_net_pay_items i WHERE i.workspace_id = r.workspace_id AND i.run_id = r.id AND i.resends_item_id IS NOT NULL) AS resend
         FROM payroll_net_pay_runs r WHERE r.workspace_id = ? AND r.run_month = ?
       UNION ALL
       SELECT id, 'claim_only' AS kind, entry_id, created_at, 0 AS resend FROM payroll_net_claim_runs
        WHERE workspace_id = ? AND run_month = ? AND run_kind IN (${MONTH_GUARD_RUN_KINDS.map((k) => `'${k}'`).join(', ')})
       ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId, runMonth, ctx.workspaceId, runMonth) as { id: string; kind: 'net_pay' | 'claim_only'; entry_id: string; created_at: string; resend: number }[];
  const corrections = correctionPayments(ctx);
  return rows.filter((r) => !corrections.has(r.id) && isLiveNow(ctx, r.entry_id)).map((r) => ({ ...r, revived: isReversed(ctx, r.entry_id) }));
}

/**
 * R-L23: a revived run that makes two standing runs of one month under `payroll.net_pay_once_per = month` is named,
 * with every standing run of the month, so the person reverses one of them. Null when there is none.
 */
function runRevivedWarning(all: readonly StandingRun[], runMonth: string): Record<string, unknown> | null {
  // A returned transfer paid again is no second run of the month (US-Q02.21).
  const standing = all.filter((r) => r.resend === 0);
  if (standing.length < 2 || !standing.some((r) => r.revived)) return null;
  return {
    code: 'run_revived',
    runMonth,
    revivedRunIds: standing.filter((r) => r.revived).map((r) => r.id),
    runIds: standing.map((r) => r.id),
    hint: 'a reversed run stands again because its reversal was reversed: two runs of the month stand; reverse one of them with reverse_entry',
  };
}

/**
 * Critic 25.11: a supplementary run pays only people whose wage of the month no standing run settled, in whatever way
 * (`settledWages`, R-L87: wired, kept for an advance or a claim, carried as a claim). Anyone else is a refusal naming
 * them, never a second wage.
 */
function alreadyPaid(ctx: WorkspaceContext, runMonth: string, standing: readonly StandingRun[], plans: readonly { employeeId: string; employeeName: string }[]): Result | undefined {
  // A correction computed in TILL may have paid somebody the month left out.
  const counted = new Set([...standing.map((r) => r.id), ...correctionPayments(ctx)]);
  const paid = new Map<string, string>();
  for (const w of settledWages(ctx, { runMonth })) if (counted.has(w.runId) && !paid.has(w.employeeId)) paid.set(w.employeeId, w.runId);
  const twice = plans.filter((p) => paid.has(p.employeeId)).map((p) => ({ employeeId: p.employeeId, employeeName: p.employeeName, runId: paid.get(p.employeeId) as string }));
  if (twice.length === 0) return undefined;
  return err('employee_already_paid', { employees: twice, hint: 'a supplementary run pays only people the month\'s standing runs left out; a transfer the bank sent back is paid again with resend' });
}

/**
 * Preview, then (with `confirm:true`) write ONE net-pay run: the payment file through A18's renderer, stored
 * in E00 and linked to the run, and ONE A02 entry: Debit the net-pay clearing account with the list total,
 * Credit the advance account with the offsets, Credit the bank with the file total.
 */
/**
 * The in-house flag (US-Q02.9, R-L27, R-L38): it is never an input of the MCP verb. A call whose input or any of whose
 * lines carries one of these keys is refused `invalid_input`, so a hand-off list can never switch the claim on behind
 * `payroll.negative_net` and `payroll.claim_only_list`. It stays a guard only and records nothing in-house: the
 * claim-only run is hand-off only (R-L38), and an in-house run writes its own net-pay run row (L7).
 */
export const INHOUSE_FLAG_KEYS = ['inhouse', 'inhouseClaim', 'inhouseRunId'] as const;

function carriesInhouseFlag(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  for (const k of INHOUSE_FLAG_KEYS) if (Object.prototype.hasOwnProperty.call(value, k)) return k;
  return null;
}

/** `source`: the run computed in TILL whose net wages these are; only the in-house pay step names one (`payroll_run_pay`). */
export function payrollNetPay(ctx: WorkspaceContext, input: PayrollNetPayInput, source?: NetPaySource): Result {
  const denied = requirePayroll(ctx);
  if (denied) return denied;
  const idem = key(input.idempotencyKey);
  if (idem === null) return err('invalid_input', { field: 'idempotencyKey' });
  const flagged = carriesInhouseFlag(input);
  if (flagged !== null) return err('invalid_input', { field: flagged, reason: 'the in-house flag is internal to the in-house pay step; it is not an input of payroll_net_pay' });
  if (Array.isArray(input.lines)) {
    for (const [i, line] of input.lines.entries()) {
      const k = carriesInhouseFlag(line);
      if (k !== null) return err('invalid_input', { field: `lines[${i}].${k}`, reason: 'the in-house flag is internal to the in-house pay step; it is not an input of payroll_net_pay' });
    }
  }
  if (input.releaseRequestId !== undefined) return releaseNetPayRun(ctx, input, idem, source);
  return netPayRun(ctx, input, idem, null, source);
}

/**
 * D281 (loh-run-release, F6): a person releases a run another person prepared. A governed seat never releases
 * (`person_only`); under `payroll.run_release_by_other = on` the person who prepared it is refused
 * (`release_by_creator`). The prepared input is run again and must give exactly the prepared plan (the same
 * people, amounts, IBANs and pay date), or the release is refused (`release_plan_changed`): the release is bound to
 * the file it makes.
 */
function releaseNetPayRun(ctx: WorkspaceContext, input: PayrollNetPayInput, idem: string, source?: NetPaySource): Result {
  if (typeof input.releaseRequestId !== 'string' || input.releaseRequestId === '') return err('invalid_input', { field: 'releaseRequestId' });
  if (input.lines !== undefined || input.fileRef !== undefined || input.resend !== undefined || input.controlTotalMinor !== undefined || input.executionDate !== undefined || input.supplementary !== undefined) {
    return err('invalid_input', { field: 'releaseRequestId', reason: 'a release names only the prepared run (releaseRequestId, runMonth, bankAccountId)' });
  }
  if (input.withdraw !== undefined && typeof input.withdraw !== 'boolean') return err('invalid_input', { field: 'withdraw' });
  if (input.confirm === true) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, releaseKey(idem), 'payroll_net_pay');
    if (replayed !== undefined) return storedPayFileRefusal(ctx, replayed) ?? replayed;
    if (input.withdraw !== true && isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'a person releases a net-pay run; an agent may prepare one' });
  }
  const request = readReleaseRequest(ctx, input.releaseRequestId);
  if (request === undefined) return err('not_found', { releaseRequestId: input.releaseRequestId });
  // Lohn L7: the payment of a run computed in TILL is released through that run, whose frozen lines say who owes what.
  const preparedFor = runOfRow(ctx, 'pay_request', request.id);
  if (preparedFor !== (source?.runId ?? null)) {
    return preparedFor === null
      ? err('release_mismatch', { releaseRequestId: request.id, reason: 'this payment was prepared from a list, not from a payroll run' })
      : err('owned_by', { verb: 'payroll_run_pay', runId: preparedFor, releaseRequestId: request.id, hint: 'this payment belongs to a payroll run computed in TILL: payroll_run_pay releases or withdraws it' });
  }
  if (input.runMonth !== request.run_month || input.bankAccountId !== request.bank_account_id) {
    return err('release_mismatch', { releaseRequestId: request.id, runMonth: request.run_month, bankAccountId: request.bank_account_id, reason: 'runMonth and bankAccountId must be the prepared run\'s' });
  }
  const released = releaseOf(ctx, request.id);
  if (released !== undefined && released.kind === 'withdraw') return err('release_withdrawn', { releaseRequestId: request.id, withdrawnBy: released.actor });
  if (released !== undefined) {
    // R-L25: a released claim-only list has no net-pay run; its claim-only run names the request.
    const claimRun = released.run_id === null ? claimRunOfRequest(ctx, request.id) : undefined;
    return err('already_released', { releaseRequestId: request.id, runId: released.run_id, ...(claimRun !== undefined ? { claimRunId: claimRun } : {}), releasedBy: released.actor });
  }
  if (input.withdraw === true) return withdrawNetPayRun(ctx, request, input.confirm === true, idem);
  // A prepared run exists only because a second person had to release it when it was prepared. Switching the
  // setting off afterwards does not let its preparer release it (critic r1: the payer could weaken four-eyes).
  if (samePerson(ctx.store, ctx.workspaceId, request.actor, ctx.actor)) {
    return err('release_by_creator', { releaseRequestId: request.id, hint: 'another person releases this run' });
  }
  const prepared = JSON.parse(request.input_json) as PayrollNetPayInput;
  return netPayRun(ctx, { ...prepared, ...(input.confirm === true ? { confirm: true } : { confirm: false }), idempotencyKey: input.idempotencyKey }, idem, request, source);
}

/** The claim-only run a release of a prepared request made (R-L25), if any. */
function claimRunOfRequest(ctx: WorkspaceContext, requestId: string): string | undefined {
  return (ctx.store.db.prepare('SELECT id FROM payroll_net_claim_runs WHERE workspace_id = ? AND request_id = ?').get(ctx.workspaceId, requestId) as { id: string } | undefined)?.id;
}

/**
 * Withdraw a prepared run nobody released yet (a stale or wrong list): it can never be released afterwards. The
 * preparer or any person holding `pay` may withdraw; an agent may too, since withdrawing pays nothing. Append-only:
 * the withdrawal is a row in `payroll_net_pay_releases` with kind `withdraw`, the request row stays.
 */
function withdrawNetPayRun(ctx: WorkspaceContext, request: ReleaseRequestRow, confirm: boolean, idem: string): Result {
  if (!confirm) return ok({ preview: { withdraw: request.id, runMonth: request.run_month, totalNetMinor: request.total_net_minor, preparedBy: request.actor } });
  return ctx.store.rememberIdempotent(ctx.workspaceId, releaseKey(idem), 'payroll_net_pay', () => {
    const at = ctx.clock.now();
    ctx.store.db
      .prepare("INSERT INTO payroll_net_pay_releases (id, workspace_id, request_id, run_id, actor, kind, created_at) VALUES (?, ?, ?, NULL, ?, 'withdraw', ?)")
      .run(ctx.ids.next('pnl'), ctx.workspaceId, request.id, ctx.actor, at);
    ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: request.id, action: 'withdraw', actor: ctx.actor, at });
    return ok({ withdrawn: true, releaseRequestId: request.id, runMonth: request.run_month });
  });
}

/** A decision only a person takes (R-L69, R-L72): the refusal for a governed seat, also before its call is drafted. */
export function personsPayoutField(ctx: WorkspaceContext, field: string): Result | undefined {
  if (!isGovernedSeat(ctx.store, ctx.actor)) return undefined;
  return err('person_only', { field, reason: 'a person gives this reason, never an agent' });
}

/** US-Q02.12: one person's steps from net to transfer, in the fixed order. */
function stepsOf(p: PersonPlan): DeductionRow[] {
  return deductionOrder(p.netMinor, [
    { step: 'advance', amountMinor: p.advanceOffsetMinor },
    { step: 'offset', amountMinor: p.claimOffsetMinor ?? 0 },
    { step: 'garnishment', amountMinor: p.garnishMinor },
    { step: 'split', amountMinor: p.splitMinor },
  ]);
}

/** What a run says about its offsets, refunds and garnishments (L4): warnings are appended, the info is returned. */
function offsetNotes(
  ctx: WorkspaceContext,
  plans: readonly PersonPlan[],
  offsets: ReadonlyMap<string, PersonOffsets>,
  garnishNothing: readonly { employeeId: string; employeeName: string; reason: 'ended' | 'below_floor' }[],
  warnings: Record<string, unknown>[],
): Record<string, unknown>[] {
  const named = plans.map((p) => ({ employeeId: p.employeeId, employeeName: p.employeeName, planned: offsets.get(p.employeeId) as PersonOffsets }));
  const people = (of: typeof named): { employeeId: string; employeeName: string }[] => of.map(({ employeeId, employeeName: n }) => ({ employeeId, employeeName: n }));
  const missing = named.filter((n) => n.planned.basisMissing);
  if (missing.length > 0) {
    warnings.push({ code: 'offset_basis_missing', employees: people(missing), setting: 'payroll.offset_cap', hint: 'nothing was deducted: enter the Existenzminimum in the payout profile (payroll_payout_profile_set, existenzminimumMinor)' });
  }
  const excess = named.flatMap((n) => n.planned.excessWriteoffs.map((e) => ({ employeeId: n.employeeId, ...e })));
  if (excess.length > 0) warnings.push({ code: 'claim_writeoff_excess', claims: excess, hint: 'a write-off stands beyond what remains of the claim; it is not owed to the person and not paid out: reverse the write-off with reverse_entry' });
  if (garnishNothing.length > 0) warnings.push({ code: 'garnishment_zero', employees: garnishNothing, hint: 'below_floor: the wage is not above the floor. ended: the last day of the order has passed' });
  const offset = named.filter((n) => n.planned.claims.length > 0);
  if (offset.length === 0) return [];
  // r5 critic LOW g: outside in-house payroll the payroll program may have deducted the same claim already.
  if (effectivePayrollMode(ctx) !== 'inhouse') {
    warnings.push({ code: 'claim_offset_on_handoff', employees: people(offset), setting: 'payroll.claim_offset', hint: 'the net comes from your payroll program: if it already deducted the claim, the person pays twice; then settle the claim as provider_carried instead' });
  }
  if (getSetting<string>(ctx, 'payroll.offset_cap') !== 'none') return [];
  return [{ code: 'offset_uncapped', employees: people(offset), setting: 'payroll.offset_cap', reason: 'OR 323b Abs. 2 lets an employer deduct a claim only from the part of the wage that can be seized' }];
}

/** The run itself: preview, prepare (release on) or write. `release` is the prepared run being released. */
/** Asked when an agent drafts the payment of a returned wage: what nobody could approve is never queued. */
export function prevalidateResend(ctx: WorkspaceContext, input: PayrollNetPayInput): Result | undefined {
  if (input.resend === undefined || input.releaseRequestId !== undefined) return undefined;
  const looked = requirePayroll(ctx) ?? (getSetting<string>(ctx, 'payroll.pay_net') === 'on' ? resendRun(ctx, { ...input, confirm: false }, '', null, true) : netPayRun(ctx, input, '', null));
  return looked.ok ? undefined : looked;
}

function netPayRun(ctx: WorkspaceContext, input: PayrollNetPayInput, idem: string, release: ReleaseRequestRow | null, source?: NetPaySource): Result {
  if (typeof input.runMonth !== 'string' || !MONTH_RE.test(input.runMonth)) return err('invalid_input', { field: 'runMonth', reason: 'YYYY-MM' });
  if (getSetting<string>(ctx, 'payroll.pay_net') !== 'on') {
    return err('net_pay_off', { setting: 'payroll.pay_net', reason: 'paying net wages is off; a person switches payroll.pay_net on once every IBAN is recorded' });
  }

  if (input.confirm === true && release === null) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, JSON.stringify(['payroll_net_pay', idem]), 'payroll_net_pay');
    if (replayed !== undefined) return storedPayFileRefusal(ctx, replayed) ?? replayed;
  }

  if (input.resend !== undefined) return resendRun(ctx, input, idem, release);

  const hasLines = Array.isArray(input.lines);
  const hasFile = typeof input.fileRef === 'string' && input.fileRef.length > 0;
  if (hasLines === hasFile) return err('invalid_input', { field: 'lines/fileRef', reason: 'give exactly one of lines[], fileRef or resend[]' });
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
  const resolved: { employee: EmployeeRow; profile: ProfileRow; netMinor: number; unlimitedReason?: string }[] = [];
  const skippedLines: { line: number; employeeId: string; employeeName: string; netMinor: number; reason: 'zero_net' | 'negative_net' }[] = [];
  // Lohn US-Q02.9 (slice L1c): the negative nets carried as a claim under `payroll.negative_net = carry_forward`.
  const carried: CarriedLine[] = [];
  for (const [i, line] of raw.entries()) {
    if (line === null || typeof line !== 'object') return err('invalid_input', { field: `lines[${i}]` });
    if (!Number.isInteger(line.netMinor)) return err('invalid_amount', { line: i, netMinor: line.netMinor ?? null });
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
    let unlimitedReason: string | undefined;
    if (line.offsetUnlimitedReason !== undefined) {
      unlimitedReason = typeof line.offsetUnlimitedReason === 'string' ? line.offsetUnlimitedReason.trim().slice(0, 500) : '';
      if (unlimitedReason === '') return err('invalid_input', { field: `lines[${i}].offsetUnlimitedReason`, reason: 'why this claim may be deducted without the limit' });
      const forPerson = personsPayoutField(ctx, 'offsetUnlimitedReason');
      if (forPerson !== undefined) return forPerson;
    }
    if (seen.has(employee.id)) return err('duplicate_line', { line: i, employeeId: employee.id, reason: 'one line per person and run' });
    seen.add(employee.id);
    // D282 point 3 (li-net-zero): a line of 0 or below is never a transfer. Under `skip` it is left out and named;
    // under `refuse` it stops the run, as before. Checked before the IBAN: a person paid nothing needs none.
    if (source !== undefined && line.netMinor < 0) {
      const always = source.alwaysOwed.get(employee.id) ?? { amountMinor: 0, lineKind: 'negative_net' as const };
      const open = -line.netMinor - always.amountMinor;
      const mode = getSetting<string>(ctx, 'payroll.negative_net');
      if (open > 0 && mode === 'refuse') {
        return err('negative_net', { line: i, employeeId: employee.id, netMinor: -open, setting: 'payroll.negative_net', reason: 'a negative net is never transferred; carry_forward records it as a claim, skip leaves it open' });
      }
      const recorded = always.amountMinor + (mode === 'carry_forward' ? open : 0);
      if (recorded > 0) carried.push({ employeeId: employee.id, employeeName: employeeName(employee), netMinor: -recorded, lineKind: open > 0 && mode === 'carry_forward' ? 'negative_net' : always.lineKind });
      if (recorded < -line.netMinor) skippedLines.push({ line: i, employeeId: employee.id, employeeName: employeeName(employee), netMinor: line.netMinor + recorded, reason: 'negative_net' });
      continue;
    }
    if (line.netMinor <= 0) {
      const zero = line.netMinor === 0;
      const setting = zero ? 'payroll.zero_net' : 'payroll.negative_net';
      if (getSetting<string>(ctx, setting) === 'refuse') {
        return zero
          ? err('invalid_amount', { line: i, employeeId: employee.id, netMinor: 0, setting, reason: 'a net of 0 stops the run while payroll.zero_net = refuse' })
          : err('negative_net', { line: i, employeeId: employee.id, netMinor: line.netMinor, setting, reason: 'a negative net is never transferred; payroll.negative_net = skip leaves it to the next run of the payroll program' });
      }
      skippedLines.push({ line: i, employeeId: employee.id, employeeName: employeeName(employee), netMinor: line.netMinor, reason: zero ? 'zero_net' : 'negative_net' });
      if (!zero && getSetting<string>(ctx, 'payroll.negative_net') === 'carry_forward') carried.push({ employeeId: employee.id, employeeName: employeeName(employee), netMinor: line.netMinor });
      continue;
    }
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
    resolved.push({ employee, profile, netMinor: line.netMinor, ...(unlimitedReason !== undefined ? { unlimitedReason } : {}) });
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
    // The control total is the payroll program's list total, every line as listed, skipped lines included.
    const listTotal = totalNet + skippedLines.reduce((n, l) => n + l.netMinor, 0);
    if (input.controlTotalMinor !== listTotal) {
      return err('control_total_mismatch', { controlTotalMinor: input.controlTotalMinor, listTotalMinor: listTotal, differenceMinor: listTotal - input.controlTotalMinor });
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
  // Of a run computed in TILL nobody else deducted anything.
  const providerDeducts = source === undefined && getSetting<boolean>(ctx, 'payroll.advance_deducted_by_provider') === true;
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
  const correction = source?.kind === 'correction';
  const text = `Lohn ${input.runMonth}${correction ? ' Korrektur' : ''}`;
  // US-Q02.13 (L4): what each person's net loses to an open advance or claim and gains from an overpaid one.
  const advancesOf = new Map(resolved.map((r) => [r.employee.id, advanceStates(ctx, r.employee.id)]));
  const offsetsOf = (r: (typeof resolved)[number]): PersonOffsets =>
    planOffsets(ctx, {
      employeeId: r.employee.id,
      netMinor: r.netMinor,
      existenzminimumMinor: r.profile.existenzminimum_minor,
      openAdvances: advancesOn && !providerDeducts ? (advancesOf.get(r.employee.id) ?? []).filter((a) => a.openMinor > 0) : [],
      ...(r.unlimitedReason !== undefined ? { unlimitedReason: r.unlimitedReason } : {}),
    });
  const offsetPlans = new Map<string, PersonOffsets>();
  const garnishNothing: { employeeId: string; employeeName: string; reason: 'ended' | 'below_floor' }[] = [];
  for (const r of resolved) {
    const planned = offsetsOf(r);
    offsetPlans.set(r.employee.id, planned);
    const offsets = planned.advances;
    const offset = offsets.reduce((n, o) => n + o.amountMinor, 0);
    const claimOffset = planned.claims.reduce((n, c) => n + c.amountMinor, 0);
    const refund = planned.refunds.reduce((n, c) => n + c.amountMinor, 0);
    const payable = r.netMinor - offset - claimOffset;
    const p = r.profile;
    const garnished = source === undefined ? garnishOf(p, payable, executionDate, shareOf) : garnishOfMonth(p, payable, planned.claims.filter((c) => c.claimMonth === input.runMonth).reduce((n, c) => n + c.amountMinor, 0), monthPayments(ctx, r.employee.id, input.runMonth, p), executionDate, shareOf);
    if (garnished.nothing !== undefined) garnishNothing.push({ employeeId: r.employee.id, employeeName: employeeName(r.employee), reason: garnished.nothing });
    const garnish = garnished.amountMinor;
    const rest = payable - garnish;
    const split = p.split_iban === null || rest === 0 ? 0 : shareOf(rest, p.split_share_bp as number);
    // «Guthaben aus Lohnforderung»: money owed back is no wage of this month, so it is never garnished or split.
    const main = rest - split + refund;
    const name = employeeName(r.employee);
    const claims = spesenSetting ? salaryClaims(ctx, r.employee.id) : { pay: [], skipped: [] };
    if (spesenSetting && !spesenRight) {
      for (const c of claims.pay) spesenSkipped.push({ employeeId: r.employee.id, claimId: c.claimId, reason: 'needs_spesen_approve' });
      claims.pay = [];
    }
    for (const sk of claims.skipped) spesenSkipped.push({ employeeId: r.employee.id, ...sk });
    const spesenMinor = claims.pay.reduce((n, c) => n + c.amountMinor, 0);
    plans.push({ employeeId: r.employee.id, employeeName: name, netMinor: r.netMinor, advanceOffsetMinor: offset, offsets, ...(claimOffset > 0 ? { claimOffsetMinor: claimOffset } : {}), ...(refund > 0 ? { refundMinor: refund } : {}), garnishMinor: garnish, splitMinor: split, mainMinor: main, spesenMinor });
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
        reference: garnishReference(p, name, input.runMonth),
      });
    }
    // The Spesen go to the salary IBAN as one transfer per claim, never into a garnishment or the split: they
    // are a reimbursement, not wage (Lohnausweis Ziffer 13), and each transfer matches its own A14 payment.
    for (const c of claims.pay) {
      spesenByClaim.set(c.claimId, c);
      transfers.push({ employeeId: r.employee.id, kind: 'spesen', claimId: c.claimId, netMinor: r.netMinor, creditorName: name, creditorIban: p.iban, amountMinor: c.amountMinor, reference: `Spesen ${c.title}`.slice(0, 140) });
    }
  }
  const totalAdvanceOffset = plans.reduce((n, p) => n + p.advanceOffsetMinor, 0);
  const totalOffset = totalAdvanceOffset + plans.reduce((n, p) => n + (p.claimOffsetMinor ?? 0), 0);
  const totalRefund = plans.reduce((n, p) => n + (p.refundMinor ?? 0), 0);
  const totalSpesen = plans.reduce((n, p) => n + p.spesenMinor, 0);
  const fileTotal = transfers.reduce((n, t) => n + t.amountMinor, 0);
  const expected = totalNet - totalOffset + totalSpesen + totalRefund;
  if (fileTotal !== expected) {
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
  if (source !== undefined && transfers.length === 0 && totalOffset === 0 && carried.length === 0) {
    return err('no_rows', { reason: 'nobody in this run is owed or owes anything that is paid or recorded', ...(skippedLines.length > 0 ? { skippedLines } : {}) });
  }
  // A run computed in TILL always writes its own run (R-L38), also when it only records what somebody owes.
  if (source === undefined && transfers.length === 0 && totalOffset === 0) {
    // R-L94: a list whose wages were kept for an advance or a claim wires nothing and is a run all the same (no payment
    // file: a pain.001 holds at least one transfer). What reaches here settled nobody's wage.
    // Ruling R-L21 (r7 critic M2, replaces R-L09): such a list has no net-pay run. Whether it records its
    // negative nets is `payroll.claim_only_list`: `refuse` (default, today) answers nothing_to_pay and, when a negative
    // net was carried, the info claim_not_recorded; `post` posts a claim-only run. (Hand-off only, R-L38: an in-house run writes its own net-pay run row, L7.)
    const claimOnly = carried.length > 0 && getSetting<string>(ctx, 'payroll.claim_only_list') === 'post';
    if (!claimOnly) {
      return err('nothing_to_pay', {
        reason: 'every line is 0 or below 0',
        ...(skippedLines.length > 0 ? { skippedLines } : {}),
        ...(carried.length > 0
          ? {
              info: [
                {
                  code: 'claim_not_recorded',
                  employees: carried.map((c) => ({ employeeId: c.employeeId, netMinor: c.netMinor })),
                  setting: 'payroll.claim_only_list',
                  hint: 'a list with nothing to wire records no claim while payroll.claim_only_list = refuse; switch it to post and send the same list again (the month is still free)',
                },
              ],
            }
          : {}),
      });
    }
    return claimOnlyRun(ctx, {
      input, idem, release, carried, skippedLines, mismatches, account, clearing, clearingNumber,
      executionDate, executionReason, supplementary, supplementaryReason,
    });
  }
  // Lohn US-Q02.9 (r7): the carried negative nets ride in the run's own entry, debit the advance account, credit the
  // net-pay clearing account. Zero, and absent from every answer, unless this list carries one.
  const claimTotal = carried.reduce((n, c) => n - c.netMinor, 0);

  // The setting says where a NEW claim goes; an offset and a refund follow the account of what they settle (R-L89).
  let advanceAccount: string | null = null;
  if (claimTotal > 0) {
    const adv = accountByNumber(ctx, getSetting<string>(ctx, 'payroll.advance_account'), 'payroll.advance_account');
    if (typeof adv !== 'string') return adv;
    advanceAccount = adv;
  }

  const planned = [...offsetPlans.values()];
  const offsetsBooked = byAccount(ctx, planned.flatMap((p) => [...p.advances, ...p.claims.flatMap((c) => c.parts)]));
  const refundsBooked = byAccount(ctx, planned.flatMap((p) => p.refunds.flatMap((c) => c.parts)));

  const warnings: Record<string, unknown>[] = [];
  if (mismatches.length > 0) warnings.push({ code: 'iban_mismatch', mismatches, paid: 'stored_iban' });
  if (skippedLines.length > 0) warnings.push({ code: 'net_lines_skipped', lines: skippedLines });
  if (carried.length > 0) {
    warnings.push({ code: 'negative_net_carried', employees: carried.map((c) => ({ employeeId: c.employeeId, netMinor: c.netMinor })), setting: 'payroll.negative_net' });
    // r6 critic LOW j: the provider's wage journal of the month already debits the advance account.
    const booked = source === undefined ? providerBookedClaim(ctx, input.runMonth, advanceAccount as string) : [];
    if (booked.length > 0) warnings.push({ code: 'provider_booked_claim', wageJournalPostIds: booked, setting: 'payroll.negative_net', hint: 'the claim would debit the advance account a second time: keep skip for this month, or settle provider_carried on the provider\'s line' });
  }
  if (spesenSkipped.length > 0) warnings.push({ code: 'spesen_left_open', claims: spesenSkipped });
  warnings.push(...overKeptWarning([...advancesOf].flatMap(([employeeId, states]) => overKept(states).map((a) => ({ employeeId, ...a })))));
  const info = offsetNotes(ctx, plans, offsetPlans, garnishNothing, warnings);
  if (totalAdvanceOffset > 0 && source === undefined) {
    warnings.push({
      code: 'advance_double_dock_risk',
      setting: 'payroll.advance_deducted_by_provider',
      totalOffsetMinor: totalAdvanceOffset,
      reason: 'TILL deducts the open advances from the listed net; if the payroll program already deducted them, the person is docked twice: switch payroll.advance_deducted_by_provider on',
    });
  }
  if (executionReason === null && executionDate.slice(0, 7) !== input.runMonth) {
    warnings.push({ code: 'pay_day_next_month', executionDate, runMonth: input.runMonth, setting: 'payroll.pay_day_roll', hint: 'payroll.pay_day_roll = previous pays on the bank day before' });
  }
  // A run computed in TILL is paid once by its own rule, and whoever another payment of the month settled is asked about before
  // (`payroll_run_pay`); a correction pays a difference beside the run of its month (US-Q04.40).
  const standingOf = (): StandingRun[] => (source !== undefined ? [] : standingRuns(ctx, input.runMonth));
  const standingNow = standingOf();
  // D282 point 3 (li-netpay-per-run): `payroll.net_pay_once_per = run` pays each run's whole list, also people a
  // standing run of the month paid; the run names those runs. `month` (default) keeps one payment per month.
  const oncePerRun = getSetting<string>(ctx, 'payroll.net_pay_once_per') === 'run';
  if (supplementary && !oncePerRun) {
    const twice = alreadyPaid(ctx, input.runMonth, standingNow, [...plans, ...carried]);
    if (twice !== undefined) return twice;
  }
  if (source === undefined && !supplementary) {
    const corrections = correctionPayments(ctx);
    const listed = new Set([...plans, ...carried].map((p) => p.employeeId));
    const paidToo = corrections.size === 0 ? [] : settledWages(ctx, { runMonth: input.runMonth }).filter((w) => corrections.has(w.runId) && listed.has(w.employeeId));
    if (paidToo.length > 0) warnings.push({ code: 'correction_paid', employees: paidToo.map((w) => ({ employeeId: w.employeeId, runId: w.runId, netMinor: w.netMinor })), hint: 'a correction of this month was paid to them beside this list' });
  }
  const advanceNumber = getSetting<string>(ctx, 'payroll.advance_account');
  const posting = [
    ...(totalNet > 0 ? [{ accountNumber: clearingNumber, debitMinor: totalNet }] : []),
    ...(claimTotal > 0 ? [{ accountNumber: advanceNumber, debitMinor: claimTotal }, { accountNumber: clearingNumber, creditMinor: claimTotal }] : []),
    ...refundsBooked.map((b) => ({ accountNumber: b.accountNumber, debitMinor: b.amountMinor })),
    ...offsetsBooked.map((b) => ({ accountNumber: b.accountNumber, creditMinor: b.amountMinor })),
    ...(wageBankMinor > 0 ? [{ accountId: account.ledgerAccountId, creditMinor: wageBankMinor }] : []),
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
  const sharesOf = (pick: 'claims' | 'refunds'): (ClaimShare & { employeeId: string })[] =>
    plans.flatMap((p) => (offsetPlans.get(p.employeeId) as PersonOffsets)[pick].map((c) => ({ employeeId: p.employeeId, ...c })));
  const claimOffsets = sharesOf('claims');
  const refunds = sharesOf('refunds');
  const summary = {
    ...(source === undefined ? {} : { payrollRunId: source.runId, kind: source.kind }),
    runMonth: input.runMonth,
    bankAccountId: account.bankAccountId,
    executionDate,
    executionReason,
    totalNetMinor: totalNet,
    totalOffsetMinor: totalOffset,
    totalSpesenMinor: totalSpesen,
    ...(totalRefund > 0 ? { totalRefundMinor: totalRefund } : {}),
    fileTotalMinor: fileTotal,
    nbOfTxs: transfers.length,
    ...(supplementary ? { supplementary: true, supplementaryReason } : {}),
    persons: plans.map(({ offsets: _o, ...rest }) => rest),
    transfers: transfers.map((t, i) => ({ seq: i + 1, ...t })),
    posting,
    ...(spesenPayments.length > 0 ? { spesenPayments } : {}),
    ...(carried.length > 0 ? { claims: carried.map((c) => ({ employeeId: c.employeeId, netMinor: c.netMinor })) } : {}),
    ...(claimOffsets.length > 0 ? { claimOffsets: claimOffsets.map(({ parts: _p, ...c }) => c) } : {}),
    ...(refunds.length > 0 ? { refunds: refunds.map(({ parts: _p, ...c }) => ({ ...c, text: 'Guthaben aus Lohnforderung' })) } : {}),
  };

  // The plan a release is bound to: every person, transfer, IBAN, amount and the pay date.
  const planSha256 = createHash('sha256').update(JSON.stringify(summary)).digest('hex');
  const releaseOn = getSetting<string>(ctx, 'payroll.run_release_by_other') === 'on';
  if (release !== null && release.plan_sha256 !== planSha256) {
    return err('release_plan_changed', { releaseRequestId: release.id, hint: 'the run would differ from the one prepared (a list, IBAN, advance or setting changed): prepare it again' });
  }

  if (input.confirm !== true) {
    if (release !== null) warnings.push({ code: 'release_preview', releaseRequestId: release.id, preparedBy: release.actor, preparedAt: release.created_at });
    else if (releaseOn) warnings.push({ code: 'release_by_other', setting: 'payroll.run_release_by_other', reason: 'with confirm the run is prepared and waits for another person\'s release' });
    if (standingNow.length > 0 && oncePerRun) warnings.push({ code: 'month_has_runs', runIds: standingNow.map((r) => r.id), setting: 'payroll.net_pay_once_per' });
    else if (standingNow.length > 0 && !supplementary) warnings.push({ code: 'month_already_paid', runIds: standingNow.map((r) => r.id) });
    const revived = oncePerRun ? null : runRevivedWarning(standingNow, input.runMonth);
    if (revived !== null) warnings.push(revived);
    // US-Q02.9: the listed people's open claims («offene Forderung»), shown, never part of the plan hash.
    const openClaims = openClaimsOf(ctx, [...plans.map((p) => p.employeeId), ...carried.map((c) => c.employeeId)]);
    const steps = input.showSteps === true ? plans.map((p) => ({ employeeId: p.employeeId, steps: stepsOf(p) })) : undefined;
    return ok({
      preview: summary,
      ...(steps !== undefined ? { steps } : {}),
      ...(openClaims.length > 0 ? { openClaims } : {}),
      ...(info.length > 0 ? { info } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  }

  const scopedKey = release === null ? JSON.stringify(['payroll_net_pay', idem]) : releaseKey(idem);
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_net_pay', () => {
      assertSameLink(ctx, account);
      const standing = standingOf();
      if (standing.length > 0 && oncePerRun) warnings.push({ code: 'month_has_runs', runIds: standing.map((r) => r.id), setting: 'payroll.net_pay_once_per' });
      if (standing.length > 0 && !supplementary && !oncePerRun) {
        throw new PayoutAbort(
          err('month_already_paid', {
            runMonth: input.runMonth,
            runIds: standing.map((r) => r.id),
            hint: 'a net-pay run for this month stands; reverse its entry with reverse_entry if this one replaces it, pay a person it left out with supplementary:true and an overrideReason, or pay a transfer the bank sent back again with resend',
          }),
        );
      }
      if (supplementary && !oncePerRun) {
        const twice = alreadyPaid(ctx, input.runMonth, standing, [...plans, ...carried]);
        if (twice !== undefined) throw new PayoutAbort(twice);
      }
      // L4: what is open on an advance or a claim is read again here. A settlement made since the plan must neither be
      // deducted a second time nor paid out twice.
      for (const r of resolved) {
        if (JSON.stringify(offsetsOf(r)) !== JSON.stringify(offsetPlans.get(r.employee.id))) {
          throw new PayoutAbort(err('offset_changed', { employeeId: r.employee.id, retryable: true, hint: 'an advance or a claim of this person changed meanwhile: preview the run again' }));
        }
      }
      // D281 (loh-run-release): with the setting on, confirm PREPARES the run and writes nothing to the books or
      // the files; its posting and payment file are made only by another person's release.
      if (release === null && releaseOn) {
        const requestId = ctx.ids.next('pnq');
        const at = ctx.clock.now();
        const { confirm: _c, idempotencyKey: _k, releaseRequestId: _r, withdraw: _w, showSteps: _s, ...prepared } = input;
        ctx.store.db
          .prepare(
            `INSERT INTO payroll_net_pay_requests (id, workspace_id, run_month, bank_account_id, input_json, plan_sha256, total_net_minor, file_total_minor, idempotency_key, actor, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(requestId, ctx.workspaceId, input.runMonth, account.bankAccountId, JSON.stringify(prepared), planSha256, totalNet, fileTotal, idem, ctx.actor, at);
        ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: requestId, action: 'create', actor: ctx.actor, at });
        return ok({ awaitingRelease: true, releaseRequestId: requestId, transmitted: false, run: summary, ...(warnings.length > 0 ? { warnings } : {}) });
      }
      const runId = ctx.ids.next('pnr');
      const at = ctx.clock.now();
      const refs = transfers.length === 0 ? null : {
        msgId: mintFrozenReference(compactReference('M', runId), takenAnywhere(ctx, 'msg_id')),
        pmtInfId: mintFrozenReference(compactReference('P', runId), takenAnywhere(ctx, 'pmt_inf_id')),
      };
      const instrTaken = takenAnywhere(ctx, 'instr_id');
      const e2eTaken = takenAnywhere(ctx, 'end_to_end_id');
      const minted = transfers.map((t, i) => {
        const itemId = ctx.ids.next('pni');
        return { ...t, itemId, seq: i + 1, instrId: mintFrozenReference(compactReference('I', itemId), instrTaken), endToEndId: mintFrozenReference(compactReference('E', itemId), e2eTaken) };
      });
      const dName = debtorName(ctx);
      const xml = refs === null ? null : renderChecked(
        frozenForRenderer(
          { ...refs, debtorName: dName, debtorIban: account.iban, creDtTm: at, executionDate, bankAccountId: account.bankAccountId },
          minted.map((m) => ({ instrId: m.instrId, endToEndId: m.endToEndId, seq: m.seq, amountMinor: m.amountMinor, creditorIban: m.creditorIban, creditorName: m.creditorName, reference: m.reference })),
        ),
        fileTotal,
      );

      const lines = [
        ...(totalNet > 0 ? [{ account: clearing, debit: totalNet }] : []),
        ...(claimTotal > 0 ? [{ account: advanceAccount as string, debit: claimTotal }, { account: clearing, credit: claimTotal }] : []),
        ...refundsBooked.map((b) => ({ account: b.accountId, debit: b.amountMinor })),
        ...offsetsBooked.map((b) => ({ account: b.accountId, credit: b.amountMinor })),
        ...(wageBankMinor > 0 ? [{ account: account.ledgerAccountId, credit: wageBankMinor }] : []),
      ];
      const posted = postEventInternalChecked(ctx, 'net pay run posted', {
        date: executionDate,
        // A fixed marker only: the free-text reason may name a person and read_books reads the entry, so the
        // reason stays in the run record (hr.payroll) and its audit row.
        description: `Nettolöhne ${input.runMonth}${correction ? ', Korrektur' : supplementary ? ', Nachzahlung' : ''}`,
        ...(refs !== null ? { ref: refs.msgId } : {}),
        lines,
        source: NET_PAY_SOURCE,
        idempotencyKey: `payroll_net_pay:${runId}`,
      }, 'payroll_net_pay_internal');
      if (!posted.ok) throw new PayoutAbort(posted);
      const entryId = (posted as unknown as { entryId: string }).entryId;

      let painFileId: string | null = null;
      if (xml !== null) {
        const uploaded = uploadFile(ctx, {
          contentBase64: Buffer.from(xml, 'utf8').toString('base64'),
          mime: 'application/xml',
          filename: `pain001-nettolohn-${input.runMonth}.xml`,
          title: `Nettolöhne ${input.runMonth}`,
        });
        if (!uploaded.ok) throw new PayoutAbort(uploaded);
        painFileId = (uploaded as unknown as { file: { id: string } }).file.id;
      }

      ctx.store.db
        .prepare(
          `INSERT INTO payroll_net_pay_runs
             (id, workspace_id, run_month, bank_account_id, execution_date, execution_reason, supplementary_reason, currency, total_net_minor,
              total_offset_minor, total_spesen_minor, total_refund_minor, file_total_minor, nb_of_txs, msg_id, pmt_inf_id, debtor_name, debtor_iban,
              cre_dt_tm, entry_id, pain_file_id, list_file_id, source_sha256, idempotency_key, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'CHF', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId, ctx.workspaceId, input.runMonth, account.bankAccountId, executionDate, executionReason, supplementary ? supplementaryReason : null, totalNet, totalOffset,
          totalSpesen, totalRefund, fileTotal, minted.length, refs?.msgId ?? null, refs?.pmtInfId ?? null, dName, account.iban, refs === null ? null : at, entryId, painFileId,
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

      // US-Q02.13 (L4): each claim this run deducted from or paid back, tied to its entry, so it stands and falls with it.
      writeRunClaimMoves(ctx, { runId, runEntryId: entryId, offsets: claimOffsets, refunds });

      // Lohn US-Q02.9 (r7): one claim line per carried person, naming this run and its entry, in this transaction.
      const claimsWritten = carried.length > 0 ? writeRunClaims(ctx, { runId, runEntryId: entryId, runMonth: input.runMonth, accountId: advanceAccount as string, carried }) : [];

      // OP3: the pain.001 and the provider's list are filed on the run, read back only with `hr.payroll`
      // (`fileContentRefusal`), and kept for `hr.retention_years` (lo-perm-retention).
      if (painFileId !== null) {
        const linked = linkFile(ctx, { fileId: painFileId, entityKind: 'payroll_net_pay_run', entityId: runId });
        if (!linked.ok) throw new PayoutAbort(linked);
        retainFile(ctx, painFileId, executionDate);
      }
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
      if (release !== null) {
        // UNIQUE (workspace_id, request_id): a second release of the same prepared run fails the whole write.
        ctx.store.db
          .prepare("INSERT INTO payroll_net_pay_releases (id, workspace_id, request_id, run_id, actor, kind, created_at) VALUES (?, ?, ?, ?, ?, 'release', ?)")
          .run(ctx.ids.next('pnl'), ctx.workspaceId, release.id, runId, ctx.actor, at);
        ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: release.id, action: 'release', actor: ctx.actor, at });
      }
      return ok({
        runId,
        entryId,
        painFileId,
        ...(xml !== null ? { filename: `pain001-nettolohn-${input.runMonth}.xml`, xmlBase64: Buffer.from(xml, 'utf8').toString('base64') } : {}),
        transmitted: false,
        ...(release !== null ? { releaseRequestId: release.id, preparedBy: release.actor } : {}),
        run: summary,
        ...(claimsWritten.length > 0 ? { claims: claimsWritten } : {}),
        ...(info.length > 0 ? { info } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }),
  );
}

/** The remittance text of a garnished part: the office's own reference, else whose wage of which month it is. */
function garnishReference(p: ProfileRow, name: string, runMonth: string): string {
  return (p.garnish_reference ?? `Lohnpfändung ${name} ${runMonth}`).slice(0, 140);
}

/** Why an entry does not show the money of a returned wage coming back, or undefined when it does. */
function notAReturn(ctx: WorkspaceContext, entryId: unknown, paidOn: string): string | undefined {
  if (typeof entryId !== 'string') return 'name the entry';
  const e = ctx.store.db.prepare('SELECT date, status, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entryId) as
    | { date: string; status: string; reverses_entry_id: string | null }
    | undefined;
  if (e === undefined) return 'no such entry';
  if (e.status !== 'posted' || !isLiveNow(ctx, entryId)) return 'the entry does not stand';
  if (e.reverses_entry_id !== null) return 'the entry is a reversal, no money that came back';
  if (e.date < paidOn) return 'the entry is older than the transfer';
  const bank = ctx.store.db
    .prepare('SELECT 1 AS hit FROM journal_line l JOIN bank_account b ON b.workspace_id = ? AND b.ledger_account_id = l.account_id WHERE l.entry_id = ? AND l.debit_minor > 0 LIMIT 1')
    .get(ctx.workspaceId, entryId);
  return bank === undefined ? 'the entry debits no bank account' : undefined;
}

interface ReturnedTransfer {
  id: string;
  employee_id: string;
  kind: Transfer['kind'];
  net_minor: number;
  amount_minor: number;
  creditor_iban: string;
  reference: string;
  run_id: string;
  run_month: string;
  execution_date: string;
  entry_id: string;
}

/**
 * US-Q02.21 (lohn-8): the bank sent a wage back. A run of the month's kind that pays exactly the named transfers again:
 * the same amount, for the IBAN recorded today. It never starts from the net: what the first run kept for an advance, a
 * claim or a garnishment stays kept. The book does not know on its own that a transfer came back, so a person or an agent
 * names the entry the returned money is booked with, and that entry covers each franc once (`resendChain.ts` keeps the
 * first run and that entry standing as long as this one does). ONE entry, Debit
 * `payroll.net_pay_account` / Credit the bank. `reverse_entry` on it undoes it, and the transfer can be sent again.
 */
function resendRun(ctx: WorkspaceContext, input: PayrollNetPayInput, idem: string, release: ReleaseRequestRow | null, stated = input.confirm === true): Result {
  if (getSetting<string>(ctx, 'payroll.net_pay_resend') !== 'on') {
    return err('resend_off', { setting: 'payroll.net_pay_resend', reason: 'paying a returned wage by itself is off; reverse the whole run to pay the month again' });
  }
  if (input.lines !== undefined || input.fileRef !== undefined || input.controlTotalMinor !== undefined || input.supplementary !== undefined || input.overrideReason !== undefined) {
    return err('invalid_input', { field: 'resend', reason: 'a returned wage is paid again as it was: no list, control total, supplementary or overrideReason beside resend' });
  }
  if (!Array.isArray(input.resend) || input.resend.length === 0) return err('invalid_input', { field: 'resend', reason: 'one {transferId, returnedEntryId} per returned transfer' });
  const account = debitAccount(ctx, input.bankAccountId);
  if ('ok' in account) return account;
  const clearingNumber = getSetting<string>(ctx, 'payroll.net_pay_account');
  const clearing = accountByNumber(ctx, clearingNumber, 'payroll.net_pay_account');
  if (typeof clearing !== 'string') return clearing;
  const holidays = parseBankHolidays(getSetting<string>(ctx, 'payroll.bank_holidays'));
  if (holidays === null) return err('invalid_setting', { setting: 'payroll.bank_holidays', reason: 'comma-separated MM-DD or YYYY-MM-DD days' });
  if (input.executionDate !== undefined && (typeof input.executionDate !== 'string' || !isCalendarDay(input.executionDate))) return err('invalid_input', { field: 'executionDate' });
  // The month's pay day has passed: the next bank day, unless the caller names a day.
  const executionDate = input.executionDate ?? nextBankDay(bookToday(ctx), holidays, getSetting<string>(ctx, 'payroll.pay_day_calendar') === 'own_list' ? 'own_list' : 'sic');

  const read = (transferId: unknown): ReturnedTransfer | undefined =>
    typeof transferId !== 'string'
      ? undefined
      : (ctx.store.db
          .prepare(
            `SELECT i.id, i.employee_id, i.kind, i.net_minor, i.amount_minor, i.creditor_iban, i.reference, r.id AS run_id, r.run_month, r.execution_date, r.entry_id
               FROM payroll_net_pay_items i JOIN payroll_net_pay_runs r ON r.id = i.run_id AND r.workspace_id = i.workspace_id WHERE i.workspace_id = ? AND i.id = ?`,
          )
          .get(ctx.workspaceId, transferId) as ReturnedTransfer | undefined);
  /** The reference belongs to the office: the one recorded today goes with the office recorded today, never an old one's. */
  const referenceOf = (t: ReturnedTransfer, profile: ProfileRow, name: string): string => (t.kind === 'garnish' ? garnishReference(profile, name, t.run_month) : t.reference);
  /** The whole plan, read again inside the write: two calls must not pay one returned transfer twice. */
  const plan = (): Result | (Transfer & { resends: string; returnedEntryId: string; returnedIban: string })[] => {
    const seen = new Set<string>();
    const wanted = new Map<string, number>();
    const out: (Transfer & { resends: string; returnedEntryId: string; returnedIban: string })[] = [];
    for (const [i, row] of (input.resend as unknown[]).entries()) {
      const r = (row !== null && typeof row === 'object' ? row : {}) as Partial<ResendInput>;
      const t = read(r.transferId);
      if (t === undefined) return err('not_found', { field: `resend[${i}].transferId`, transferId: r.transferId ?? null });
      if (seen.has(t.id)) return err('duplicate_line', { line: i, transferId: t.id, reason: 'one line per returned transfer' });
      seen.add(t.id);
      if (t.run_month !== input.runMonth) return err('invalid_input', { field: 'runMonth', reason: 'the month of the returned transfer', transferId: t.id, transferMonth: t.run_month });
      if (t.kind === 'spesen') return err('resend_spesen', { transferId: t.id, reason: 'Spesen are paid and undone in their own area; this pays a returned wage' });
      if (!isLiveNow(ctx, t.entry_id)) return err('resend_run_reversed', { transferId: t.id, runId: t.run_id, reason: 'the run of this transfer does not stand: pay the month again instead' });
      const again = resentBy(ctx, t.id);
      if (again !== undefined) return err('already_resent', { transferId: t.id, runId: again, hint: 'if that transfer came back as well, name it instead' });
      const why = notAReturn(ctx, r.returnedEntryId, t.execution_date);
      if (why !== undefined) return err('not_a_return', { transferId: t.id, returnedEntryId: r.returnedEntryId ?? null, reason: why, hint: `book the returned money first: Debit the bank, Credit ${clearingNumber}` });
      const entryId = r.returnedEntryId as string;
      const need = (wanted.get(entryId) ?? 0) + t.amount_minor;
      const left = returnedLeft(ctx, entryId, clearing);
      if (need > left) return err('return_too_small', { returnedEntryId: entryId, transferId: t.id, neededMinor: need, leftMinor: Math.max(0, left), account: clearingNumber, hint: `the entry credits ${clearingNumber} with less than the transfers it is named for; book a bank charge on its own account` });
      wanted.set(entryId, need);
      const employee = readEmployee(ctx, t.employee_id) as EmployeeRow;
      const profile = currentProfile(ctx, t.employee_id);
      const to =
        profile === undefined
          ? undefined
          : t.kind === 'garnish'
            ? profile.garnish_iban === null ? undefined : { creditorName: (profile.garnish_payee_name as string).slice(0, 70), creditorIban: profile.garnish_iban }
            : { creditorName: employeeName(employee), creditorIban: t.kind === 'split' && profile.split_iban !== null ? profile.split_iban : profile.iban };
      if (to === undefined) return err('needs_employee_iban', { employees: [{ employeeId: t.employee_id, employeeName: employeeName(employee) }], transferId: t.id, kind: t.kind, hint: 'record where the money goes with payroll_payout_profile_set first' });
      const { creditorName, creditorIban } = to;
      const pays = { employeeId: t.employee_id, amountMinor: t.amount_minor, iban: creditorIban };
      for (const field of ['employeeId', 'amountMinor', 'iban'] as const) {
        const checked = field === 'iban' && r.iban !== undefined ? validateIban(r.iban) : undefined;
        const said = checked?.ok === true ? (checked as unknown as { iban: string }).iban : r[field];
        if (said === undefined && !stated) continue;
        if (said === undefined) return err('invalid_input', { field: `resend[${i}].${field}`, reason: 'say whom, how much and to which IBAN, as the preview shows it' });
        if (said !== pays[field]) return err('resend_differs', { field: `resend[${i}].${field}`, transferId: t.id, given: said, recorded: pays[field], hint: 'the payment is another one than the call says: preview it again' });
      }
      out.push({ employeeId: t.employee_id, kind: t.kind, netMinor: t.net_minor, creditorName, creditorIban, amountMinor: t.amount_minor, reference: referenceOf(t, profile as ProfileRow, employeeName(employee)), resends: t.id, returnedEntryId: entryId, returnedIban: t.creditor_iban });
    }
    const late = out.find((t) => (ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, t.returnedEntryId) as { date: string }).date > executionDate);
    if (late !== undefined) return err('invalid_input', { field: 'executionDate', reason: 'the money goes out again on the day it came back or later', executionDate });
    return out;
  };
  const transfers = plan();
  if (!Array.isArray(transfers)) return transfers;

  const total = transfers.reduce((n, t) => n + t.amountMinor, 0);
  const summary = {
    runMonth: input.runMonth,
    resend: true,
    bankAccountId: account.bankAccountId,
    executionDate,
    fileTotalMinor: total,
    nbOfTxs: transfers.length,
    transfers: transfers.map((t, i) => ({ seq: i + 1, ...t })),
    posting: [{ accountNumber: clearingNumber, debitMinor: total }, { accountId: account.ledgerAccountId, creditMinor: total }],
  };
  const sameIban = transfers.filter((t) => t.creditorIban === t.returnedIban).map((t) => ({ employeeId: t.employeeId, transferId: t.resends }));
  const warnings: Record<string, unknown>[] = sameIban.length > 0 ? [{ code: 'resend_same_iban', transfers: sameIban, hint: 'the bank sent the money back from this very IBAN: correct it with payroll_payout_profile_set if it is wrong' }] : [];
  // An order that ended since: the part was kept from the wage while it ran and is still the office's; a person looks.
  const ended = transfers.filter((t) => t.kind === 'garnish' && (currentProfile(ctx, t.employeeId)?.garnish_until ?? '9999-12-31') < executionDate);
  if (ended.length > 0) warnings.push({ code: 'resend_garnish_ended', transfers: ended.map((t) => ({ employeeId: t.employeeId, transferId: t.resends })), hint: 'the order has ended since: ask the office whether it still wants this part' });
  // A repeat that was reversed left a payment file: at most one of the two may reach the bank.
  const earlier = transfers.flatMap((t) =>
    (ctx.store.db
      .prepare('SELECT r.id AS runId, r.entry_id AS entryId, r.pain_file_id AS painFileId FROM payroll_net_pay_items i JOIN payroll_net_pay_runs r ON r.id = i.run_id AND r.workspace_id = i.workspace_id WHERE i.workspace_id = ? AND i.resends_item_id = ? ORDER BY i.id')
      .all(ctx.workspaceId, t.resends) as { runId: string; entryId: string; painFileId: string }[]).map((r) => ({ transferId: t.resends, ...r })),
  );
  if (earlier.length > 0) warnings.push({ code: 'resend_file_exists', earlier, hint: 'this transfer was paid again once before and that run was reversed: if its payment file went to the bank and the money did not come back, do not upload the new one' });
  const noted = (): Record<string, unknown> => (warnings.length > 0 ? { warnings } : {});
  const planSha256 = createHash('sha256').update(JSON.stringify(summary)).digest('hex');
  const releaseOn = getSetting<string>(ctx, 'payroll.run_release_by_other') === 'on';
  if (release !== null && release.plan_sha256 !== planSha256) {
    return err('release_plan_changed', { releaseRequestId: release.id, hint: 'the run would differ from the one prepared (an IBAN, a day or a setting changed): prepare it again' });
  }
  if (input.confirm !== true) {
    if (release !== null) warnings.push({ code: 'release_preview', releaseRequestId: release.id, preparedBy: release.actor, preparedAt: release.created_at });
    else if (releaseOn) warnings.push({ code: 'release_by_other', setting: 'payroll.run_release_by_other', reason: 'with confirm the run is prepared and waits for another person\'s release' });
    return ok({ preview: summary, ...noted() });
  }

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, release === null ? JSON.stringify(['payroll_net_pay', idem]) : releaseKey(idem), 'payroll_net_pay', () => {
      assertSameLink(ctx, account);
      const now = plan();
      if (!Array.isArray(now)) throw new PayoutAbort(now);
      if (JSON.stringify(now) !== JSON.stringify(transfers)) throw new PayoutAbort(err('resend_changed', { retryable: true, hint: 'a profile or a name changed meanwhile: preview the payment again' }));
      const at = ctx.clock.now();
      if (release === null && releaseOn) {
        const requestId = ctx.ids.next('pnq');
        // The day is part of what is released, so the prepared run keeps the one it was shown with.
        const prepared = { runMonth: input.runMonth, bankAccountId: input.bankAccountId, resend: input.resend, executionDate };
        ctx.store.db
          .prepare(
            `INSERT INTO payroll_net_pay_requests (id, workspace_id, run_month, bank_account_id, input_json, plan_sha256, total_net_minor, file_total_minor, idempotency_key, actor, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(requestId, ctx.workspaceId, input.runMonth, account.bankAccountId, JSON.stringify(prepared), planSha256, total, total, idem, ctx.actor, at);
        ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: requestId, action: 'create', actor: ctx.actor, at });
        return ok({ awaitingRelease: true, releaseRequestId: requestId, transmitted: false, run: summary, ...noted() });
      }
      const runId = ctx.ids.next('pnr');
      const refs = {
        msgId: mintFrozenReference(compactReference('M', runId), takenAnywhere(ctx, 'msg_id')),
        pmtInfId: mintFrozenReference(compactReference('P', runId), takenAnywhere(ctx, 'pmt_inf_id')),
      };
      const minted = transfers.map((t, i) => {
        const itemId = ctx.ids.next('pni');
        return { ...t, itemId, seq: i + 1, instrId: mintFrozenReference(compactReference('I', itemId), takenAnywhere(ctx, 'instr_id')), endToEndId: mintFrozenReference(compactReference('E', itemId), takenAnywhere(ctx, 'end_to_end_id')) };
      });
      const dName = debtorName(ctx);
      const xml = renderChecked(
        frozenForRenderer(
          { ...refs, debtorName: dName, debtorIban: account.iban, creDtTm: at, executionDate, bankAccountId: account.bankAccountId },
          minted.map((m) => ({ instrId: m.instrId, endToEndId: m.endToEndId, seq: m.seq, amountMinor: m.amountMinor, creditorIban: m.creditorIban, creditorName: m.creditorName, reference: m.reference })),
        ),
        total,
      );
      const posted = postEventInternalChecked(ctx, 'net pay run posted', {
        date: executionDate,
        // A fixed marker, no person: read_books reads the entry.
        description: `Nettolöhne ${input.runMonth}, erneute Zahlung`,
        ref: refs.msgId,
        lines: [{ account: clearing, debit: total }, { account: account.ledgerAccountId, credit: total }],
        source: NET_PAY_SOURCE,
        idempotencyKey: `payroll_net_pay:${runId}`,
      }, 'payroll_net_pay_internal');
      if (!posted.ok) throw new PayoutAbort(posted);
      const entryId = (posted as unknown as { entryId: string }).entryId;
      const filename = `pain001-nettolohn-${input.runMonth}-erneut.xml`;
      const xmlBase64 = Buffer.from(xml, 'utf8').toString('base64');
      const uploaded = uploadFile(ctx, { contentBase64: xmlBase64, mime: 'application/xml', filename, title: `Nettolöhne ${input.runMonth}, erneute Zahlung` });
      if (!uploaded.ok) throw new PayoutAbort(uploaded);
      const painFileId = (uploaded as unknown as { file: { id: string } }).file.id;
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_net_pay_runs
             (id, workspace_id, run_month, bank_account_id, execution_date, currency, total_net_minor, total_offset_minor, file_total_minor, nb_of_txs,
              msg_id, pmt_inf_id, debtor_name, debtor_iban, cre_dt_tm, entry_id, pain_file_id, idempotency_key, actor, created_at)
           VALUES (?, ?, ?, ?, ?, 'CHF', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(runId, ctx.workspaceId, input.runMonth, account.bankAccountId, executionDate, total, total, minted.length, refs.msgId, refs.pmtInfId, dName, account.iban, at, entryId, painFileId, idem, ctx.actor, at);
      for (const m of minted) {
        ctx.store.db
          .prepare(
            `INSERT INTO payroll_net_pay_items
               (id, workspace_id, run_id, seq, employee_id, kind, net_minor, creditor_name, creditor_iban, amount_minor,
                reference, instr_id, end_to_end_id, created_at, resends_item_id, returned_entry_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(m.itemId, ctx.workspaceId, runId, m.seq, m.employeeId, m.kind, m.netMinor, m.creditorName, m.creditorIban, m.amountMinor, m.reference, m.instrId, m.endToEndId, at, m.resends, m.returnedEntryId);
      }
      const linked = linkFile(ctx, { fileId: painFileId, entityKind: 'payroll_net_pay_run', entityId: runId });
      if (!linked.ok) throw new PayoutAbort(linked);
      retainFile(ctx, painFileId, executionDate);
      ctx.audit.record({ entityKind: 'payroll_net_pay_run', entityId: runId, action: 'create', actor: ctx.actor, at });
      if (release !== null) {
        ctx.store.db
          .prepare("INSERT INTO payroll_net_pay_releases (id, workspace_id, request_id, run_id, actor, kind, created_at) VALUES (?, ?, ?, ?, ?, 'release', ?)")
          .run(ctx.ids.next('pnl'), ctx.workspaceId, release.id, runId, ctx.actor, at);
        ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: release.id, action: 'release', actor: ctx.actor, at });
      }
      return ok({ runId, entryId, painFileId, filename, xmlBase64, transmitted: false, ...(release !== null ? { releaseRequestId: release.id, preparedBy: release.actor } : {}), run: summary, ...noted() });
    }),
  );
}

/** What `netPayRun` has resolved when the list wires nothing but carries a negative net (R-L21). */
interface ClaimOnlyArgs {
  input: PayrollNetPayInput;
  idem: string;
  release: ReleaseRequestRow | null;
  carried: readonly CarriedLine[];
  skippedLines: readonly { line: number; employeeId: string; employeeName: string; netMinor: number; reason: 'zero_net' | 'negative_net' }[];
  mismatches: readonly { employeeId: string; listIban: string; storedIban: string }[];
  account: DebitAccount;
  clearing: string;
  clearingNumber: string;
  executionDate: string;
  executionReason: string | null;
  supplementary: boolean;
  supplementaryReason: string;
}

/**
 * Lohn US-Q02.9, the claim-only run (ruling R-L21, R-L25): a list with no transfer but a negative net, under
 * `payroll.claim_only_list = post`. ONE entry «Nettolöhne YYYY-MM», the same writer and
 * text as a net-pay run, key `payroll_net_pay:<claimRunId>`, dated the pay day, holding ONLY the two claim lines
 * (Debit `payroll.advance_account`, Credit `payroll.net_pay_account`, each the carried negative nets); a row of
 * `payroll_net_claim_runs` and one claim line per person. No pain file, no bank line, no item. It counts as a run of
 * its month (`standingRuns`), is prepared and released under `payroll.run_release_by_other` like any run (the plan hash
 * covers its posting and claims), takes the supplementary override, replays its key, and `reverse_entry` on its entry
 * undoes it and frees the month. A list with a wage kept for an advance or a claim is a net-pay run (R-L94), never this.
 */
function claimOnlyRun(ctx: WorkspaceContext, a: ClaimOnlyArgs): Result {
  const { input, idem, release, carried } = a;
  const advanceNumber = getSetting<string>(ctx, 'payroll.advance_account');
  const advanceAccount = accountByNumber(ctx, advanceNumber, 'payroll.advance_account');
  if (typeof advanceAccount !== 'string') return advanceAccount;
  const claimTotal = carried.reduce((n, c) => n - c.netMinor, 0);

  const warnings: Record<string, unknown>[] = [];
  if (a.mismatches.length > 0) warnings.push({ code: 'iban_mismatch', mismatches: a.mismatches, paid: 'stored_iban' });
  if (a.skippedLines.length > 0) warnings.push({ code: 'net_lines_skipped', lines: a.skippedLines });
  warnings.push({ code: 'negative_net_carried', employees: carried.map((c) => ({ employeeId: c.employeeId, netMinor: c.netMinor })), setting: 'payroll.negative_net' });
  const booked = providerBookedClaim(ctx, input.runMonth, advanceAccount);
  if (booked.length > 0) warnings.push({ code: 'provider_booked_claim', wageJournalPostIds: booked, setting: 'payroll.negative_net', hint: 'the claim would debit the advance account a second time: keep skip for this month, or settle provider_carried on the provider\'s line' });
  if (a.executionReason === null && a.executionDate.slice(0, 7) !== input.runMonth) {
    warnings.push({ code: 'pay_day_next_month', executionDate: a.executionDate, runMonth: input.runMonth, setting: 'payroll.pay_day_roll', hint: 'payroll.pay_day_roll = previous pays on the bank day before' });
  }

  const standingNow = standingRuns(ctx, input.runMonth);
  const oncePerRun = getSetting<string>(ctx, 'payroll.net_pay_once_per') === 'run';
  if (a.supplementary && !oncePerRun) {
    const twice = alreadyPaid(ctx, input.runMonth, standingNow, carried);
    if (twice !== undefined) return twice;
  }
  const summary = {
    runMonth: input.runMonth,
    kind: 'claim_only',
    bankAccountId: a.account.bankAccountId,
    executionDate: a.executionDate,
    executionReason: a.executionReason,
    totalClaimMinor: claimTotal,
    ...(a.supplementary ? { supplementary: true, supplementaryReason: a.supplementaryReason } : {}),
    posting: [
      { accountNumber: advanceNumber, debitMinor: claimTotal },
      { accountNumber: a.clearingNumber, creditMinor: claimTotal },
    ],
    claims: carried.map((c) => ({ employeeId: c.employeeId, netMinor: c.netMinor })),
  };
  const planSha256 = createHash('sha256').update(JSON.stringify(summary)).digest('hex');
  const releaseOn = getSetting<string>(ctx, 'payroll.run_release_by_other') === 'on';
  if (release !== null && release.plan_sha256 !== planSha256) {
    return err('release_plan_changed', { releaseRequestId: release.id, hint: 'the run would differ from the one prepared (a list, IBAN, advance or setting changed): prepare it again' });
  }

  if (input.confirm !== true) {
    if (release !== null) warnings.push({ code: 'release_preview', releaseRequestId: release.id, preparedBy: release.actor, preparedAt: release.created_at });
    else if (releaseOn) warnings.push({ code: 'release_by_other', setting: 'payroll.run_release_by_other', reason: 'with confirm the run is prepared and waits for another person\'s release' });
    if (standingNow.length > 0 && oncePerRun) warnings.push({ code: 'month_has_runs', runIds: standingNow.map((r) => r.id), setting: 'payroll.net_pay_once_per' });
    else if (standingNow.length > 0 && !a.supplementary) warnings.push({ code: 'month_already_paid', runIds: standingNow.map((r) => r.id) });
    const revived = oncePerRun ? null : runRevivedWarning(standingNow, input.runMonth);
    if (revived !== null) warnings.push(revived);
    const openClaims = openClaimsOf(ctx, carried.map((c) => c.employeeId));
    return ok({ preview: summary, ...(openClaims.length > 0 ? { openClaims } : {}), warnings });
  }

  const scopedKey = release === null ? JSON.stringify(['payroll_net_pay', idem]) : releaseKey(idem);
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_net_pay', () => {
      const standing = standingRuns(ctx, input.runMonth);
      if (standing.length > 0 && oncePerRun) warnings.push({ code: 'month_has_runs', runIds: standing.map((r) => r.id), setting: 'payroll.net_pay_once_per' });
      if (standing.length > 0 && !a.supplementary && !oncePerRun) {
        throw new PayoutAbort(
          err('month_already_paid', {
            runMonth: input.runMonth,
            runIds: standing.map((r) => r.id),
            hint: 'a net-pay run for this month stands; reverse its entry with reverse_entry if this one replaces it, pay a person it left out with supplementary:true and an overrideReason, or pay a transfer the bank sent back again with resend',
          }),
        );
      }
      if (a.supplementary && !oncePerRun) {
        const twice = alreadyPaid(ctx, input.runMonth, standing, carried);
        if (twice !== undefined) throw new PayoutAbort(twice);
      }
      if (release === null && releaseOn) {
        const requestId = ctx.ids.next('pnq');
        const at = ctx.clock.now();
        const { confirm: _c, idempotencyKey: _k, releaseRequestId: _r, withdraw: _w, showSteps: _s, ...prepared } = input;
        ctx.store.db
          .prepare(
            `INSERT INTO payroll_net_pay_requests (id, workspace_id, run_month, bank_account_id, input_json, plan_sha256, total_net_minor, file_total_minor, idempotency_key, actor, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
          )
          .run(requestId, ctx.workspaceId, input.runMonth, a.account.bankAccountId, JSON.stringify(prepared), planSha256, idem, ctx.actor, at);
        ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: requestId, action: 'create', actor: ctx.actor, at });
        return ok({ awaitingRelease: true, releaseRequestId: requestId, transmitted: false, run: summary, ...(warnings.length > 0 ? { warnings } : {}) });
      }
      // The row stores the bare key while a release remembers its scoped one, so a releaser reusing an earlier
      // claim-only run's key misses the memo: answer a refusal naming that run instead of the UNIQUE exception.
      const reused = ctx.store.db
        .prepare('SELECT id FROM payroll_net_claim_runs WHERE workspace_id = ? AND idempotency_key = ?')
        .get(ctx.workspaceId, idem) as { id: string } | undefined;
      if (reused !== undefined) {
        throw new PayoutAbort(
          err('idempotency_key_conflict', {
            idempotencyKey: idem,
            claimRunId: reused.id,
            hint: 'an earlier claim-only run was posted with this idempotency key: send a fresh key',
          }),
        );
      }
      const claimRunId = ctx.ids.next('pcr');
      const at = ctx.clock.now();
      const posted = postEventInternalChecked(ctx, 'net claim run posted', {
        date: a.executionDate,
        // The same fixed marker as a net-pay run (no person, no reason): the run record keeps the rest.
        description: a.supplementary ? `Nettolöhne ${input.runMonth}, Nachzahlung` : `Nettolöhne ${input.runMonth}`,
        lines: [
          { account: advanceAccount, debit: claimTotal },
          { account: a.clearing, credit: claimTotal },
        ],
        source: NET_PAY_SOURCE,
        idempotencyKey: `payroll_net_pay:${claimRunId}`,
      }, 'payroll_net_pay_internal');
      if (!posted.ok) throw new PayoutAbort(posted);
      const entryId = (posted as unknown as { entryId: string }).entryId;
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_net_claim_runs
             (id, workspace_id, run_month, entry_id, run_kind, supplementary_reason, request_id, idempotency_key, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          claimRunId, ctx.workspaceId, input.runMonth, entryId, a.supplementary ? 'supplementary' : 'regular', a.supplementary ? a.supplementaryReason : null,
          release?.id ?? null, idem, ctx.actor, at,
        );
      const claimsWritten = writeRunClaims(ctx, { claimRunId, runEntryId: entryId, runMonth: input.runMonth, accountId: advanceAccount, carried });
      ctx.audit.record({ entityKind: 'payroll_net_claim_run', entityId: claimRunId, action: 'create', actor: ctx.actor, at });
      if (a.executionReason !== null) ctx.audit.record({ entityKind: 'payroll_pay_date_override', entityId: claimRunId, action: 'create', actor: ctx.actor, at });
      if (a.supplementary) ctx.audit.record({ entityKind: 'payroll_net_pay_supplementary', entityId: claimRunId, action: 'create', actor: ctx.actor, at });
      if (release !== null) {
        // R-L25: the release row names no net-pay run (run_id NULL); the claim-only run names the request. UNIQUE
        // (workspace_id, request_id) still refuses a second release.
        ctx.store.db
          .prepare("INSERT INTO payroll_net_pay_releases (id, workspace_id, request_id, run_id, actor, kind, created_at) VALUES (?, ?, ?, NULL, ?, 'release', ?)")
          .run(ctx.ids.next('pnl'), ctx.workspaceId, release.id, ctx.actor, at);
        ctx.audit.record({ entityKind: 'payroll_net_pay_request', entityId: release.id, action: 'release', actor: ctx.actor, at });
      }
      return ok({
        claimRunId,
        entryId,
        transmitted: false,
        ...(release !== null ? { releaseRequestId: release.id, preparedBy: release.actor } : {}),
        run: summary,
        claims: claimsWritten,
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
  // Whose wage a run kept entirely: no transfer names them, and they are settled all the same (R-L87).
  const kept = settledWages(ctx, input.runMonth === undefined ? {} : { runMonth: input.runMonth }).filter((w) => w.kind === 'net_pay' && w.netMinor > 0 && w.wiredMinor === 0);
  const keptEntirely = (runId: string): Record<string, unknown> => {
    const people = kept
      .filter((w) => w.runId === runId)
      .map((w) => ({ employeeId: w.employeeId, employeeName: employeeName(readEmployee(ctx, w.employeeId) as EmployeeRow), netMinor: w.netMinor }));
    return people.length === 0 ? {} : { keptEntirely: people };
  };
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
    const payrollRunId = runOfRow(ctx, 'pay', r.id);
    return {
      runId: r.id,
      ...(payrollRunId === null ? {} : { payrollRunId }),
      runMonth: r.run_month,
      bankAccountId: r.bank_account_id,
      executionDate: r.execution_date,
      executionReason: r.execution_reason,
      supplementaryReason: r.supplementary_reason ?? null,
      totalNetMinor: r.total_net_minor,
      totalOffsetMinor: r.total_offset_minor,
      totalSpesenMinor: r.total_spesen_minor,
      ...(r.total_refund_minor > 0 ? { totalRefundMinor: r.total_refund_minor } : {}),
      fileTotalMinor: r.file_total_minor,
      nbOfTxs: r.nb_of_txs,
      msgId: r.msg_id,
      entryId: r.entry_id,
      painFileId: r.pain_file_id,
      listFileId: r.list_file_id,
      // R-L23: one predicate for "stands" (a double-stornoed run stands again).
      status: isLiveNow(ctx, r.entry_id) ? 'standing' : 'reversed',
      actor: r.actor,
      createdAt: r.created_at,
      transfers: items.map((it) => ({
        transferId: it.id,
        seq: it.seq,
        employeeId: it.employee_id,
        kind: it.kind,
        creditorName: it.creditor_name,
        creditorIban: it.creditor_iban,
        amountMinor: it.amount_minor,
        reference: it.reference,
        ...(it.resends_item_id !== null ? { resendsTransferId: it.resends_item_id, returnedEntryId: it.returned_entry_id } : {}),
        ...(resentBy(ctx, it.id as string) !== undefined ? { resentByRunId: resentBy(ctx, it.id as string) } : {}),
        ...(claimByItem.has(it.id as string) ? { claim: claimByItem.get(it.id as string) } : {}),
      })),
      ...keptEntirely(r.id),
    };
  });
  const advanceRows = ctx.store.db
    .prepare(
      `SELECT a.*, e.first_name, e.last_name FROM payroll_advances a
         JOIN employee e ON e.id = a.employee_id AND e.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? ORDER BY a.paid_on DESC, a.created_at DESC, a.id DESC`,
    )
    .all(ctx.workspaceId) as (Record<string, unknown> & { id: string; employee_id: string; entry_id: string; first_name: string; last_name: string })[];
  const states = new Map([...new Set(advanceRows.map((a) => a.employee_id))].flatMap((id) => advanceStates(ctx, id).map((s) => [s.id, s] as const)));
  const advances = advanceRows.map((a) => ({
    advanceId: a.id,
    employeeId: a.employee_id,
    employeeName: `${a.first_name} ${a.last_name}`.trim(),
    amountMinor: a.amount_minor,
    openMinor: states.get(a.id)!.openMinor,
    ...(states.get(a.id)!.overMinor > 0 ? { overOffsetMinor: states.get(a.id)!.overMinor } : {}),
    paidOn: a.paid_on,
    entryId: a.entry_id,
    painFileId: a.pain_file_id,
    ...(typeof a.limit_override_reason === 'string' ? { limitOverrideReason: a.limit_override_reason } : {}),
    status: isLiveNow(ctx, a.entry_id) ? 'standing' : 'reversed',
  }));
  // D281 (loh-run-release): the prepared runs no release names yet, oldest first.
  const awaitingRelease = (
    ctx.store.db
      .prepare(
        `SELECT q.id, q.run_month, q.bank_account_id, q.total_net_minor, q.file_total_minor, q.actor, q.created_at FROM payroll_net_pay_requests q
          WHERE q.workspace_id = ?${input.runMonth !== undefined ? ' AND q.run_month = ?' : ''}
            AND NOT EXISTS (SELECT 1 FROM payroll_net_pay_releases r WHERE r.workspace_id = q.workspace_id AND r.request_id = q.id)
          ORDER BY q.created_at, q.id`,
      )
      .all(...(input.runMonth !== undefined ? [ctx.workspaceId, input.runMonth] : [ctx.workspaceId])) as {
      id: string; run_month: string; bank_account_id: string; total_net_minor: number; file_total_minor: number; actor: string; created_at: string;
    }[]
  ).map((q) => ({
    releaseRequestId: q.id,
    ...(((payrollRunId) => (payrollRunId === null ? {} : { payrollRunId }))(runOfRow(ctx, 'pay_request', q.id))),
    runMonth: q.run_month,
    bankAccountId: q.bank_account_id,
    totalNetMinor: q.total_net_minor,
    fileTotalMinor: q.file_total_minor,
    preparedBy: q.actor,
    preparedAt: q.created_at,
  }));
  // R-L28: the claim-only runs (R-L21) are listed among the runs with kind claim_only, only when one exists; a
  // net-pay run's row carries no kind, so a book without one reads as before.
  const claimRuns = (
    ctx.store.db
      .prepare(
        `SELECT * FROM payroll_net_claim_runs WHERE workspace_id = ?${input.runMonth !== undefined ? ' AND run_month = ?' : ''}
          ORDER BY run_month DESC, created_at DESC, id DESC`,
      )
      .all(...(input.runMonth !== undefined ? [ctx.workspaceId, input.runMonth] : [ctx.workspaceId])) as {
      id: string; run_month: string; entry_id: string; run_kind: string; supplementary_reason: string | null; request_id: string | null; actor: string; created_at: string;
    }[]
  ).map((c) => {
    const lines = ctx.store.db
      .prepare('SELECT claim_id, employee_id, net_minor FROM payroll_net_claim_lines WHERE workspace_id = ? AND claim_run_id = ? ORDER BY employee_id')
      .all(ctx.workspaceId, c.id) as { claim_id: string; employee_id: string; net_minor: number }[];
    const entryDate = (ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, c.entry_id) as { date: string } | undefined)?.date ?? null;
    return {
      runId: c.id,
      kind: 'claim_only' as const,
      runMonth: c.run_month,
      runKind: c.run_kind,
      requestId: c.request_id,
      executionDate: entryDate,
      supplementaryReason: c.supplementary_reason,
      totalClaimMinor: lines.reduce((n, l) => n - l.net_minor, 0),
      nbOfTxs: 0,
      entryId: c.entry_id,
      status: isLiveNow(ctx, c.entry_id) ? 'standing' : 'reversed',
      actor: c.actor,
      createdAt: c.created_at,
      transfers: [],
      claims: lines.map((l) => ({ claimId: l.claim_id, employeeId: l.employee_id, netMinor: l.net_minor })),
    };
  });
  const allRuns: Record<string, unknown>[] =
    claimRuns.length === 0
      ? runs
      : [...runs, ...claimRuns].sort((x, y) =>
          String(y.runMonth).localeCompare(String(x.runMonth)) || String(y.createdAt).localeCompare(String(x.createdAt)) || String(y.runId).localeCompare(String(x.runId)),
        );
  // R-L23: a month where a revived run stands beside another standing run under `month` is named.
  const warnings = overKeptWarning(advanceRows.flatMap((a) => overKept([states.get(a.id)!]).map((o) => ({ employeeId: a.employee_id, ...o }))));
  if (getSetting<string>(ctx, 'payroll.net_pay_once_per') !== 'run') {
    for (const month of [...new Set(allRuns.map((r) => String(r.runMonth)))]) {
      const w = runRevivedWarning(standingRuns(ctx, month), month);
      if (w !== null) warnings.push(w);
    }
  }
  return ok({ runs: allRuns, total: allRuns.length, advances, awaitingRelease, ...(warnings.length > 0 ? { warnings } : {}) });
}

// --- payroll_advance_post ------------------------------------------------------------------------------

export interface PayrollAdvancePostInput {
  employeeId: string;
  amountMinor: number;
  date: string;
  bankAccountId: string;
  /** US-Q02.15: a person pays this one advance although it is above `payroll.advance_limit_pct`, with the reason. */
  limitOverrideReason?: string;
  confirm?: boolean;
  idempotencyKey: string;
}

/**
 * US-Q02.15 (R-L72): the limit on a person's open advances, or null while `payroll.advance_limit_pct` is 0 (default).
 * Percent of the net of the newest wage a standing run settled (`settledWages`); without one there is no basis and the
 * limit is 0.
 */
function advanceLimit(ctx: WorkspaceContext, employeeId: string, amountMinor: number): { limitMinor: number; openMinor: number; pct: number; basis: { runMonth: string; netMinor: number } | null; over: boolean } | null {
  const pct = getSetting<number>(ctx, 'payroll.advance_limit_pct');
  if (pct === 0) return null;
  // A month whose net was below zero is no basis; one kept entirely for a claim or an advance is (R-L87).
  const last = settledWages(ctx, { employeeId }).filter((w) => w.netMinor > 0 && !w.correction).pop();
  const limitMinor = last === undefined ? 0 : Math.floor((last.netMinor * pct) / 100);
  const openMinor = advanceStates(ctx, employeeId).reduce((n, a) => n + a.openMinor - a.overMinor, 0);
  return { limitMinor, openMinor, pct, basis: last === undefined ? null : { runMonth: last.runMonth, netMinor: last.netMinor }, over: openMinor + amountMinor > limitMinor };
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
    if (replayed !== undefined) return storedPayFileRefusal(ctx, replayed) ?? replayed;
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

  const overrideReason = typeof input.limitOverrideReason === 'string' ? input.limitOverrideReason.trim().slice(0, 500) : '';
  if (input.limitOverrideReason !== undefined && overrideReason === '') return err('invalid_input', { field: 'limitOverrideReason', reason: 'why this advance may be above the limit' });
  const forPerson = overrideReason === '' ? undefined : personsPayoutField(ctx, 'limitOverrideReason');
  if (forPerson !== undefined) return forPerson;
  /** The refusal of an advance above the limit, or null. Read again inside the write: two advances share one limit. */
  const overLimit = (): Result | null => {
    const l = advanceLimit(ctx, employee.id, input.amountMinor);
    if (l === null || !l.over || overrideReason !== '') return null;
    return err('advance_over_limit', {
      employeeId: employee.id, amountMinor: input.amountMinor, limitMinor: l.limitMinor, openMinor: l.openMinor, limitPct: l.pct, basis: l.basis, setting: 'payroll.advance_limit_pct',
      reason: l.basis === null ? 'no net-pay run of this person stands yet, so there is no net to measure the limit on' : 'the open advances would be above the limit',
      hint: 'a person may approve this one advance with limitOverrideReason',
    });
  };
  const refused = overLimit();
  if (refused !== null) return refused;
  const limit = advanceLimit(ctx, employee.id, input.amountMinor);
  const overridden = limit !== null && limit.over;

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
    ...(limit !== null ? { limit: { limitMinor: limit.limitMinor, openMinor: limit.openMinor, limitPct: limit.pct, basis: limit.basis, ...(overridden ? { overrideReason } : {}) } } : {}),
  };
  if (input.confirm !== true) return ok({ preview });

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, JSON.stringify(['payroll_advance_post', idem]), 'payroll_advance_post', () => {
      assertSameLink(ctx, account);
      const tooMuch = overLimit();
      if (tooMuch !== null) throw new PayoutAbort(tooMuch);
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
      const posted = postEventInternalChecked(ctx, 'payroll advance posted', {
        date: input.date,
        // D296 (US-A24.21): under `payroll.gl_detail = summary` the neutral marker; the name stays on the advance.
        description: payrollGlDetail(ctx) === 'summary' ? SUMMARY_MARKER.advance() : `Lohnvorschuss ${name}`,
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
              idempotency_key, actor, created_at, limit_override_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(advanceId, ctx.workspaceId, employee.id, input.amountMinor, input.date, account.bankAccountId, profile.iban, msgId, entryId, painFileId, idem, ctx.actor, at, overridden ? overrideReason : null);
      const linked = linkFile(ctx, { fileId: painFileId, entityKind: 'payroll_advance', entityId: advanceId });
      if (!linked.ok) throw new PayoutAbort(linked);
      retainFile(ctx, painFileId, input.date);
      ctx.audit.record({ entityKind: 'payroll_advance', entityId: advanceId, action: 'create', actor: ctx.actor, at });
      if (overridden) ctx.audit.record({ entityKind: 'payroll_advance_limit_override', entityId: advanceId, action: 'create', actor: ctx.actor, at });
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
