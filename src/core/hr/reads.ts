/**
 * E02's row shapes, row readers, and the two things that keep the reads honest: the AHV mask and the
 * self-scoping filter.
 *
 * `holds` is the boolean face of the capability port: the read verbs are permitted broadly (any
 * `hr.read` holder) and then FILTER by what the caller additionally holds, so `assert(...).ok` is
 * read as a fact rather than as a gate. `maskAhv` returns the `756-...` form; the raw number is
 * returned only when the caller passed `includeSensitive` AND holds `hr.sensitive` (`employees.ts`).
 */

import type { WorkspaceContext } from '../context.js';

export function holds(ctx: WorkspaceContext, capability: string): boolean {
  return ctx.capabilities.assert(capability).ok;
}

export interface EmployeeRow {
  id: string;
  workspace_id: string;
  contact_id: string | null;
  actor_ref: string | null;
  first_name: string;
  last_name: string;
  ahv_nr: string | null;
  employment_pct: number;
  starts_on: string;
  ends_on: string | null;
  archived: number;
  idempotency_key: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // D240 (US-E02.9, US-E02.12): additive.
  approver_actor?: string | null;
  default_cost_center_id?: string | null;
  default_project_id?: string | null;
}

export interface AbsenceRow {
  id: string;
  workspace_id: string;
  employee_id: string;
  kind: string;
  from_date: string;
  to_date: string;
  status: string;
  notes: string | null;
  created_at: string;
  // D240 (US-E02.12): additive.
  half_day?: string | null;
  open_end?: number;
  hours_milli?: number | null;
  cancelled_at?: string | null;
}

export interface ClaimRow {
  id: string;
  workspace_id: string;
  employee_id: string;
  title: string;
  status: string;
  currency: string;
  total_base_minor: number | null;
  posted_entry_id: string | null;
  reversal_entry_id: string | null;
  payment_id: string | null;
  reject_reason: string | null;
  created_by: string | null;
  created_at: string;
  submitted_at: string | null;
  approved_at: string | null;
  reimbursed_at: string | null;
  // D240 (US-E02.7, US-E02.9): additive, null on a claim written before them.
  payee_contact_id?: string | null;
  approved_by?: string | null;
  approval_reason?: string | null;
  cancelled_at?: string | null;
  rejected_at?: string | null;
  return_reason?: string | null;
  returned_at?: string | null;
  period?: string | null;
  number?: string | null;
  payout_mode?: string | null;
  advance_offset_minor?: number | null;
  settlement_entry_id?: string | null;
  payout_reason?: string | null;
  claimant_actor?: string | null;
}

export interface LineRow {
  id: string;
  claim_id: string;
  expense_date: string;
  category: string;
  description: string | null;
  amount_minor: number;
  currency: string;
  amount_base_minor: number;
  fx_rate: string | null;
  tax_code: string | null;
  tax_base_minor: number | null;
  tax_amount_minor: number | null;
  expense_account_id: string | null;
  cost_center_id: string | null;
  receipt_document_id: string | null;
  project_id: string | null;
  // D240 (US-E02.8): additive.
  merchant?: string | null;
  merchant_vat_no?: string | null;
  quantity_milli?: number | null;
  unit_price_minor?: number | null;
  own_note?: string | null;
  billable?: number;
  paid_by?: string;
  guests?: string | null;
  venue?: string | null;
  purpose?: string | null;
  lohnausweis_class?: string | null;
  tax_manual?: number;
  warnings_json?: string | null;
  unit_price_reason?: string | null;
}

export function readEmployeeRow(ctx: WorkspaceContext, id: unknown): EmployeeRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM employee WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as EmployeeRow | undefined;
}

export function readClaimRow(ctx: WorkspaceContext, id: unknown): ClaimRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM expense_claim WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as ClaimRow | undefined;
}

export function readLineRows(ctx: WorkspaceContext, claimId: string): LineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM expense_line WHERE workspace_id = ? AND claim_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, claimId) as LineRow[];
}

/** The `756-...` mask. An AHV number is `756.XXXX.XXXX.XX`; the head is not itself the secret. */
export function maskAhv(ahv: string | null): string | null {
  if (ahv === null || ahv.length === 0) return null;
  return '756-...';
}

/**
 * The employee id the caller's own calls belong to, or null. Resolved from `actor_ref` first (the
 * member id an employee is linked to) and from a linked `contact_id` as a fallback, so an actor who
 * IS a contact-linked employee still self-scopes correctly. Null means the caller has no own records,
 * which for a non-`hr.manage` reader is an empty set, never a colleague's row.
 */
export function ownEmployeeId(ctx: WorkspaceContext): string | null {
  const byActor = ctx.store.db
    .prepare('SELECT id FROM employee WHERE workspace_id = ? AND actor_ref = ?')
    .get(ctx.workspaceId, ctx.actor) as { id: string } | undefined;
  if (byActor !== undefined) return byActor.id;
  const byContact = ctx.store.db
    .prepare('SELECT id FROM employee WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, ctx.actor) as { id: string } | undefined;
  return byContact?.id ?? null;
}

export function employeeEcho(row: EmployeeRow, revealAhv: boolean): Record<string, unknown> {
  return {
    id: row.id,
    contactId: row.contact_id,
    actorRef: row.actor_ref,
    firstName: row.first_name,
    lastName: row.last_name,
    employmentPct: row.employment_pct,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    archived: row.archived === 1,
    approverActor: row.approver_actor ?? null,
    defaultCostCenterId: row.default_cost_center_id ?? null,
    defaultProjectId: row.default_project_id ?? null,
    ahvNr: revealAhv ? row.ahv_nr : maskAhv(row.ahv_nr),
    ahvRestricted: !revealAhv && row.ahv_nr !== null && row.ahv_nr.length > 0,
  };
}

export function claimEcho(ctx: WorkspaceContext, row: ClaimRow): Record<string, unknown> {
  const lines = readLineRows(ctx, row.id);
  // D178 E3 (A39 §17.3): the claimant's name, so the bank line's Spesen picker reads "Anna Muster:
  // Zugreise Bern" from this one list. Additive; null when the employee row is gone from this workspace.
  const employee = ctx.store.db
    .prepare('SELECT first_name, last_name FROM employee WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, row.employee_id) as { first_name: string; last_name: string } | undefined;
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: employee === undefined ? null : `${employee.first_name} ${employee.last_name}`.trim(),
    title: row.title,
    status: row.status,
    // sp-pay-currency (D240 e17): a claim's amounts are base amounts, so they are labelled with the book
    // currency, whatever a claim written before the fix stored.
    currency: baseCurrencyOfRow(ctx),
    number: row.number ?? null,
    period: row.period ?? null,
    payeeContactId: row.payee_contact_id ?? null,
    approvedBy: row.approved_by ?? null,
    approvalReason: row.approval_reason ?? null,
    returnReason: row.return_reason ?? null,
    payoutMode: row.payout_mode ?? null,
    advanceOffsetMinor: row.advance_offset_minor ?? null,
    settlementEntryId: row.settlement_entry_id ?? null,
    payoutReason: row.payout_reason ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    cancelledAt: row.cancelled_at ?? null,
    rejectedAt: row.rejected_at ?? null,
    returnedAt: row.returned_at ?? null,
    totalBaseMinor: row.total_base_minor,
    postedEntryId: row.posted_entry_id,
    reversalEntryId: row.reversal_entry_id,
    paymentId: row.payment_id,
    rejectReason: row.reject_reason,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
    reimbursedAt: row.reimbursed_at,
    // sp-list-columns (D240): the count of positions beside the total.
    lineCount: lines.length,
    lines: lines.map((l) => ({
      id: l.id,
      expenseDate: l.expense_date,
      category: l.category,
      description: l.description,
      amountMinor: l.amount_minor,
      currency: l.currency,
      amountBaseMinor: l.amount_base_minor,
      fxRate: l.fx_rate,
      taxCode: l.tax_code,
      taxBaseMinor: l.tax_base_minor,
      taxAmountMinor: l.tax_amount_minor,
      expenseAccountId: l.expense_account_id,
      costCenterId: l.cost_center_id,
      receiptDocumentId: l.receipt_document_id,
      projectId: l.project_id,
      merchant: l.merchant ?? null,
      merchantVatNo: l.merchant_vat_no ?? null,
      quantityMilli: l.quantity_milli ?? null,
      unitPriceMinor: l.unit_price_minor ?? null,
      ownNote: l.own_note ?? null,
      billable: l.billable === 1,
      paidBy: l.paid_by ?? 'employee',
      guests: l.guests ?? null,
      venue: l.venue ?? null,
      purpose: l.purpose ?? null,
      lohnausweisClass: l.lohnausweis_class ?? null,
      taxManual: l.tax_manual === 1,
      warnings: parseWarnings(l.warnings_json ?? null),
    })),
  };
}

/** The book currency, read once per echo (the fx module is not imported here to keep reads a leaf). */
function baseCurrencyOfRow(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined;
  return row?.base_currency ?? 'CHF';
}

export function parseWarnings(json: string | null): string[] {
  if (json === null || json === '') return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
