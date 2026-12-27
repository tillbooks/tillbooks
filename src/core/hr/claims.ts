/**
 * E02, expense claims (Spesen), US-E02.3-5: the money path. A claim is drafted with lines, submitted,
 * APPROVED (which POSTS its reimbursement liability via A02 `postEntry`), and REIMBURSED (which pays
 * the employee via A14 `recordPayment` and emits the pain.001 as a cloud-tier local artifact).
 *
 * THE MONEY-PATH LAWS, each enforced here and asserted in `test/hr`:
 *
 *  - **Approve posts via A02, append-only and idempotent.** `approveClaim` composes balanced legs
 *    (Dr per-category expense + Dr 1170/1171 Vorsteuer; Cr 2260 Verbindlichkeiten gegenüber Personal
 *    gross, the A17 vendor-bill posting shape with the employee as counterparty but on a DEDICATED
 *    employee-payable account, not 2000 Kreditoren, D95) and hands them to `postEntry`. It NEVER writes a
 *    journal row itself. Re-approving replays the memo (same key) or is refused by the status gate
 *    (any key), so it can never double-post. A wrong approval is corrected by an A02 reversing entry
 *    plus a fresh claim, never a destructive edit: the DB triggers in `schema.ts` freeze a posted
 *    claim and its `posted_entry_id`.
 *  - **Period locks honoured.** Approve pre-checks `ctx.periods.assertOpen(date)` BEFORE the tx and
 *    returns a structured `period_locked`, never a raw DB throw, never a partial post.
 *  - **Reimburse through A14.** `reimburseClaim` delegates to `recordPayment` (outgoing supplier
 *    settlement clearing the employee-payable account via A14's payable-account override, Dr 2260 /
 *    Cr bank, D95), never a hand-rolled payment. It is
 *    idempotent on the claim, so a claim is paid at most once. pain.001 transmission is cloud-tier:
 *    the verb returns `{ transmitted:false, reason:'cloud_tier' }` and a local artifact plan.
 *  - **TX-ATOMICITY.** Every refusal (wrong state, self-approval, locked period, cross-tenant, no
 *    contact, already reimbursed) is a PRE-CHECK before any write, or a throw inside the tx. A
 *    refused approve/reimburse writes zero rows and posts nothing.
 *  - **Reverse is the one correction of an approved claim (D168).** `reverseClaim` mirrors the approve
 *    posting through A02 `reverseOwnedEntry` under the owner token `expense_claim_reverse` (the raw
 *    `reverse_entry` refuses the claim's entry and its mirror) and moves the claim `approved ->
 *    reversed` in the SAME transaction. A reimbursed claim is refused: money that left is unwound by
 *    `reverse_payment` first, never silently.
 *  - **§H-TENANT** on every read and write; a foreign id gets the same answer as an unknown one.
 */

import { projectCostCenterDefault } from '../accounts/costCenters.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalText, optionalId } from '../ledger/inputGuards.js';
import { reverseOwnedEntry, EXPENSE_CLAIM_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { buildVatLines, computeLineTax } from '../vat/applyVat.js';
import { vatCodeOfTheDay } from '../vat/generatedLineTax.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER, resolveBankAccount } from '../payments/accounts.js';
import { recordPayment, PAYMENT_INTENTS } from '../payments/payment.js';
import { applySavedView } from '../customization/views.js';
import { canTransition, EXPENSE_CLAIM_SOURCE } from './enums.js';
import { resolveCategory, categoriesOf, type CategoryDef } from './categories.js';
import { readClaimRow, readLineRows, readEmployeeRow, claimEcho, holds, isPrivatePart, lineWarnings, overCap, ownEmployeeId, PRIVATE_CLASS, parseWarnings } from './reads.js';
import type { ClaimRow, LineRow, EmployeeRow } from './reads.js';
import { ReceiptGuardAbort, receiptHolderGuard } from '../files/receiptGuard.js';
import { deriveStatutoryOnPost } from '../files/postedFloor.js';
import { linkFile, refuseReceiptLink } from '../files/files.js';
import { holdPlan, type HoldPlan } from '../banking/belegHold.js';
import { getSetting } from '../settings/settings.js';
import { isGovernedSeat, capabilityFor, samePerson } from '../access/capability.js';
import { widensList } from '../access/recordReaders.js';
import { createTask } from '../tasks/tasks.js';
import { offsetAdvances, plannedOffset, releaseAdvanceOffsets, claimHasLiveOffsets } from './advances.js';
import { DEBT_WAYS, debtToKeepBack, defaultDebtWay, isDebtWay, keepBackDebts, keptBackBy, liveSettlements } from './personDebts.js';
import { bookToday, bookYearOf, yearBoundsUtc } from '../time/day.js';
import { moveStatus, tryMoveStatus } from '../customization/process/statusDoor.js';
import { postEvent } from '../ledger/postingRules/door.js';

/** The receipt threshold (spec §2.3): a line whose base amount exceeds this needs a receipt at submit.
 *  CHF 50.00. A configurable per-workspace `receipt_required_over_rappen` is a documented follow-up;
 *  the code default is the statutory-practice value. */
export const DEFAULT_RECEIPT_REQUIRED_OVER_MINOR = 5000;

/**
 * The employee reimbursement liability lands on a DEDICATED account, not 2000 Kreditoren (D95,
 * 2026-08-05). Approve credits it (the obligation to the employee); reimburse clears it via A14's
 * payable-account override (Dr 2260 / Cr bank). Keeping it off 2000 stops vendor AP aging from
 * commingling employees with suppliers, and gives the employee obligation its own balance-sheet line.
 * 2260 "Verbindlichkeiten gegenüber Personal" is the seeded KMU account (kmuSeed.ts): 2270 is the
 * canonical social-insurance/pension current account, so employee-payable takes the free 2260 slot.
 */
const EMPLOYEE_PAYABLE_ACCOUNT = '2260';
/** sp-acct-payable (D240): the account owed expenses stand on, `spesen.payable_account` (default 2260). */
function payableNumber(ctx: WorkspaceContext): string {
  const v = getSetting<string>(ctx, 'spesen.payable_account').trim();
  return v === '' ? EMPLOYEE_PAYABLE_ACCOUNT : v;
}
const EXPENSE_ACCOUNT_TYPES: ReadonlySet<string> = new Set(['expense', 'asset']);
/** Accounts a claim line may never book its cost side to: the money, engine-role and payable accounts. */
const RESERVED_EXPENSE_ACCOUNTS: ReadonlySet<string> = new Set([...Object.values(ROLE_ACCOUNT_NUMBER), EMPLOYEE_PAYABLE_ACCOUNT, '1000', '1020']);

/**
 * sp-perm-own-writes (D240, a Fix row): the WRITE twin of the read self-scope. `hr.manage` or `spesen.approve`
 * writes onto any employee's claim; anyone else only onto their own employee's, and a colleague's answers
 * `not_found`, the same answer `expense_claim_get` gives, so a write never reveals what the read hides.
 */
function mayWriteFor(ctx: WorkspaceContext, employeeId: string): boolean {
  if (widensList(ctx, 'expense_claim')) return true;
  const own = ownEmployeeId(ctx);
  return own !== null && own === employeeId;
}

/** Abort a write transaction with a structured cause, so nothing is memoised on a rejection. */
class ClaimAbort {
  constructor(public readonly result: Result) {}
}
function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof ClaimAbort) return e.result;
    throw e;
  }
}

function isPositiveMinor(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) > 0;
}

interface AccountRow {
  id: string;
  number: string;
  type: string;
  archived: number;
}
function readAccountByNumber(ctx: WorkspaceContext, number: string): AccountRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as AccountRow | undefined;
}
function readAccountById(ctx: WorkspaceContext, id: string): AccountRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as AccountRow | undefined;
}

function employeeRow(ctx: WorkspaceContext, employeeId: string): EmployeeRow | undefined {
  return readEmployeeRow(ctx, employeeId);
}

// --- create ---------------------------------------------------------------------------------------

export interface ClaimCreateInput {
  employeeId: string;
  title: string;
  currency?: string;
  /** sp-rep-period (D240): the month the claim covers, YYYY-MM. */
  period?: string;
  idempotencyKey: string;
}

export function createClaim(ctx: WorkspaceContext, input: ClaimCreateInput): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.employeeId, 'employeeId') ??
    requireString(input.title, 'title') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (employeeRow(ctx, input.employeeId) === undefined) return err('not_found', { employeeId: input.employeeId });
  if (!mayWriteFor(ctx, input.employeeId)) return err('not_found', { employeeId: input.employeeId });
  // sp-pay-currency (D240 e17): a claim stands in the book currency; a line may be foreign.
  const base = baseCurrencyOf(ctx);
  if (input.currency !== undefined && input.currency !== base) {
    return err('claim_currency_is_base', { field: 'currency', currency: input.currency, baseCurrency: base, hint: 'a claim is paid in the book currency; enter a foreign receipt as a foreign line' });
  }
  if (input.period !== undefined && (typeof input.period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.period))) {
    return err('invalid_input', { field: 'period', expected: 'YYYY-MM' });
  }
  // sp-rep-period (D240, `spesen.period` off): under `month` a claim names the month it covers.
  if (input.period === undefined && getSetting<string>(ctx, 'spesen.period') === 'month') {
    return err('needs_period', { field: 'period', expected: 'YYYY-MM' });
  }

  const scopedKey = JSON.stringify(['expense_claim_create', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_create');
  if (replayed !== undefined) return replayed;
  const holder = ctx.store.db
    .prepare('SELECT id FROM expense_claim WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (holder !== undefined) return err('idempotency_key_conflict', { idempotencyKey: input.idempotencyKey, claimId: holder.id });

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_create', () => {
    const id = ctx.ids.next('clm');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO expense_claim (id, workspace_id, employee_id, title, status, currency, idempotency_key, created_by, created_at, period)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, input.employeeId, input.title, base, input.idempotencyKey, ctx.actor, now, input.period ?? null);
    ctx.audit.record({ entityKind: 'expense_claim', entityId: id, action: 'create', actor: ctx.actor, at: now });
    return ok({ claimId: id, claim: claimEcho(ctx, readClaimRow(ctx, id) as ClaimRow) });
  });
}

// --- line upsert ----------------------------------------------------------------------------------

export interface ClaimLineInput {
  lineId?: string;
  expenseDate: string;
  category: string;
  description?: string;
  amountMinor: number;
  currency?: string;
  fxRate?: string;
  amountBaseMinor?: number;
  taxCode?: string | null;
  expenseAccountId?: string;
  costCenterId?: string;
  receiptDocumentId?: string;
  projectId?: string;
  /** D240 US-E02.8: kilometres or meals for a `km` / `meal` category (amountMinor is then computed). */
  quantity?: number;
  unitPriceMinor?: number;
  /** Critic 25.11 P5: why the line's unit price differs from the category's (the audited override, required then). */
  unitPriceReason?: string;
  merchant?: string;
  merchantVatNo?: string;
  /** sp-exp-eigenbeleg: an own note in place of a receipt, up to `spesen.eigenbeleg_max_minor`. */
  ownNote?: string;
  /** sp-exp-invitation */
  guests?: string;
  venue?: string;
  purpose?: string;
  /** sp-use-billable: offered for re-billing to the project's customer (area 9's seam). */
  billable?: boolean;
  /** sp-card-paid-by (`spesen.card_paid_by`): `company` books on the card account, not against the person. */
  paidBy?: 'employee' | 'company';
  /** US-E02.14: the person's own part of a bill the company card paid: they owe it, it is no cost and carries no VAT. */
  private?: boolean;
  /** sp-exp-tax-manual: refused (not built, see the D240 handoff); split the receipt instead. */
  taxAmountMinor?: number;
}
export interface LineUpsertInput {
  claimId: string;
  line: LineEdit & Pick<ClaimLineInput, 'expenseDate' | 'category' | 'amountMinor'>;
  idempotencyKey: string;
}

/** The tax kinds a business EXPENSE may carry (the A17 side guard): an input, Bezugsteuer or import
 *  code, or none. An output / zero-rated / exempt code describes TURNOVER and is refused. */
const EXPENSE_TAX_KINDS: ReadonlySet<string> = new Set(['input', 'import', 'reverse_charge', 'none']);

function convertMinorOnce(amountMinor: number, rate: string): number {
  // A once-rounded conversion (P2), integer arithmetic. `rate` is base per unit of txn currency.
  const [whole, frac = ''] = rate.split('.');
  const scale = frac.length;
  const scaled = BigInt(whole + frac) ; // rate * 10^scale
  const num = BigInt(amountMinor) * scaled;
  const denom = 10n ** BigInt(scale);
  const half = denom / 2n;
  const q = (num + half) / denom;
  return Number(q);
}

/** The rate a typed base amount implies, six places, half up (base per unit of the txn currency). */
function impliedRate(baseMinor: number, txnMinor: number): string {
  const scaled = (BigInt(Math.abs(baseMinor)) * 1000000n * 2n + BigInt(Math.abs(txnMinor))) / (2n * BigInt(Math.abs(txnMinor)));
  const whole = scaled / 1000000n;
  const frac = (scaled % 1000000n).toString().padStart(6, '0');
  return `${whole}.${frac}`;
}

/** What a caller may leave out of an edit, or send as null to take away. */
type LineEdit = { [K in keyof ClaimLineInput]: ClaimLineInput[K] | null };

/**
 * An edit changes what it names: a field left out keeps what the line stores, null takes it away. The Studio's form
 * shows only part of a line, and an agent sends what it corrects; a line paid with the company card must not become
 * the person's to be paid back because its text was corrected. The account, the VAT code and the unit price belong to
 * the category, so another category brings its own. Another currency asks for the code anew: a receipt from abroad
 * carries no Swiss Vorsteuer (`spesen.foreign_receipt_vat`).
 */
function mergeStoredLine(ctx: WorkspaceContext, given: LineEdit, row: LineRow | undefined): ClaimLineInput {
  const out: Record<string, unknown> = {};
  // The tax code keeps its null: «no code» is a choice, absent is the category's. So does the id: null names no line.
  for (const [k, v] of Object.entries(given)) if (v !== null || k === 'taxCode' || k === 'lineId') out[k] = v;
  if (row === undefined) return out as unknown as ClaimLineInput;
  const keep = (key: keyof ClaimLineInput, stored: unknown) => {
    if (given[key] === undefined && stored !== null && stored !== undefined) out[key] = stored;
  };
  keep('description', row.description);
  keep('costCenterId', row.cost_center_id);
  keep('projectId', row.project_id);
  keep('receiptDocumentId', row.receipt_document_id);
  keep('merchant', row.merchant);
  keep('merchantVatNo', row.merchant_vat_no);
  keep('ownNote', row.own_note);
  keep('guests', row.guests);
  keep('venue', row.venue);
  keep('purpose', row.purpose);
  keep('billable', row.billable === 1);
  keep('paidBy', row.paid_by);
  keep('private', isPrivatePart(row) && (given.paidBy === undefined || given.paidBy === 'company') ? true : undefined);
  const unitLine = resolveCategory(ctx, given.category)?.unit !== 'amount';
  const sameCurrency = given.currency === undefined || (given.currency ?? baseCurrencyOf(ctx)) === row.currency;
  if (given.category === row.category) {
    keep('expenseAccountId', row.expense_account_id);
    if (unitLine) {
      keep('unitPriceMinor', row.unit_price_minor);
      keep('quantity', typeof row.quantity_milli === 'number' ? row.quantity_milli / 1000 : null);
    }
    // A code dropped for want of a receipt is asked again: the receipt may be there now.
    if (given.taxCode === undefined && sameCurrency && !(row.warnings_json ?? '').includes('vat_dropped_no_receipt')) out.taxCode = row.tax_code;
  }
  if (!unitLine && row.quantity_milli === null) {
    keep('amountMinor', row.amount_minor);
    keep('currency', row.currency);
    // The rate stays, and the same amount keeps its CHF figure too, which may be the card statement's. Only a rate that
    // was the day's moves with the day.
    if (row.fx_rate !== null && sameCurrency && given.fxRate === undefined && given.amountBaseMinor === undefined && !(given.expenseDate !== row.expense_date && isRateOfItsDay(ctx, row))) {
      out.fxRate = row.fx_rate;
      if (out.amountMinor === row.amount_minor) out.amountBaseMinor = row.amount_base_minor;
    }
  }
  return out as unknown as ClaimLineInput;
}

/** Was the line converted at the rate of its own day, so nobody typed a rate or a CHF figure? */
function isRateOfItsDay(ctx: WorkspaceContext, row: LineRow): boolean {
  const ofTheDay = resolveFxRate(ctx, { currency: row.currency, date: row.expense_date });
  return ofTheDay.ok && ofTheDay.resolved.rate === row.fx_rate && convertMinorOnce(row.amount_minor, ofTheDay.resolved.rate) === row.amount_base_minor;
}

/** `copyOf`: the stored line this one is cut or copied from. What stands there is no new choice of who paid. */
export function upsertLine(ctx: WorkspaceContext, input: LineUpsertInput, copyOf?: LineRow): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.claimId, 'claimId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    requireDate(input.line?.expenseDate, 'expenseDate') ??
    optionalText(input.line?.description ?? undefined, 'description') ??
    optionalId(input.line?.expenseAccountId ?? undefined, 'expenseAccountId') ??
    optionalId(input.line?.costCenterId ?? undefined, 'costCenterId') ??
    optionalId(input.line?.receiptDocumentId ?? undefined, 'receiptDocumentId') ??
    optionalId(input.line?.projectId ?? undefined, 'projectId');
  if (guard) return guard;
  const claimSeen = readClaimRow(ctx, input.claimId);
  const stored = input.line.lineId !== undefined && claimSeen !== undefined && mayWriteFor(ctx, claimSeen.employee_id)
    ? (ctx.store.db.prepare('SELECT * FROM expense_line WHERE workspace_id = ? AND id = ? AND claim_id = ?').get(ctx.workspaceId, input.line.lineId, claimSeen.id) as LineRow | undefined)
    : undefined;
  const line = mergeStoredLine(ctx, input.line, stored);
  const cat = resolveCategory(ctx, line.category);
  if (cat === undefined || (cat.archived && !cat.builtin)) return err('invalid_category', { field: 'category', allowed: categoriesOf(ctx).map((c) => c.id) });
  for (const f of ['merchant', 'merchantVatNo', 'ownNote', 'guests', 'venue', 'purpose', 'unitPriceReason'] as const) {
    const g = optionalText(line[f], f);
    if (g) return g;
  }
  // sp-km-rate, sp-pd-meal-flat, sp-km-no-vat: a unit line is quantity x unit price, once rounded, in the
  // book currency, with no VAT code. The price is the category's unless the line names one (sp-km-dated:
  // the line keeps the price it was written with, so a later rate change never moves it).
  let quantityMilli: number | null = null;
  let unitPrice: number | null = null;
  if (cat.unit !== 'amount') {
    if (typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || line.quantity <= 0) return err('invalid_input', { field: 'quantity', reason: `a ${cat.unit} line needs a quantity` });
    quantityMilli = Math.round(line.quantity * 1000);
    unitPrice = line.unitPriceMinor ?? cat.unitPriceMinor;
    if (!isPositiveMinor(unitPrice)) return err('invalid_input', { field: 'unitPriceMinor' });
    if (line.taxCode !== undefined && line.taxCode !== null && line.taxCode !== 'none') return err('unit_line_no_vat', { field: 'taxCode', category: cat.id, hint: 'a km or meal allowance carries no input VAT' });
    if (line.currency !== undefined && line.currency !== baseCurrencyOf(ctx)) return err('invalid_input', { field: 'currency', reason: 'a unit line is in the book currency' });
    line.amountMinor = Math.round((quantityMilli * unitPrice) / 1000);
    line.taxCode = null;
  }
  // sp-exp-negative (`spesen.negative_lines`, default off): a refunded ticket or a private share. A
  // negative line carries no VAT code (a Vorsteuer correction is not a claim line).
  const negativeOn = getSetting<string>(ctx, 'spesen.negative_lines') === 'on';
  if (!Number.isSafeInteger(line.amountMinor) || line.amountMinor === 0 || (line.amountMinor < 0 && !negativeOn)) return err('invalid_input', { field: 'amountMinor', ...(line.amountMinor < 0 ? { reason: 'negative lines are off (spesen.negative_lines)' } : {}) });
  if (line.amountMinor < 0 && line.taxCode !== undefined && line.taxCode !== null && line.taxCode !== 'none') return err('invalid_input', { field: 'taxCode', reason: 'a negative line carries no VAT code' });
  if (line.paidBy !== undefined && line.paidBy !== 'employee' && line.paidBy !== 'company') return err('invalid_input', { field: 'paidBy' });
  if (input.line.paidBy === 'company' && (stored ?? copyOf)?.paid_by !== 'company' && getSetting<string>(ctx, 'spesen.card_paid_by') !== 'on') return err('invalid_input', { field: 'paidBy', reason: 'company card lines are off (spesen.card_paid_by)' });
  if (line.private !== undefined && typeof line.private !== 'boolean') return err('invalid_input', { field: 'private' });
  if (line.private === true) {
    if (line.paidBy !== 'company') return err('invalid_input', { field: 'private', reason: 'a private part is one the company card paid; what the person paid for themselves is no expense' });
    if (line.amountMinor < 0) return err('invalid_input', { field: 'amountMinor', reason: 'a private part is written as a positive amount' });
    if (typeof input.line.taxCode === 'string' && input.line.taxCode !== 'none') return err('invalid_input', { field: 'taxCode', reason: 'a private part carries no input VAT (MWSTG Art. 28)' });
    // No cost of the firm: no VAT, no project, no cost centre, not billed on.
    Object.assign(line, { taxCode: null, billable: false });
    delete line.projectId;
    delete line.costCenterId;
  }
  // sp-exp-tax-manual is not built (D240 handoff): A02 recomputes the tax from the booked base, so a typed
  // tax needs the receipt split into a taxed and an untaxed line (expense_line_split does that by hand).
  if (line.taxAmountMinor !== undefined) return err('invalid_input', { field: 'taxAmountMinor', reason: 'split the receipt into a taxed and an untaxed line (expense_line_split)' });
  const ownNoteMax = getSetting<number>(ctx, 'spesen.eigenbeleg_max_minor');
  if (line.ownNote !== undefined && line.ownNote.trim() !== '' && Math.abs(line.amountMinor) > ownNoteMax) {
    return err('own_note_over_limit', { field: 'ownNote', limitMinor: ownNoteMax, hint: 'over this amount a receipt is needed (spesen.eigenbeleg_max_minor)' });
  }

  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined || !mayWriteFor(ctx, claim.employee_id)) return err('not_found', { claimId: input.claimId });
  if (claim.status !== 'draft') return err('invalid_transition', { claimId: claim.id, status: claim.status, reason: 'lines are editable only in draft' });
  // D285 wo-project-cc (`billing.project_cost_centre`, off by default): a NEW line for a project that names no cost
  // centre of its own takes the project's, before the person's default (the project is the more specific choice,
  // non-author check N1), and again after it when the project itself came from the person. An edit keeps what it names.
  if (line.private !== true && line.lineId === undefined && line.costCenterId === undefined && line.projectId !== undefined) {
    const projectCc = projectCostCenterDefault(ctx, line.projectId);
    if (projectCc !== undefined) line.costCenterId = projectCc;
  }
  // sp-emp-defaults (D240, `spesen.employee_defaults` off): a NEW line without a cost centre or project takes
  // the person's. An edit keeps what it names; the defaults never overwrite a choice.
  if (line.private !== true && line.lineId === undefined && getSetting<string>(ctx, 'spesen.employee_defaults') === 'on') {
    const emp = employeeRow(ctx, claim.employee_id);
    if (line.costCenterId === undefined && emp?.default_cost_center_id) line.costCenterId = emp.default_cost_center_id;
    if (line.projectId === undefined && emp?.default_project_id) line.projectId = emp.default_project_id;
  }
  if (line.lineId === undefined && line.costCenterId === undefined && line.projectId !== undefined) {
    const projectCc = projectCostCenterDefault(ctx, line.projectId);
    if (projectCc !== undefined) line.costCenterId = projectCc;
  }
  // sp-use-project-tenant (D240, D239 pj-exp-tenant, a Fix row): the project must be THIS workspace's, the
  // cost-centre pattern below; the FK alone checks existence in any workspace.
  if (line.projectId !== undefined) {
    const project = ctx.store.db.prepare('SELECT id FROM project WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.projectId) as { id: string } | undefined;
    if (project === undefined) return err('invalid_reference', { field: 'projectId' });
  }

  const base = baseCurrencyOf(ctx);
  const currency = line.currency ?? base;
  if (typeof currency !== 'string') return err('invalid_input', { field: 'currency' });

  // §H-FX: a base-currency line converts nothing; a foreign line converts ONCE at the given or
  // resolved rate and stores the trio (txn amount, base amount, rate).
  let amountBase: number;
  let fxRate: string | null = null;
  if (currency === base) {
    amountBase = line.amountMinor;
  } else {
    const resolution = resolveFxRate(ctx, {
      currency,
      date: line.expenseDate,
      ...(line.fxRate !== undefined ? { explicitRate: line.fxRate } : {}),
    });
    if (!resolution.ok) return resolution;
    if (line.amountBaseMinor !== undefined) {
      // sp-exp-fx-base (D240, a Fix row): a typed CHF amount (the card statement's) is the paid figure, so the
      // stored rate is the one it implies, never a resolved rate it does not match (the trio always agrees).
      if (!Number.isSafeInteger(line.amountBaseMinor) || line.amountBaseMinor === 0) return err('invalid_input', { field: 'amountBaseMinor' });
      amountBase = line.amountBaseMinor;
      // An edit that touches none of the three keeps the rate as it is written.
      const untouched = stored !== undefined && stored.fx_rate === line.fxRate && stored.amount_minor === line.amountMinor && stored.amount_base_minor === line.amountBaseMinor;
      fxRate = untouched ? stored.fx_rate : impliedRate(line.amountBaseMinor, line.amountMinor);
    } else {
      fxRate = resolution.resolved.rate;
      amountBase = convertMinorOnce(line.amountMinor, fxRate);
    }
  }

  // The tax code (§H-VAT-TRACE): resolved ONCE by A05 through the SAME `computeLineTax` that
  // `buildVatLines` will use at post, so the stored trace and the posted figures cannot drift. Only
  // an input-side code is admitted on an expense (an output/exempt code describes turnover).
  // sp-cat-default-tax: an absent code takes the category's; an explicit null or 'none' is no code.
  // Critic 25.11 P4 (`spesen.foreign_receipt_vat`, default `none`): a receipt in a foreign currency carries
  // foreign VAT, which is no Swiss Vorsteuer, so it takes no code from its category; a code the person names
  // stays (an import or Bezugsteuer case). `category_code` keeps the category's code, with the foreign_vat warning.
  const foreignNone = currency !== base && getSetting<string>(ctx, 'spesen.foreign_receipt_vat') === 'none';
  let taxCode: string | null = line.taxCode === undefined ? (foreignNone ? null : cat.defaultTaxCode) : line.taxCode;
  const warnings: string[] = [];
  // Critic 25.11 P5: a unit price above the category's warns, on the line and again at approval.
  if (unitPrice !== null && cat.unitPriceMinor !== null && unitPrice > cat.unitPriceMinor) warnings.push('over_unit_rate');
  // sp-rule-vat-no-receipt (D240, a Fix row, e20, MWSTG Art. 28): no receipt and no own note means no
  // Vorsteuer. `drop_code` (default) drops the code with a warning; `warn` keeps it and warns.
  const hasReceipt = line.receiptDocumentId !== undefined;
  const hasOwnNote = typeof line.ownNote === 'string' && line.ownNote.trim() !== '';
  if (taxCode !== null && taxCode !== 'none' && !hasReceipt && !hasOwnNote) {
    if (getSetting<string>(ctx, 'spesen.vat_without_receipt') === 'drop_code') {
      taxCode = null;
      warnings.push('vat_dropped_no_receipt');
    } else {
      warnings.push('vat_without_receipt');
    }
  }
  let taxBase: number | null = null;
  let taxAmount: number | null = null;
  if (taxCode !== null && taxCode !== 'none') {
    const computed = computeLineTax(ctx, { amountMinor: amountBase, amountIsGross: true, taxCode, supplyDate: line.expenseDate });
    if (!computed.ok) return computed;
    if (!EXPENSE_TAX_KINDS.has(computed.kind as string)) {
      return err('needs_input_tax_code', { field: 'taxCode', taxCode, kind: computed.kind });
    }
    taxBase = computed.netMinor as number;
    taxAmount = computed.taxMinor as number;
  } else {
    taxCode = null;
  }

  // The expense account: an explicit one, else the category default number. Validated for type and
  // that it is not a reserved role/money account.
  const explicitAcc = line.expenseAccountId !== undefined ? readAccountById(ctx, line.expenseAccountId) : undefined;
  if (line.expenseAccountId !== undefined && (explicitAcc === undefined || explicitAcc.archived === 1)) {
    return err('needs_account', { field: 'expenseAccountId', reason: explicitAcc === undefined ? 'unknown' : 'archived' });
  }
  const acc = explicitAcc ?? readAccountByNumber(ctx, cat.accountNumber);
  if (acc === undefined || acc.archived === 1) {
    return err('needs_account', { field: 'category', reason: 'missing', number: cat.accountNumber });
  }
  if (!EXPENSE_ACCOUNT_TYPES.has(acc.type)) {
    return err('needs_account', { field: 'expenseAccountId', reason: 'not_an_expense_or_asset_account', accountNumber: acc.number });
  }
  if (RESERVED_EXPENSE_ACCOUNTS.has(acc.number)) {
    return err('needs_account', { field: 'expenseAccountId', reason: 'reserved_account', accountNumber: acc.number });
  }
  if (line.costCenterId !== undefined) {
    const cc = ctx.store.db
      .prepare('SELECT id, archived FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.costCenterId) as { id: string; archived: number } | undefined;
    // One archived since stays on a line that has it; it is not taken anew.
    if (cc === undefined || (cc.archived === 1 && line.costCenterId !== stored?.cost_center_id)) return err('invalid_reference', { field: 'costCenterId' });
  }
  if (line.receiptDocumentId !== undefined) {
    const doc = ctx.store.db
      .prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.receiptDocumentId) as { id: string } | undefined;
    if (doc === undefined) return err('invalid_reference', { field: 'receiptDocumentId' });
    // Security review (re-link hijack): the receipt is linked to this claim on write (`linkLineReceipt`),
    // so a file filed against another record is refused here, before anything is written.
    const elsewhere = refuseReceiptLink(ctx, line.receiptDocumentId, 'expense_claim', claim.id);
    if (elsewhere !== undefined) return elsewhere;
  }


  if (line.private !== true) warnings.push(...lineRuleWarnings(ctx, claim, cat, { ...line, amountBase, currency, taxCode }));

  const scopedKey = JSON.stringify(['expense_line_upsert', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_line_upsert');
  if (replayed !== undefined) return replayed;

  const existing = line.lineId !== undefined
    ? (ctx.store.db.prepare('SELECT * FROM expense_line WHERE workspace_id = ? AND id = ? AND claim_id = ?').get(ctx.workspaceId, line.lineId, claim.id) as LineRow | undefined)
    : undefined;
  if (line.lineId !== undefined && existing === undefined) return err('not_found', { lineId: line.lineId });
  // Critic 25.11 P5 (sp-km-rate): a unit price other than the category's is an override, so it carries the
  // person's reason (kept on the line). An edit that keeps the price the line was written with keeps its
  // reason (sp-km-dated: a later category rate change never asks again); back at the category rate, none.
  let unitPriceReason: string | null = null;
  if (unitPrice !== null && cat.unitPriceMinor !== null && unitPrice !== cat.unitPriceMinor) {
    const given = typeof line.unitPriceReason === 'string' && line.unitPriceReason.trim() !== '' ? line.unitPriceReason.trim() : null;
    const kept = existing !== undefined && existing.unit_price_minor === unitPrice ? (existing.unit_price_reason ?? null) : null;
    const dated = existing !== undefined && existing.unit_price_minor === unitPrice;
    unitPriceReason = given ?? kept;
    if (unitPriceReason === null && !dated) {
      return err('needs_reason', { field: 'unitPriceReason', category: cat.id, unitPriceMinor: unitPrice, categoryUnitPriceMinor: cat.unitPriceMinor, hint: 'say why this line uses a rate other than the category rate' });
    }
  }
  // The raw key is unique per workspace on `expense_line` (the partial index), so a NEW line under a key
  // another line already holds (another claim's, or an inner write's from K1's own scope) is refused by
  // name here, as `createClaim` does, rather than escaping as a driver constraint throw.
  if (existing === undefined) {
    const holder = ctx.store.db
      .prepare('SELECT id, claim_id FROM expense_line WHERE workspace_id = ? AND idempotency_key = ?')
      .get(ctx.workspaceId, input.idempotencyKey) as { id: string; claim_id: string } | undefined;
    if (holder !== undefined) return err('idempotency_key_conflict', { idempotencyKey: input.idempotencyKey, lineId: holder.id, claimId: holder.claim_id });
  }
  // R1 (N02, `../files/receiptGuard.ts`): a receipt that already evidences another live booking (a filing
  // row, a bill's or another claim's pointer, a Vorschlag's reservation) is judged before the line
  // points at it, BEFORE the memo, so a refusal is never memoised. A line that keeps its receipt is not
  // judged again. A pass records nothing here: the line's link (`linkLineReceipt` -> `linkFile`) meets
  // the same guard under the same confirmation inside the act and records it there, once.
  if (line.receiptDocumentId !== undefined && line.receiptDocumentId !== existing?.receipt_document_id) {
    const doc = ctx.store.db
      .prepare('SELECT sha256 FROM stored_file WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.receiptDocumentId) as { sha256: string } | undefined;
    if (doc !== undefined) {
      // A41.3 re-cut v3: the assignment hold first (read-only); the guard then does not count what the plan
      // releases (the line's link, `linkLineReceipt` -> `linkFile`, applies the plan inside the act).
      const plan = holdPlan(ctx, { sha256: doc.sha256, fileId: line.receiptDocumentId, target: { kind: 'expense_claim', id: claim.id }, act: 'link' });
      if ((plan as { ok?: unknown }).ok === false) return plan as Result;
      const except = (plan as HoldPlan).exceptAssignmentIds;
      const judged = receiptHolderGuard(ctx, doc.sha256, { kind: 'expense_claim', id: claim.id }, except.length > 0 ? { exceptAssignmentIds: except } : {});
      if ((judged as { ok?: unknown }).ok === false) return judged as Result;
    }
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_line_upsert', () => {
    const now = ctx.clock.now();
    if (existing === undefined) {
      const id = ctx.ids.next('eln');
      ctx.store.db
        .prepare(
          `INSERT INTO expense_line
             (id, workspace_id, claim_id, expense_date, category, description, amount_minor, currency,
              amount_base_minor, fx_rate, tax_code, tax_base_minor, tax_amount_minor, expense_account_id,
              cost_center_id, receipt_document_id, project_id, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, claim.id, line.expenseDate, line.category, line.description ?? null, line.amountMinor, currency, amountBase, fxRate, taxCode, taxBase, taxAmount, acc.id, line.costCenterId ?? null, line.receiptDocumentId ?? null, line.projectId ?? null, input.idempotencyKey, now, now);
      writeLineExtras(ctx, id, line, cat, quantityMilli, unitPrice, warnings, unitPriceReason);
      linkLineReceipt(ctx, line.receiptDocumentId, claim.id);
      return ok({ lineId: id, warnings, ...suggestion(ctx, line), claim: claimEcho(ctx, claim) });
    }
    ctx.store.db
      .prepare(
        `UPDATE expense_line SET expense_date = ?, category = ?, description = ?, amount_minor = ?, currency = ?,
             amount_base_minor = ?, fx_rate = ?, tax_code = ?, tax_base_minor = ?, tax_amount_minor = ?,
             expense_account_id = ?, cost_center_id = ?, receipt_document_id = ?, project_id = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(line.expenseDate, line.category, line.description ?? null, line.amountMinor, currency, amountBase, fxRate, taxCode, taxBase, taxAmount, acc.id, line.costCenterId ?? null, line.receiptDocumentId ?? null, line.projectId ?? null, now, ctx.workspaceId, existing.id);
    writeLineExtras(ctx, existing.id, line, cat, quantityMilli, unitPrice, warnings, unitPriceReason);
    linkLineReceipt(ctx, line.receiptDocumentId, claim.id);
    return ok({ lineId: existing.id, warnings, ...suggestion(ctx, line), claim: claimEcho(ctx, claim) });
  });
}

/** The D240 columns of a line, written in the line's own transaction. */
function writeLineExtras(ctx: WorkspaceContext, lineId: string, line: ClaimLineInput, cat: CategoryDef, quantityMilli: number | null, unitPrice: number | null, warnings: string[], unitPriceReason: string | null): void {
  ctx.store.db
    .prepare(
      `UPDATE expense_line SET merchant = ?, merchant_vat_no = ?, quantity_milli = ?, unit_price_minor = ?, own_note = ?, billable = ?, paid_by = ?,
              guests = ?, venue = ?, purpose = ?, lohnausweis_class = ?, tax_manual = ?, warnings_json = ?, unit_price_reason = ?
        WHERE workspace_id = ? AND id = ?`,
    )
    .run(
      line.merchant?.trim() || null,
      line.merchantVatNo?.trim() || null,
      quantityMilli,
      unitPrice,
      line.ownNote?.trim() || null,
      line.billable === true ? 1 : 0,
      line.paidBy ?? 'employee',
      line.guests?.trim() || null,
      line.venue?.trim() || null,
      line.purpose?.trim() || null,
      line.private === true ? PRIVATE_CLASS : cat.lohnausweisClass,
      line.taxAmountMinor !== undefined ? 1 : 0,
      warnings.length > 0 ? JSON.stringify(warnings) : null,
      unitPriceReason,
      ctx.workspaceId,
      lineId,
    );
}

/**
 * sp-rule-* (D240, sp-rule-warn): every rule WARNS, on the line and again at approval; none refuses by itself.
 * The receipt rule is the one that may refuse, at submit and only by `spesen.receipt_missing`.
 */
function lineRuleWarnings(
  ctx: WorkspaceContext,
  claim: ClaimRow,
  cat: CategoryDef,
  l: ClaimLineInput & { amountBase: number; currency: string; taxCode: string | null; lineId?: string },
): string[] {
  const w: string[] = [];
  const today = bookToday(ctx);
  const abs = Math.abs(l.amountBase);
  if (getSetting<string>(ctx, 'spesen.future_check') === 'warn' && l.expenseDate > today) w.push('future_date');
  const maxAge = getSetting<number>(ctx, 'spesen.max_age_days');
  if (maxAge > 0 && daysBetween(l.expenseDate, today) > maxAge) w.push('too_old');
  const maxAmount = getSetting<number>(ctx, 'spesen.line_warn_over_minor');
  if (maxAmount > 0 && abs > maxAmount) w.push('over_amount');
  if (overCap(ctx, claim.employee_id, { id: l.lineId ?? '', category: cat.id, expenseDate: l.expenseDate, amountBase: l.amountBase })) w.push('over_category_cap');
  const text = (l.description ?? '').trim() !== '' || (l.purpose ?? '').trim() !== '';
  if (cat.requires.includes('text') && !text) w.push('needs_text');
  if (cat.requires.includes('guests') && (l.guests ?? '').trim() === '') w.push('needs_guests');
  if (cat.requires.includes('receipt') && l.receiptDocumentId === undefined) w.push('needs_receipt');
  // MWSTV Art. 57: over CHF 400 the receipt must name the company as recipient to carry Vorsteuer.
  if (getSetting<string>(ctx, 'spesen.vat_receipt_check') === 'warn' && l.taxCode !== null && abs > 40000) w.push('vat_receipt_company');
  // e13: a foreign receipt carries foreign VAT, which is no Swiss Vorsteuer.
  if (getSetting<string>(ctx, 'spesen.foreign_vat_check') === 'warn' && l.taxCode !== null && l.currency !== baseCurrencyOf(ctx)) w.push('foreign_vat');
  if (getSetting<string>(ctx, 'spesen.duplicate_check') === 'warn') {
    const dup = ctx.store.db
      .prepare(
        `SELECT 1 AS one FROM expense_line l JOIN expense_claim c ON c.id = l.claim_id
          WHERE l.workspace_id = ? AND c.employee_id = ? AND c.status NOT IN ('cancelled', 'rejected', 'reversed')
            AND l.amount_minor = ? AND l.currency = ? AND l.expense_date = ? AND l.id <> ? LIMIT 1`,
      )
      .get(ctx.workspaceId, claim.employee_id, l.amountMinor, l.currency ?? baseCurrencyOf(ctx), l.expenseDate, l.lineId ?? '') as { one: number } | undefined;
    if (dup !== undefined) w.push('duplicate_amount');
  }
  // sp-emp-ended: a line after the person's exit warns.
  const emp = ctx.store.db.prepare('SELECT ends_on FROM employee WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, claim.employee_id) as { ends_on: string | null } | undefined;
  if (emp?.ends_on && l.expenseDate > emp.ends_on) w.push('after_exit');
  if (cat.lohnausweisClass === 'salary') w.push('salary_not_expense');
  return w;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** sp-rule-merchant (`spesen.merchant_memory`, default off): the merchant's last category and code, proposed. */
function suggestion(ctx: WorkspaceContext, line: ClaimLineInput): { suggestion?: { category: string; taxCode: string | null } } {
  if (getSetting<string>(ctx, 'spesen.merchant_memory') !== 'on' || (line.merchant ?? '').trim() === '') return {};
  const row = ctx.store.db
    .prepare('SELECT category, tax_code FROM expense_line WHERE workspace_id = ? AND lower(merchant) = lower(?) ORDER BY updated_at DESC, id DESC LIMIT 1 OFFSET 1')
    .get(ctx.workspaceId, (line.merchant as string).trim()) as { category: string; tax_code: string | null } | undefined;
  return row === undefined ? {} : { suggestion: { category: row.category, taxCode: row.tax_code } };
}

/**
 * N01 critic finding 3 (N02 US-N02.4): a line's receipt IS the claim's Beleg, so it is linked to the
 * claim (E00 `linkFile`, kind `expense_claim`), in the line's own transaction, the way A17's
 * `attach_receipt` links a bill's Beleg. The claim is not posted yet, so the link derives nothing now
 * (D63); E02's approval runs the posting hook and the floor attaches then. Both doors get it: the
 * direct `expense_line_upsert` and the capture commit, which writes its line through here.
 */
function linkLineReceipt(ctx: WorkspaceContext, fileId: string | undefined, claimId: string): void {
  if (fileId === undefined) return;
  const linked = linkFile(ctx, { fileId, entityKind: 'expense_claim', entityId: claimId });
  // A refusal here (A41.3 v3: a receipt an active assignment holds on a bank line, `receipt_assigned`, or the
  // receipt guard) is THROWN with its own answer, so the line rolls back with it and the caller is told why.
  if (!linked.ok) throw new ReceiptGuardAbort(linked as Err);
}

// --- submit ---------------------------------------------------------------------------------------

/** A line needs a receipt when its base amount is over the threshold, it is not a unit line (km, meal flat),
 *  and neither a receipt nor an own note within its limit backs it. */
export function receiptMissing(l: LineRow, thresholdMinor: number, ownNoteMaxMinor: number): boolean {
  // A private part is no cost: the bill stands on the line it was cut from.
  if (l.receipt_document_id !== null || isPrivatePart(l)) return false;
  if (l.quantity_milli !== null && l.quantity_milli !== undefined) return false;
  if (Math.abs(l.amount_base_minor) <= thresholdMinor) return false;
  const ownNote = typeof l.own_note === 'string' && l.own_note.trim() !== '';
  return !(ownNote && Math.abs(l.amount_base_minor) <= ownNoteMaxMinor);
}

export interface ClaimSubmitInput {
  claimId: string;
  idempotencyKey: string;
}

export function submitClaim(ctx: WorkspaceContext, input: ClaimSubmitInput): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['expense_claim_submit', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_submit');
  if (replayed !== undefined) return replayed;

  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined || !mayWriteFor(ctx, claim.employee_id)) return err('not_found', { claimId: input.claimId });
  if (claim.status !== 'draft') return err('invalid_transition', { claimId: claim.id, status: claim.status });

  const lines = readLineRows(ctx, claim.id);
  if (lines.length === 0) return err('empty_claim', { claimId: claim.id });

  // sp-rule-receipt-amount and sp-rule-receipt-mode (D240): the threshold and what a missing receipt does are
  // settings (defaults: over CHF 50, refuse, today's rule). An Eigenbeleg (own note) up to its own limit counts.
  const threshold = getSetting<number>(ctx, 'spesen.receipt_required_over_minor');
  const ownNoteMax = getSetting<number>(ctx, 'spesen.eigenbeleg_max_minor');
  const missing = lines.filter((l) => receiptMissing(l, threshold, ownNoteMax)).map((l) => l.id);
  const receiptMode = getSetting<string>(ctx, 'spesen.receipt_missing');
  if (missing.length > 0 && receiptMode === 'refuse') return err('receipt_required', { claimId: claim.id, lineIds: missing, thresholdMinor: threshold });

  const totalBase = payableTotal(lines);
  // US-E02.14: a claim below zero is a debt of the person, unless the company refuses that.
  if (totalBase < 0 && getSetting<string>(ctx, 'spesen.person_debt') === 'refuse') {
    return err('negative_claim', { claimId: claim.id, totalBaseMinor: totalBase, setting: 'spesen.person_debt', hint: 'a claim owes the person a positive amount: put the private part into a claim that holds at least as much own cost, or allow a debt of the person (spesen.person_debt)' });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_submit', () => {
    const now = ctx.clock.now();
    // Critic 25.11 P2: the claimant's login is stamped here, and the first stamp sticks (a resubmit after a
    // return keeps it), so four-eyes reads it whatever the roster link says at decision time.
    const claimant = employeeRow(ctx, claim.employee_id)?.actor_ref ?? null;
    // K6: the submit through the one status door (`draft -> submitted`, guarded on `draft` as before). The first
    // stamp sticks: the column is read in this transaction, as the former COALESCE read it.
    const stamped = (ctx.store.db.prepare('SELECT claimant_actor FROM expense_claim WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, claim.id) as { claimant_actor: string | null } | undefined)?.claimant_actor ?? null;
    // The lines freeze with the submit, so the hint of the maximum is stored as the day stands now.
    const say = ctx.store.db.prepare('UPDATE expense_line SET warnings_json = ? WHERE workspace_id = ? AND id = ?');
    for (const l of lines) {
      const now = lineWarnings(ctx, claim, l);
      if (now.length !== parseWarnings(l.warnings_json ?? null).length) say.run(now.length > 0 ? JSON.stringify(now) : null, ctx.workspaceId, l.id);
    }
    moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'draft', to: 'submitted', set: { total_base_minor: totalBase, submitted_at: now, claimant_actor: stamped ?? claimant } });
    // sp-rep-number (D240, `spesen.number_mask` empty = none): the number is given once, at the first submit.
    if ((claim.number ?? null) === null) {
      const number = nextClaimNumber(ctx, now);
      if (number !== null) ctx.store.db.prepare('UPDATE expense_claim SET number = ? WHERE workspace_id = ? AND id = ? AND number IS NULL').run(number, ctx.workspaceId, claim.id);
    }
    ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'submit', actor: ctx.actor, at: now });
    // sp-rep-notify (D240, `spesen.notify` on): the person's approver gets a Pendenz for the claim.
    notify(ctx, claim, 'approver', `Spesen genehmigen: ${claim.title}`);
    return ok({ claimId: claim.id, ...(missing.length > 0 ? { warnings: [{ code: 'receipt_missing', lineIds: missing }] } : {}), claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
  });
}

/**
 * sp-rep-number (D240): the next number under `spesen.number_mask`, or null when the mask is empty. The mask
 * knows {YYYY} (the submit year) and {N...} (the running number, zero-padded to the count of N), counted per
 * year over the claims already numbered for that year.
 */
function nextClaimNumber(ctx: WorkspaceContext, now: string): string | null {
  const mask = getSetting<string>(ctx, 'spesen.number_mask').trim();
  if (mask === '') return null;
  const year = bookYearOf(ctx, now);
  const bounds = yearBoundsUtc(ctx, year);
  const pad = /\{(N+)\}/.exec(mask)?.[1]?.length ?? 3;
  const prefix = mask.split(/\{N+\}/)[0]?.replace('{YYYY}', year) ?? '';
  const taken = ctx.store.db
    .prepare("SELECT COUNT(*) AS n FROM expense_claim WHERE workspace_id = ? AND number IS NOT NULL AND submitted_at >= ? AND submitted_at < ? AND number LIKE ? ESCAPE '!'")
    .get(ctx.workspaceId, bounds.from, bounds.to, `${prefix.replace(/[!%_]/g, '!$&')}%`) as { n: number };
  const seq = String(taken.n + 1).padStart(pad, '0');
  return mask.replace('{YYYY}', year).replace(/\{N+\}/, seq);
}

/**
 * sp-rep-notify (D240, `spesen.notify` on): a Pendenz (E03 task) for the person's approver on submit, or for
 * the claimant on return. It needs a login to land on: an approver or claimant with no user is skipped.
 */
function notify(ctx: WorkspaceContext, claim: ClaimRow, who: 'approver' | 'claimant', title: string): void {
  if (getSetting<string>(ctx, 'spesen.notify') !== 'on') return;
  const emp = employeeRow(ctx, claim.employee_id);
  const actor = who === 'approver' ? (emp?.approver_actor ?? null) : (emp?.actor_ref ?? null);
  if (actor === null || actor === ctx.actor) return;
  const user = ctx.store.db.prepare('SELECT id FROM user WHERE actor_id = ?').get(actor) as { id: string } | undefined;
  if (user === undefined) return;
  const made = createTask(ctx, { title, assigneeUserId: user.id, entityKind: 'expense_claim', entityId: claim.id });
  if (!made.ok) throw new ClaimAbort(made);
}

// --- the shared posting-leg builder (approve preview + post read the SAME function) ---------------

interface PostingPlan {
  lines: LineInput[];
  totalBaseMinor: number;
  payableAccountId: string;
}

/**
 * What the claim owes the PERSON: every line but the salary-class ones and those the company card paid, less the private
 * parts on the card. Below zero the person owes the firm (US-E02.14).
 */
export function payableTotal(lines: LineRow[]): number {
  return lines.reduce((n, l) => {
    if (isPrivatePart(l)) return n - l.amount_base_minor;
    return l.lohnausweis_class === 'salary' || l.paid_by === 'company' ? n : n + l.amount_base_minor;
  }, 0);
}

/** Does an approval book this line? A `salary` line (the commute, D240 sp-acct-commute) is pay and goes to the payroll. */
export function claimLineBooks(line: { readonly lohnausweis_class?: string | null }): boolean {
  return line.lohnausweis_class !== 'salary';
}

/**
 * The day an approval books a claim on, known before it is approved (D240, sp-rep-posting-date): the last day among ALL
 * its lines under `spesen.posting_date` = last_expense_day, else null, because then it is the day of the approval. The
 * approval and the seal of a year (`checklists/yearDrafts.ts`) both ask here.
 */
export function claimPostingDay(ctx: WorkspaceContext, lines: readonly { readonly expense_date: string }[]): string | null {
  if (getSetting<string>(ctx, 'spesen.posting_date') !== 'last_expense_day') return null;
  return lines.reduce<string | null>((day, l) => (day === null || l.expense_date > day ? l.expense_date : day), null);
}

function buildPostingPlan(ctx: WorkspaceContext, lines: LineRow[]): PostingPlan | Result {
  const payableNo = payableNumber(ctx);
  const payable = readAccountByNumber(ctx, payableNo);
  if (payable === undefined || payable.archived === 1) {
    return err('needs_account', { role: 'employee_payable', number: payableNo, reason: payable === undefined ? 'missing' : 'archived' });
  }
  const legs: LineInput[] = [];
  let card: AccountRow | undefined;
  for (const l of lines) {
    if (l.expense_account_id === null) return err('needs_account', { field: 'expenseAccountId', lineId: l.id, reason: 'missing' });
    // sp-acct-commute (D240): a line in the `salary` class (the commute, ESTV Ziffer 2) is pay, not Spesen:
    // it is not posted here and not reimbursed; approve lists it for the payroll (area 12).
    if (!claimLineBooks(l)) continue;
    // sp-card-paid-by: a company card line books on the card account, never against the person.
    let counter = payable.id;
    if (l.paid_by === 'company') {
      const cardNo = getSetting<string>(ctx, 'spesen.card_account').trim();
      if (cardNo === '') return err('needs_setting', { key: 'spesen.card_account', hint: 'name the company card account first' });
      card = card ?? readAccountByNumber(ctx, cardNo);
      if (card === undefined || card.archived === 1) return err('needs_account', { role: 'company_card', number: cardNo, reason: card === undefined ? 'missing' : 'archived' });
      counter = card.id;
    }
    // US-E02.14: the person's own part of the card's bill is their debt, never a cost.
    if (isPrivatePart(l)) {
      legs.push({ account: payable.id, debit: l.amount_base_minor }, { account: counter, credit: l.amount_base_minor });
      continue;
    }
    // sp-exp-negative: a refunded ticket or a private share reduces the cost and the debt, no VAT.
    if (l.amount_base_minor < 0) {
      const abs = -l.amount_base_minor;
      legs.push({ account: counter, debit: abs }, { account: l.expense_account_id, credit: abs, ...(l.cost_center_id !== null ? { costCenter: l.cost_center_id } : {}) });
      continue;
    }
    let vatLines: LineInput[];
    try {
      vatLines = buildVatLines(ctx, {
        counterAccount: counter,
        revenueOrExpenseAccount: l.expense_account_id,
        amountMinor: l.amount_base_minor,
        amountIsGross: true,
        // An expense of a day outside the VAT duty deducts nothing: its tax is cost.
        taxCode: vatCodeOfTheDay(ctx, l.tax_code, l.expense_date),
        direction: 'input',
        supplyDate: l.expense_date,
        ...(l.cost_center_id !== null ? { costCenterId: l.cost_center_id } : {}),
      }) as unknown as LineInput[];
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.startsWith('missing_vat_account:')) {
        return err('needs_account', { role: 'vatAccount', number: message.split(': ')[1] ?? null, reason: 'missing' });
      }
      return err('vat_build_failed', { reason: message, lineId: l.id });
    }
    legs.push(...vatLines);
  }
  const totalBaseMinor = payableTotal(lines);
  return { lines: legs, totalBaseMinor, payableAccountId: payable.id };
}

/** Read the posted entry back and refuse anything that is not the posting we planned (§H-AUDIT). */
function verifyPosting(ctx: WorkspaceContext, entryId: string, expected: { date: string; payableAccountId: string; totalBaseMinor: number }): Record<string, unknown> | null {
  const entry = ctx.store.db
    .prepare('SELECT status, date, source FROM journal_entry WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, entryId) as { status: string; date: string; source: string } | undefined;
  if (entry === undefined) return { reason: 'entry_absent' };
  if (entry.status !== 'posted') return { reason: 'entry_not_posted', status: entry.status };
  if (entry.source !== EXPENSE_CLAIM_SOURCE) return { reason: 'wrong_source', source: entry.source };
  if (entry.date !== expected.date) return { reason: 'wrong_date', date: entry.date };
  const credited = ctx.store.db
    .prepare('SELECT COALESCE(SUM(base_credit_minor - base_debit_minor), 0) AS net FROM journal_line WHERE entry_id = ? AND account_id = ?')
    .get(entryId, expected.payableAccountId) as { net: number };
  if (credited.net !== expected.totalBaseMinor) return { reason: 'payable_mismatch', credited: credited.net, expected: expected.totalBaseMinor };
  const totals = ctx.store.db
    .prepare('SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c FROM journal_line WHERE entry_id = ?')
    .get(entryId) as { d: number; c: number };
  if (totals.d !== totals.c) return { reason: 'unbalanced', debitMinor: totals.d, creditMinor: totals.c };
  return null;
}

// --- approve (posts via A02) ----------------------------------------------------------------------

export interface ClaimApproveInput {
  claimId: string;
  confirm?: boolean;
  /**
   * e21 (D240, sp-rep-four-eyes): the claimant has no linked login, so TILL cannot tell whether the approver
   * is the claimant. The approver states they are not (`confirmNotClaimant: true`); a given reason is kept.
   */
  confirmNotClaimant?: boolean;
  /** sp-rep-sole (D240): a person approves their OWN claim under `spesen.self_approval = allow_with_reason`. */
  confirmSelfApproval?: boolean;
  /** US-E02.14: how the person's debt comes back when the claim is below zero (default `spesen.person_debt`). */
  debtWay?: string;
  /** D204: optional; recorded on the claim and in the audit row when given. */
  reason?: string;
  idempotencyKey: string;
}

/**
 * THE FOUR-EYES CHOKEPOINT (D240 sp-rep-four-eyes, a Fix row). Every approval, from the Studio, the agent,
 * a rule firing (it runs as its author) or a bulk call, passes here BEFORE anything is written.
 *
 *  - `agent_cannot_approve`: a governed seat (the local agent, a served agent member, a plugin call) never
 *    approves (e7, sp-perm-agent-draft). The agent drafts; a person approves. This also closes the agent path
 *    of the self-approval: an agent acting for the claimant cannot approve on the claimant's behalf.
 *  - `self_approval`: the approver created the claim, IS the employee's linked login, or IS the linked
 *    contact. Under `spesen.self_approval = allow_with_reason` a PERSON may pass with `confirmSelfApproval`
 *    when nobody else in the workspace holds `spesen.approve` (sp-rep-sole), never inside a rule firing.
 *  - `claimant_unlinked`: the employee has no linked login, so a claim someone ELSE drafted could be the
 *    approver's own (the defect: the old rule only compared the creator). The approver confirms they are not
 *    the claimant (`confirmNotClaimant`), and the confirmation and any reason are kept (e21).
 */
export type FourEyesVerdict = { kind: 'pass'; reason: string | null; self: boolean } | { kind: 'refuse'; result: Result };

export function fourEyes(ctx: WorkspaceContext, claim: ClaimRow, employee: EmployeeRow, input: { confirm?: boolean; confirmNotClaimant?: boolean; confirmSelfApproval?: boolean; reason?: string }): FourEyesVerdict {
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if (isGovernedSeat(ctx.store, ctx.actor)) {
    return { kind: 'refuse', result: err('agent_cannot_approve', { claimId: claim.id, hint: 'the agent drafts and submits claims; a person approves them' }) };
  }
  // Critic 25.11 P2: the claimant's login is the one STAMPED at submit as well as the roster's live link,
  // because hr.manage may move the link (an unlinked or relinked claimant must not approve their own claim).
  const stamped = claim.claimant_actor ?? null;
  // D264: the same PERSON, so a member's own API token counts as the member (`samePerson`).
  const same = (other: string | null): boolean => samePerson(ctx.store, ctx.workspaceId, other, ctx.actor);
  const self =
    same(claim.created_by) ||
    same(stamped) ||
    same(employee.actor_ref) ||
    (employee.contact_id !== null && employee.contact_id === ctx.actor);
  if (self) {
    const mode = getSetting<string>(ctx, 'spesen.self_approval');
    if (mode !== 'allow_with_reason' || input.confirmSelfApproval !== true) {
      return { kind: 'refuse', result: err('self_approval', { claimId: claim.id, ...(mode === 'allow_with_reason' ? { hint: 'confirm with confirmSelfApproval when nobody else can approve' } : {}) }) };
    }
    if (ruleFiringFor(ctx)) return { kind: 'refuse', result: err('self_approval', { claimId: claim.id, reason: 'rule_firing' }) };
    if (anotherApprover(ctx)) return { kind: 'refuse', result: err('self_approval', { claimId: claim.id, reason: 'another_approver_exists' }) };
    // Critic 25.11 P1: the override is audited with the person's OWN reason, never a stand-in text (the
    // settleToOwnerAccount rule). The preview is shown without one; the confirm needs it.
    if (input.confirm === true && reason === null) {
      return { kind: 'refuse', result: err('needs_reason', { field: 'reason', claimId: claim.id, hint: 'say why you approve your own claim' }) };
    }
    return { kind: 'pass', reason, self: true };
  }
  // Unlinked: neither the roster nor the submit stamp names the claimant, so the approver states they are not.
  const unlinked = employee.actor_ref === null && stamped === null;
  if (unlinked && input.confirmNotClaimant !== true) {
    return {
      kind: 'refuse',
      result: err('claimant_unlinked', {
        claimId: claim.id,
        employeeId: employee.id,
        hint: 'the employee has no linked login, so TILL cannot tell whether you are the claimant: link the login, or confirm with confirmNotClaimant that you are not',
      }),
    };
  }
  return { kind: 'pass', reason: unlinked ? (reason ?? 'nicht die Person der Abrechnung') : reason, self: false };
}

/** Critic 25.11 P6: does approving this claim need the one-claim `confirmNotClaimant` statement? */
export function claimNeedsNotClaimantConfirm(ctx: WorkspaceContext, claimId: string): boolean {
  const claim = readClaimRow(ctx, claimId);
  if (claim === undefined) return false;
  const employee = employeeRow(ctx, claim.employee_id);
  return employee !== undefined && employee.actor_ref === null && (claim.claimant_actor ?? null) === null;
}

/** Is an automation rule firing as this actor right now? A self-approval never rides a rule (sp-rep-sole). */
function ruleFiringFor(ctx: WorkspaceContext): boolean {
  const row = ctx.store.db
    .prepare("SELECT 1 AS one FROM automation_run WHERE workspace_id = ? AND actor = ? AND status = 'running' LIMIT 1")
    .get(ctx.workspaceId, ctx.actor) as { one: number } | undefined;
  return row !== undefined;
}

/** Does another accepted PERSON of this workspace hold `spesen.approve`? (sp-rep-sole) */
function anotherApprover(ctx: WorkspaceContext): boolean {
  const rows = ctx.store.db
    .prepare(
      `SELECT u.actor_id AS actor FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.accepted_at IS NOT NULL AND u.actor_id IS NOT NULL AND u.actor_id <> ?`,
    )
    .all(ctx.workspaceId, ctx.actor) as { actor: string }[];
  return rows.some((r) => !isGovernedSeat(ctx.store, r.actor) && capabilityFor(ctx.store, ctx.workspaceId, r.actor, 'spesen.approve'));
}

export function approveClaim(ctx: WorkspaceContext, input: ClaimApproveInput): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['expense_claim_approve', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_approve');
  if (replayed !== undefined) return replayed;

  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined) return err('not_found', { claimId: input.claimId });
  if (claim.status !== 'submitted' || !canTransition('submitted', 'approved')) {
    return err('invalid_transition', { claimId: claim.id, status: claim.status });
  }
  const employee = employeeRow(ctx, claim.employee_id);
  if (employee === undefined) return err('not_found', { employeeId: claim.employee_id });

  // Four-eyes: refused BEFORE any write, and it binds an automation firing exactly as a human call,
  // because the firing runs as its rule author (`ctx.actor`), and the agent path (D240).
  const eyes = fourEyes(ctx, claim, employee, input);
  if (eyes.kind === 'refuse') return eyes.result;

  // The employee must have a vendor/both contact, because the reimbursement clears the employee-payable
  // account against that counterparty (A14). Refused here so a claim is never approved that cannot be paid.
  const contactErr = requireEmployeeContact(ctx, employee);
  if (contactErr) return contactErr;

  const lines = readLineRows(ctx, claim.id);
  if (lines.length === 0) return err('empty_claim', { claimId: claim.id });
  const plan = buildPostingPlan(ctx, lines);
  if ('ok' in plan) return plan;
  if (input.debtWay !== undefined && (!isDebtWay(input.debtWay) || plan.totalBaseMinor >= 0)) {
    return err('invalid_input', { field: 'debtWay', allowed: [...DEBT_WAYS], ...(plan.totalBaseMinor >= 0 ? { reason: 'this claim leaves no debt of the person' } : {}) });
  }
  const debt = plan.totalBaseMinor < 0 ? { amountMinor: -plan.totalBaseMinor, way: input.debtWay ?? defaultDebtWay(ctx), ways: DEBT_WAYS } : null;
  if (plan.lines.length === 0) return err('nothing_to_post', { claimId: claim.id, hint: 'every line belongs to the payroll (salary class)' });
  const forPayroll = lines.filter((l) => l.lohnausweis_class === 'salary').map((l) => ({ lineId: l.id, amountBaseMinor: l.amount_base_minor }));

  // sp-rep-posting-date (D240): `approval_day` (default, e3) or `last_expense_day` (a December claim
  // approved in January books in December). The period lock below judges the date actually posted.
  const date = claimPostingDay(ctx, lines) ?? bookToday(ctx);

  // §H-PERIOD: pre-checked BEFORE the tx, so a locked period is a structured refusal with the claim
  // untouched, never a raw DB throw and never a partial post.
  const periodOpen = assertOpenForLines(ctx, date, plan.lines);
  if (!periodOpen.ok) return periodOpen;

  const preview = {
    claimId: claim.id,
    date,
    totalBaseMinor: plan.totalBaseMinor,
    // The legs name their account number too, so a preview reads without a chart lookup (Studio, agent card).
    lines: plan.lines.map((leg) => ({ ...leg, accountNumber: readAccountById(ctx, String(leg.account))?.number ?? null })),
    payableAccountNumber: payableNumber(ctx),
    payeeContactId: employee.contact_id,
    warnings: claimWarnings(ctx, claim, lines),
    forPayroll,
    // A decision is due: how the person's debt comes back (US-E02.14).
    ...(debt !== null ? { debt } : {}),
  };
  // P8 draft-gate: without an explicit confirm the preview is returned and NOTHING is written.
  if (input.confirm !== true) return ok({ preview, confirmed: false });

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_approve', () => {
      const postingKey = `expense-claim-post-${claim.id}-${ctx.ids.next('eck')}`;
      const posted = postEvent(ctx, 'expense claim approved', {
        date,
        source: EXPENSE_CLAIM_SOURCE,
        description: `Spesen ${claim.title}`,
        idempotencyKey: postingKey,
        lines: plan.lines,
      });
      if (!posted.ok) throw new ClaimAbort(posted);
      const entryId = posted.entryId;
      const mismatch = verifyPosting(ctx, entryId, { date, payableAccountId: plan.payableAccountId, totalBaseMinor: plan.totalBaseMinor });
      if (mismatch !== null) throw new ClaimAbort(err('posting_verification_failed', { claimId: claim.id, entryId, mismatch }));

      const now = ctx.clock.now();
      // sp-use-snap-payee (D240, a Fix row): the payee is FIXED here; reimburse pays this contact.
      // K6: the approve through the one status door (`submitted -> approved`, guarded on `submitted` as before).
      moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'submitted', to: 'approved', set: { posted_entry_id: entryId, approved_at: now, approved_by: ctx.actor, approval_reason: eyes.reason, payee_contact_id: employee.contact_id, ...(debt !== null ? { debt_way: debt.way, debt_account_id: plan.payableAccountId } : {}) } });
      // N02 US-N02.4 (D63): the claim is posted evidence from this write on, so every Beleg already
      // linked to it gets its OR 958f floor in this same transaction (`src/core/files/postedFloor.ts`).
      deriveStatutoryOnPost(ctx, 'expense_claim', claim.id);
      ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: eyes.self ? 'approve_own' : 'approve', actor: ctx.actor, at: now });
      return ok({ claimId: claim.id, postedEntryId: entryId, confirmed: true, ...(debt !== null ? { debt } : {}), claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
    }),
  );
}

/** The employee's contact must exist and carry the vendor (or both) role for the A14 settlement. */
function requireEmployeeContact(ctx: WorkspaceContext, employee: EmployeeRow): Result | null {
  if (employee.contact_id === null) {
    return err('needs_employee_contact', { employeeId: employee.id, hint: 'link a contact to the employee (vendor role) so the reimbursement can settle against the employee-payable account' });
  }
  const contact = ctx.store.db
    .prepare('SELECT party_role, archived, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, employee.contact_id) as { party_role: string; archived: number; merged_into_id: string | null } | undefined;
  if (contact === undefined) return err('needs_employee_contact', { employeeId: employee.id, reason: 'unknown' });
  if (contact.merged_into_id !== null) return err('needs_employee_contact', { employeeId: employee.id, reason: 'merged' });
  if (contact.archived === 1) return err('needs_employee_contact', { employeeId: employee.id, reason: 'archived' });
  if (contact.party_role !== 'vendor' && contact.party_role !== 'both') {
    return err('needs_employee_contact', { employeeId: employee.id, reason: 'party_role', partyRole: contact.party_role, hint: 'give the contact the vendor role (contacts_tag)' });
  }
  return null;
}

// --- reject ---------------------------------------------------------------------------------------

export interface ClaimRejectInput {
  claimId: string;
  /** D204: optional; a given reason is kept on the claim, the audit row keeps who and when. */
  reason?: string;
  idempotencyKey: string;
}

export function rejectClaim(ctx: WorkspaceContext, input: ClaimRejectInput): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  // D204: no reason is required; a blank one is absent.
  const rejectReason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const scopedKey = JSON.stringify(['expense_claim_reject', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_reject');
  if (replayed !== undefined) return replayed;

  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined) return err('not_found', { claimId: input.claimId });
  // A reject touches only a SUBMITTED claim. An approved (posted) claim is corrected by an A02
  // reversing entry plus a fresh claim, never by a destructive status flip: refused here.
  if (claim.status !== 'submitted') return err('invalid_transition', { claimId: claim.id, status: claim.status });

  return runGuarded(() => ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_reject', () => {
    const now = ctx.clock.now();
    // K6: the reject through the one status door (`submitted -> rejected`).
    moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'submitted', to: 'rejected', set: { reject_reason: rejectReason, rejected_at: now } });
    ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'reject', actor: ctx.actor, at: now });
    // sp-rep-reject-copy (D240, `spesen.reject_copy` off): the lines go into a new draft for the person.
    let copyClaimId: string | null = null;
    if (getSetting<string>(ctx, 'spesen.reject_copy') === 'on') {
      const copy = duplicateClaim(ctx, { claimId: claim.id, idempotencyKey: `reject-copy-${ctx.ids.next('erc')}` });
      if (!copy.ok) throw new ClaimAbort(copy);
      copyClaimId = (copy as unknown as { claimId: string }).claimId;
    }
    return ok({ claimId: claim.id, ...(copyClaimId !== null ? { copyClaimId } : {}), claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
  }));
}

// --- cancel a draft, return a submitted claim (D240 sp-rep-cancel, sp-rep-return) -------------------

export interface ClaimCancelInput {
  claimId: string;
  reason?: string;
  idempotencyKey: string;
}

/**
 * sp-rep-cancel (D240, a Fix row): a draft nobody needs is cancelled, a status flip that keeps the record
 * (§H-AUDIT, nothing is deleted). Only a draft: a submitted claim is rejected or returned, a posted one
 * reversed. The submitter cancels their own; `hr.manage` or `spesen.approve` any.
 */
export function cancelClaim(ctx: WorkspaceContext, input: ClaimCancelInput): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['expense_claim_cancel', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_cancel');
  if (replayed !== undefined) return replayed;
  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined || !mayWriteFor(ctx, claim.employee_id)) return err('not_found', { claimId: input.claimId });
  if (claim.status === 'cancelled') return ok({ claimId: claim.id, claim: claimEcho(ctx, claim) });
  if (claim.status !== 'draft' || !canTransition('draft', 'cancelled')) return err('invalid_transition', { claimId: claim.id, status: claim.status });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_cancel', () => {
    const now = ctx.clock.now();
    // K6: the cancel through the one status door (`draft -> cancelled`); a missing reason keeps the stored one, read in
    // this transaction as the former COALESCE read it.
    const kept = (ctx.store.db.prepare('SELECT reject_reason FROM expense_claim WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, claim.id) as { reject_reason: string | null } | undefined)?.reject_reason ?? null;
    moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'draft', to: 'cancelled', set: { cancelled_at: now, reject_reason: reason ?? kept } });
    ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'cancel', actor: ctx.actor, at: now });
    return ok({ claimId: claim.id, claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
  });
}

export interface ClaimReturnInput {
  claimId: string;
  reason?: string;
  idempotencyKey: string;
}

/**
 * sp-rep-return (D240 e10): a submitted claim with a mistake goes back to draft with a reason, so the
 * claimant fixes and resubmits it; reject stays final. Nothing posted exists yet, so nothing is reversed.
 */
export function returnClaim(ctx: WorkspaceContext, input: ClaimReturnInput): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['expense_claim_return', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_return');
  if (replayed !== undefined) return replayed;
  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined) return err('not_found', { claimId: input.claimId });
  if (claim.status !== 'submitted' || !canTransition('submitted', 'draft')) return err('invalid_transition', { claimId: claim.id, status: claim.status });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_return', () => {
    const now = ctx.clock.now();
    // K6: the return through the one status door (`submitted -> draft`).
    moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'submitted', to: 'draft', set: { total_base_minor: null, submitted_at: null, return_reason: reason, returned_at: now } });
    ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'return', actor: ctx.actor, at: now });
    notify(ctx, claim, 'claimant', `Spesen korrigieren: ${claim.title}`);
    return ok({ claimId: claim.id, claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
  });
}

// --- the posting's standing (critic r1 on D168: books written before the reverse verb) ------------

/**
 * Walk the chain of POSTED mirrors from a claim's approve entry: E, its reversal R1, R1's reversal R2,
 * and so on. Before D168 the raw `reverse_entry` could reverse E (and a later raw call its mirror)
 * while the claim stayed `approved`. An ODD chain means the posting is gone and `last` is the mirror
 * that took it out; an EVEN chain (0 included) means it stands, and `last` is the newest link standing
 * in E's direction. §H-TENANT on every hop; the bound is a guard, the chain is short by construction.
 */
function postingChain(ctx: WorkspaceContext, entryId: string): { links: number; last: string } {
  let last = entryId;
  let links = 0;
  for (let hops = 0; hops < 16; hops += 1) {
    const next = ctx.store.db
      .prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' ORDER BY rowid LIMIT 1")
      .get(ctx.workspaceId, last) as { id: string } | undefined;
    if (next === undefined) break;
    last = next.id;
    links += 1;
  }
  return { links, last };
}

/**
 * D178 E3 (A39 §17.3): the mirror that took a claim's approve posting out, or null when the posting stands
 * (or the claim has none). The bank line's Spesen preview asks this before it offers a claim, with the same
 * chain `reimburseClaim` refuses `claim_posting_reversed` on.
 */
export function claimPostingReversal(ctx: WorkspaceContext, claim: Pick<ClaimRow, 'posted_entry_id'>): string | null {
  if (claim.posted_entry_id === null) return null;
  const chain = postingChain(ctx, claim.posted_entry_id);
  return chain.links % 2 === 1 ? chain.last : null;
}

// --- reimburse (pays via A14) ---------------------------------------------------------------------

export interface ClaimReimburseInput {
  claimId: string;
  bankAccountId?: string;
  confirm?: boolean;
  /** e12 (D240): the employee's contact changed after approval; a person confirms paying the new one. */
  confirmPayeeChange?: boolean;
  /**
   * sp-pay-owner-account (D240 e19): `bank` pays the person out; `owner_account` credits the owner's
   * current account (`spesen.owner_account`) instead, a person only, with a reason. Absent: the setting
   * `spesen.payout_mode` decides (default `bank`).
   */
  payoutMode?: 'bank' | 'owner_account';
  reason?: string;
  /**
   * The Payroll critic (25.11): the day the reimbursement is booked (ISO `YYYY-MM-DD`), e.g. the salary run's
   * pay day. The payment (or the owner-account credit) is dated on it and the period check judges it. Absent:
   * today (unchanged). A bank line's own booking date (`fromBank.date`) still wins.
   */
  paymentDate?: string;
  idempotencyKey: string;
}

/**
 * D178 E3 (A39 §17.3): what a reimbursement paid FROM A BANK LINE states that the public verb does not.
 * Engine-internal (no wire field reaches it: `expense_claim_reimburse` calls with none): the payment is
 * dated the line's booking date (A39 L5, a bank line books on its own date) instead of today, and its
 * source is the bank statement. Everything else (the claim gate, 2260, the payee, A14) is the verb's own.
 */
export interface ClaimReimburseFromBank {
  date: string;
  source: 'camt';
}

export function reimburseClaim(ctx: WorkspaceContext, input: ClaimReimburseInput, fromBank?: ClaimReimburseFromBank): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.paymentDate, 'paymentDate');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['expense_claim_reimburse', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_reimburse');
  if (replayed !== undefined) return replayed;

  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined) return err('not_found', { claimId: input.claimId });
  // Idempotent on the claim: a reimbursed claim replays its stored payment, never pays twice.
  if (claim.status === 'reimbursed') {
    return ok({ claimId: claim.id, paymentId: claim.payment_id, settlementEntryId: claim.settlement_entry_id ?? null, transmitted: false, reason: 'cloud_tier', alreadyReimbursed: true });
  }
  if (claim.status !== 'approved' || !canTransition('approved', 'reimbursed')) {
    return err('invalid_transition', { claimId: claim.id, status: claim.status });
  }
  // Critic r1 on D168: a claim whose approve posting a raw Storno took out (a book written before the
  // owned reverse) carries no 2260 liability any more; paying it would drive 2260 negative.
  if (claim.posted_entry_id !== null) {
    const chain = postingChain(ctx, claim.posted_entry_id);
    if (chain.links % 2 === 1) {
      return err('claim_posting_reversed', {
        claimId: claim.id,
        reversalEntryId: chain.last,
        hint: 'the claim\'s posting was reversed in the journal, so nothing is owed: close the claim with expense_claim_reverse (it adopts the existing reversal) and pay a fresh claim if one is due',
      });
    }
  }
  const employee = employeeRow(ctx, claim.employee_id);
  if (employee === undefined) return err('not_found', { employeeId: claim.employee_id });
  const mode = input.payoutMode ?? getSetting<string>(ctx, 'spesen.payout_mode');
  if (mode !== 'bank' && mode !== 'owner_account') return err('invalid_input', { field: 'payoutMode', value: mode });
  if (mode === 'owner_account') return settleToOwnerAccount(ctx, claim, input, scopedKey);
  const contactErr = requireEmployeeContact(ctx, employee);
  if (contactErr) return contactErr;
  // sp-use-snap-payee (D240, a Fix row, e12): the payee is the contact fixed at approval. A claim approved
  // before the snapshot existed reads its current contact (the only fact it has). A changed contact is paid
  // only when a PERSON confirms it; a rule or the agent never moves a payee.
  const payee = claim.payee_contact_id ?? employee.contact_id;
  if (payee !== employee.contact_id) {
    if (input.confirmPayeeChange !== true || isGovernedSeat(ctx.store, ctx.actor)) {
      return err('payee_changed', { claimId: claim.id, approvedPayeeContactId: payee, currentContactId: employee.contact_id, hint: 'the person\'s contact changed after approval: a person confirms paying the new contact (confirmPayeeChange)' });
    }
  }
  const payeeContactId = employee.contact_id as string;

  if (typeof input.bankAccountId !== 'string' || input.bankAccountId.length === 0) {
    return err('needs_bank_account', { field: 'bankAccountId' });
  }
  // The paying account is a ledger ASSET account (1020 Bankkonto), resolved the A14 way BEFORE the tx
  // so an unusable one is a structured refusal with nothing written.
  const bank = resolveBankAccount(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;

  // The liability A14 must CLEAR is the same one approve credited: the employee-payable account, not
  // 2000 Kreditoren (D95). Resolved BEFORE the tx so a missing/archived account is a structured
  // refusal with nothing written, and passed to A14 as its payable-account override so approve and
  // reimburse settle the SAME account and the employee obligation nets to zero on 2260, never on 2000.
  const payableNo = payableNumber(ctx);
  const employeePayable = readAccountByNumber(ctx, payableNo);
  if (employeePayable === undefined || employeePayable.archived === 1) {
    return err('needs_account', { role: 'employee_payable', number: payableNo, reason: employeePayable === undefined ? 'missing' : 'archived' });
  }

  const totalBase = claim.total_base_minor ?? 0;
  // sp-card-guard: a claim the company card paid in full owes the person nothing, so it is never paid out.
  if (!isPositiveMinor(totalBase)) return err('nothing_to_reimburse', { claimId: claim.id, totalBaseMinor: totalBase, hint: 'every line was paid by the company or belongs to the payroll' });

  // D178 E3: a bank line pays on its own booking date; the public verb pays today.
  const date = fromBank?.date ?? input.paymentDate ?? bookToday(ctx);
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;

  // The pain.001 remittance as an OP4 LOCAL ARTIFACT plan. Transmission to a bank is cloud-tier and
  // owner-gated; the OSS core stops here and never emits a bank-transmittable file.
  const artifact = {
    kind: 'pain001_reimbursement',
    claimId: claim.id,
    employeeId: employee.id,
    creditorContactId: payeeContactId,
    amountMinor: totalBase,
    // sp-pay-currency (D240, a Fix row): the amount is a BASE amount, so it is labelled with the base.
    currency: baseCurrencyOf(ctx),
  };

  // sp-pay-advance (D240, off): an open advance is offset first; the person is paid only the rest.
  const offsetPlan = plannedOffset(ctx, employee.id, totalBase);
  const payMinor = totalBase - offsetPlan;
  artifact.amountMinor = payMinor;

  // P8 draft-gate: without confirm, return the payment plan + artifact plan and STOP.
  if (input.confirm !== true) {
    return ok({ preview: { claimId: claim.id, date, amountMinor: payMinor, totalBaseMinor: totalBase, advanceOffsetMinor: offsetPlan, ...debtPart(offsetPlan, debtToKeepBack(ctx, employee.id)), bankAccountId: input.bankAccountId }, artifact, transmitted: false, reason: 'cloud_tier', confirmed: false });
  }

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_reimburse', () => {
      const offset = offsetAdvances(ctx, claim.id, employee.id, totalBase);
      const amountMinor = totalBase - offset;
      if (offset !== offsetPlan) throw new ClaimAbort(err('invalid_transition', { claimId: claim.id, reason: 'advance_moved' }));
      if (amountMinor === 0) {
        // The advance covered the whole claim: nothing leaves the bank, the claim closes on the offset.
        const at = ctx.clock.now();
        // K6: through the one status door (`approved -> reimbursed`, guarded on `approved` as before).
        const closed = tryMoveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'approved', to: 'reimbursed', set: { advance_offset_minor: offset, payout_mode: 'bank', reimbursed_at: at } });
        if (!closed.moved) throw new ClaimAbort(err('invalid_transition', { claimId: claim.id, reason: 'claim_moved' }));
        ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'reimburse_by_advance', actor: ctx.actor, at });
        return ok({ claimId: claim.id, paymentId: null, advanceOffsetMinor: offset, ...debtPart(offset, keptBackBy(ctx, claim.id)), artifact: null, transmitted: false, reason: 'cloud_tier', confirmed: true, claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
      }
      const paymentKey = `expense-claim-reimburse-${claim.id}-${ctx.ids.next('erk')}`;
      const paid = recordPayment(ctx, {
        direction: 'outgoing',
        date,
        amountMinor,
        bankAccountId: input.bankAccountId as string,
        counterpartyKind: 'supplier',
        counterpartyId: payeeContactId,
        payableAccountId: employeePayable.id,
        ...(fromBank !== undefined ? { source: fromBank.source } : {}),
        intent: PAYMENT_INTENTS.record,
        idempotencyKey: paymentKey,
      });
      if (!paid.ok) throw new ClaimAbort(paid);
      const paymentId = (paid as unknown as { paymentId?: string }).paymentId ?? null;
      const now = ctx.clock.now();
      // K6: through the one status door (`approved -> reimbursed`).
      moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'approved', to: 'reimbursed', set: { payment_id: paymentId, advance_offset_minor: offset > 0 ? offset : null, reimbursed_at: now } });
      ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: payee !== payeeContactId ? 'reimburse_new_payee' : 'reimburse', actor: ctx.actor, at: now });
      return ok({ claimId: claim.id, paymentId, ...(offset > 0 ? { advanceOffsetMinor: offset, ...debtPart(offset, keptBackBy(ctx, claim.id)) } : {}), artifact, transmitted: false, reason: 'cloud_tier', confirmed: true, claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
    }),
  );
}

/** The part of what was kept back that is the person's debt (US-E02.14), named only when there is one. */
function debtPart(offsetMinor: number, debtMinor: number): { debtOffsetMinor?: number } {
  return debtMinor > 0 && offsetMinor > 0 ? { debtOffsetMinor: Math.min(offsetMinor, debtMinor) } : {};
}

/**
 * sp-pay-owner-account (D240 e19, n20): the owner's own claim is not paid out but CREDITED to their current
 * account: one A02 posting Dr 2260 (the payable approve credited) / Cr `spesen.owner_account`, source
 * `expense_claim`, named on the claim as `settlement_entry_id` (so the raw `reverse_entry` refuses it and
 * `expense_claim_reverse` takes both postings back). A PERSON only, never the agent or a rule firing, and
 * always with a reason, kept on the claim and in the audit row. No bank account, no pain.001, no payee.
 */
function settleToOwnerAccount(ctx: WorkspaceContext, claim: ClaimRow, input: ClaimReimburseInput, scopedKey: string): Result {
  if (isGovernedSeat(ctx.store, ctx.actor) || ruleFiringFor(ctx)) {
    return err('owner_account_person_only', { claimId: claim.id, hint: 'a person credits the owner current account; the agent and rules pay out by bank' });
  }
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if (reason === null) return err('needs_reason', { field: 'reason', claimId: claim.id, hint: 'say why this claim is credited to the owner current account' });
  const ownerNo = getSetting<string>(ctx, 'spesen.owner_account').trim();
  if (ownerNo === '') return err('needs_setting', { key: 'spesen.owner_account', hint: 'name the owner current account first' });
  const owner = readAccountByNumber(ctx, ownerNo);
  if (owner === undefined || owner.archived === 1) return err('needs_account', { role: 'owner_account', number: ownerNo, reason: owner === undefined ? 'missing' : 'archived' });
  const payableNo = payableNumber(ctx);
  const payable = readAccountByNumber(ctx, payableNo);
  if (payable === undefined || payable.archived === 1) return err('needs_account', { role: 'employee_payable', number: payableNo, reason: payable === undefined ? 'missing' : 'archived' });
  if (owner.id === payable.id) return err('invalid_input', { field: 'spesen.owner_account', reason: 'same_as_payable' });
  const totalBase = claim.total_base_minor ?? 0;
  if (!isPositiveMinor(totalBase)) return err('nothing_to_reimburse', { claimId: claim.id, totalBaseMinor: totalBase });
  const date = input.paymentDate ?? bookToday(ctx);
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;
  // US-E02.14: what the person owes is kept back here too; a claim it covers in full closes without a posting.
  const kept = Math.min(totalBase, debtToKeepBack(ctx, claim.employee_id));
  const credited = totalBase - kept;
  const legs: LineInput[] = credited === 0 ? [] : [{ account: payable.id, debit: credited }, { account: owner.id, credit: credited }];
  if (input.confirm !== true) {
    return ok({ preview: { claimId: claim.id, date, amountMinor: credited, ...(kept > 0 ? { totalBaseMinor: totalBase, debtOffsetMinor: kept } : {}), payoutMode: 'owner_account', ownerAccountNumber: ownerNo, lines: legs }, transmitted: false, confirmed: false });
  }
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_reimburse', () => {
      // Counted again inside the transaction: a debt settled meanwhile changes what is credited.
      if (keepBackDebts(ctx, claim.id, claim.employee_id, totalBase) !== kept) throw new ClaimAbort(err('debt_changed_meanwhile', { claimId: claim.id, retryable: true }));
      const posted = credited === 0 ? null : postEvent(ctx, 'expense claim settled to owner', {
        date,
        source: EXPENSE_CLAIM_SOURCE,
        description: `Spesen ${claim.title}: Kontokorrent`,
        idempotencyKey: `expense-claim-owner-${claim.id}-${ctx.ids.next('eos')}`,
        lines: legs,
      });
      if (posted !== null && !posted.ok) throw new ClaimAbort(posted);
      const settlementEntryId = posted === null ? null : posted.entryId;
      const now = ctx.clock.now();
      // K6: through the one status door (`approved -> reimbursed`, the owner-account payout).
      const moved = tryMoveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'approved', to: 'reimbursed', set: { settlement_entry_id: settlementEntryId, advance_offset_minor: kept > 0 ? kept : null, payout_mode: 'owner_account', payout_reason: reason, reimbursed_at: now } });
      if (!moved.moved) throw new ClaimAbort(err('invalid_transition', { claimId: claim.id, reason: 'claim_moved' }));
      ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'reimburse_owner_account', actor: ctx.actor, at: now });
      return ok({ claimId: claim.id, settlementEntryId, ...(kept > 0 ? { debtOffsetMinor: kept } : {}), payoutMode: 'owner_account', transmitted: false, confirmed: true, claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
    }),
  );
}

// --- reverse (D168: the owned A02 correction of an approved claim) ---------------------------------

export interface ClaimReverseInput {
  claimId: string;
  /** D204: optional; a given reason rides the mirror's description. */
  reason?: string;
  idempotencyKey: string;
}

/**
 * Reverse an APPROVED claim: post the faithful mirror of its approve entry and close the claim as
 * `reversed`, atomically (D168, 14.10.2026, the D141.3 follow-up).
 *
 * ACCEPTED STATE: `approved` only (posted, not paid; this includes a claim whose reimbursement payment
 * was itself reversed, which `reverse_payment` walks back to `approved`).
 * REFUSALS, each a pre-check that writes nothing:
 *  - `reimbursed` -> `claim_reimbursed`: the employee was paid, so the 2260 liability is already
 *    cleared; reversing the posting alone would leave 2260 in debit and the payment standing. The hint
 *    names `reverse_payment`, which walks the claim back to `approved`, after which this verb runs.
 *  - `reversed` -> `already_reversed` naming the mirror (idempotent on ROWS under a new key; the same
 *    key replays the memo).
 *  - any other state -> `invalid_transition` (D204: a blank reason is no refusal, it is absent);
 *    a locked period on the reversal date -> `period_locked`.
 * THE DATE is today (OR 957a: correct in the open period), the convention `reverse_entry` and
 * `void_vendor_bill` share; the VAT trace and its Leistungsdatum ride the mirror (A02), so the
 * Vorsteuer comes back on the Ziffer it was claimed on. A VAT-filed period is never touched: the mirror
 * lands in the current one.
 * A BOOK WRITTEN BEFORE D168 (critic r1): a raw Storno may already have reversed the posting. The chain
 * of posted mirrors decides. Odd: the posting is gone, so the claim ADOPTS the standing mirror
 * (`adopted: true`, nothing posted). Even and non-empty: the posting stands again, and A02 reverses an
 * entry at most once, so the fresh mirror is posted against the chain's last link (which carries the
 * approve's direction, and whose own owner walk ends at the claim).
 */
export function reverseClaim(ctx: WorkspaceContext, input: ClaimReverseInput): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const posting = ctx.capabilities.assert('post');
  if (!posting.ok) return posting;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const scopedKey = JSON.stringify(['expense_claim_reverse', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_reverse');
  if (replayed !== undefined) return replayed;

  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined) return err('not_found', { claimId: input.claimId });
  if (claim.status === 'reversed') {
    return err('already_reversed', { claimId: claim.id, reversalEntryId: claim.reversal_entry_id });
  }
  const settled = claim.status === 'reimbursed' && (claim.settlement_entry_id ?? null) !== null ? (claim.settlement_entry_id as string) : null;
  // sp-pay-advance: a claim an advance covered in full left no payment to reverse; it walks back like the
  // owner-account one, and its offsets are released so the advance is open again.
  const byAdvance = claim.status === 'reimbursed' && claim.payment_id === null && settled === null && claimHasLiveOffsets(ctx, claim.id);
  if (claim.status === 'reimbursed' && settled === null && !byAdvance) {
    return err('claim_reimbursed', {
      claimId: claim.id,
      paymentId: claim.payment_id,
      hint: 'the employee was already paid: reverse the reimbursement payment first (reverse_payment), then reverse the claim',
    });
  }
  if ((claim.status !== 'approved' && settled === null && !byAdvance) || claim.posted_entry_id === null || !canTransition('approved', 'reversed')) {
    return err('invalid_transition', { claimId: claim.id, status: claim.status });
  }
  const postedEntryId = claim.posted_entry_id;
  // US-E02.14: a debt that came back (in part) is not taken out under what settled it.
  const back = (claim.total_base_minor ?? 0) < 0 ? liveSettlements(ctx, claim.id) : [];
  if (back.length > 0) {
    return err('debt_settled', {
      claimId: claim.id,
      claimIds: back.flatMap((s) => s.claim_id ?? []),
      entryIds: back.flatMap((s) => s.entry_id ?? []),
      hint: 'the person paid this back already: reverse the reimbursement that kept it back, or the entry of the money paid in, then reverse the claim',
    });
  }

  const date = bookToday(ctx);
  // §H-PERIOD: pre-checked BEFORE the tx, a structured refusal with the claim untouched.
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_reverse', () => {
      // sp-pay-owner-account (D240): a claim credited to the owner current account takes its settlement back
      // first (Dr owner account / Cr 2260), then the approve posting, so 2260 and the current account both
      // return to where they stood. One mirror per posting, keyed on the claim.
      let settlementReversalId: string | null = null;
      if (byAdvance) {
        releaseAdvanceOffsets(ctx, claim.id);
        // K6: D95's walk-back through the one status door (`reimbursed -> approved`, a derived move).
        moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'reimbursed', to: 'approved', derived: true });
      }
      if (settled !== null) {
        releaseAdvanceOffsets(ctx, claim.id);
        const back = reverseOwnedEntry(
          ctx,
          { entryId: settled, date, description: `Storno Spesen ${claim.title}: Kontokorrent`, idempotencyKey: JSON.stringify(['expense_claim_settlement_reversal', claim.id]) },
          EXPENSE_CLAIM_REVERSAL_OWNER,
        );
        if (!back.ok) throw new ClaimAbort(back);
        settlementReversalId = back.reversalId;
        // The one walk-back the terminal trigger permits (reimbursed -> approved, as reverse_payment does),
        // then the approve posting is mirrored below and the claim closes as reversed in this same tx.
        moveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'reimbursed', to: 'approved', derived: true });
      }
      const chain = postingChain(ctx, postedEntryId);
      const adopted = chain.links % 2 === 1;
      const reversed = adopted ? ok({ reversalId: chain.last }) : reverseOwnedEntry(
        ctx,
        {
          entryId: chain.last,
          date,
          description: reason === null ? `Storno Spesen ${claim.title}` : `Storno Spesen ${claim.title}: ${reason}`,
          // One mirror per claim, whatever key the caller used: the identity is the claim.
          idempotencyKey: JSON.stringify(['expense_claim_reversal', claim.id]),
        },
        EXPENSE_CLAIM_REVERSAL_OWNER,
      );
      if (!reversed.ok) throw new ClaimAbort(reversed);
      const now = ctx.clock.now();
      // K6: through the one status door (`approved -> reversed`).
      const moved = tryMoveStatus(ctx, { family: 'expense_claim', id: claim.id, from: 'approved', to: 'reversed', set: { reversal_entry_id: reversed.reversalId } });
      if (!moved.moved) throw new ClaimAbort(err('invalid_transition', { claimId: claim.id, reason: 'claim_moved' }));
      ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'reverse', actor: ctx.actor, at: now });
      return ok({
        claimId: claim.id,
        reversalEntryId: reversed.reversalId,
        postedEntryId,
        ...(settlementReversalId !== null ? { settlementReversalEntryId: settlementReversalId } : {}),
        adopted,
        reason,
        claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow),
      });
    }),
  );
}

// --- reads ----------------------------------------------------------------------------------------

export interface ClaimListInput {
  status?: string;
  employeeId?: string;
  /** sp-list-filters (D240): the month (YYYY-MM), a project on any line, and a total range in base minor. */
  period?: string;
  projectId?: string;
  minTotalMinor?: number;
  maxTotalMinor?: number;
  savedViewId?: string;
}

export function listClaims(ctx: WorkspaceContext, input: ClaimListInput): Result {
  // The G00 saved-view seam merges a stored `expense_claim` view's filters under the explicit ones;
  // the self-scoping filter is applied AFTER, so a view can only ever NARROW to the caller's own
  // claims, never widen (spec §5).
  const viewed = applySavedView(ctx, 'expense_claim', {
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const merged = viewed.filter as { status?: string; employeeId?: string };

  const scope = claimScope(ctx, merged.employeeId);
  if (scope === null) return ok({ claims: [], selfScoped: true });
  const { wide, scopedEmployee } = scope;

  const clauses: string[] = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (scopedEmployee !== undefined) {
    clauses.push('employee_id = ?');
    params.push(scopedEmployee);
  }
  if (typeof merged.status === 'string') {
    clauses.push('status = ?');
    params.push(merged.status);
  }
  if (typeof input.period === 'string' && input.period !== '') {
    clauses.push("(period = ? OR (period IS NULL AND EXISTS (SELECT 1 FROM expense_line l WHERE l.workspace_id = expense_claim.workspace_id AND l.claim_id = expense_claim.id AND substr(l.expense_date, 1, 7) = ?)))");
    params.push(input.period, input.period);
  }
  if (typeof input.projectId === 'string' && input.projectId !== '') {
    clauses.push('EXISTS (SELECT 1 FROM expense_line l WHERE l.workspace_id = expense_claim.workspace_id AND l.claim_id = expense_claim.id AND l.project_id = ?)');
    params.push(input.projectId);
  }
  const totalSql = 'COALESCE(total_base_minor, (SELECT COALESCE(SUM(l.amount_base_minor), 0) FROM expense_line l WHERE l.workspace_id = expense_claim.workspace_id AND l.claim_id = expense_claim.id))';
  if (Number.isSafeInteger(input.minTotalMinor)) {
    clauses.push(`${totalSql} >= ?`);
    params.push(input.minTotalMinor);
  }
  if (Number.isSafeInteger(input.maxTotalMinor)) {
    clauses.push(`${totalSql} <= ?`);
    params.push(input.maxTotalMinor);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM expense_claim WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id`)
    .all(...params) as ClaimRow[];
  return ok({ claims: rows.map((r) => claimEcho(ctx, r)), selfScoped: !wide });
}

/**
 * The self-scope `listClaims` and `countClaims` share (spec §3): `hr.manage` or `spesen.approve` reads
 * every employee's claims (narrowed to `employeeId` when named), anyone else only their own. Null means
 * the caller may see no claim at all (no own employee row, or a colleague named).
 */
function claimScope(ctx: WorkspaceContext, employeeId: string | undefined): { wide: boolean; scopedEmployee: string | undefined } | null {
  const wide = widensList(ctx, 'expense_claim');
  if (wide) return { wide, scopedEmployee: employeeId ?? undefined };
  const own = ownEmployeeId(ctx);
  if (own === null) return null;
  if (employeeId !== undefined && employeeId !== own) return null;
  return { wide, scopedEmployee: own };
}

/**
 * D211: how many claims `listClaims({ status })` lists for THIS caller, summed over `statuses`, as one
 * COUNT under the same self-scope and tenant fence (the area figure "open" is `submitted` + `approved`:
 * waiting for a decision or for the money). A caller who may see no claim counts zero, as the list.
 */
export function countClaims(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const scope = claimScope(ctx, undefined);
  if (scope === null) return 0;
  const clauses = ['workspace_id = ?', `status IN (${statuses.map(() => '?').join(', ')})`];
  const params: unknown[] = [ctx.workspaceId, ...statuses];
  if (scope.scopedEmployee !== undefined) {
    clauses.push('employee_id = ?');
    params.push(scope.scopedEmployee);
  }
  const row = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM expense_claim WHERE ${clauses.join(' AND ')}`).get(...params) as { n: number };
  return row.n;
}

export interface ClaimGetInput {
  claimId: string;
}

export function getClaim(ctx: WorkspaceContext, input: ClaimGetInput): Result {
  const guard = requireString(input.claimId, 'claimId');
  if (guard) return guard;
  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined) return err('not_found', { claimId: input.claimId });
  // Self-scope a bare reader to their own claim (spec §3): a non-widened caller reading a
  // colleague's claim id gets `not_found`, never the row.
  if (!widensList(ctx, 'expense_claim')) {
    const own = ownEmployeeId(ctx);
    if (own === null || claim.employee_id !== own) return err('not_found', { claimId: input.claimId });
  }
  return ok({ claim: claimEcho(ctx, claim), history: claimHistory(ctx, claim), warnings: claimWarnings(ctx, claim, readLineRows(ctx, claim.id)) });
}

/** The reason a step carried, from the claim's own columns (the audit row keeps who and when). */
function stepReason(claim: ClaimRow, action: string): string | null {
  if (action === 'reject') return claim.reject_reason;
  if (action === 'return') return claim.return_reason ?? null;
  if (action === 'approve' || action === 'approve_own') return claim.approval_reason ?? null;
  if (action === 'reimburse_owner_account') return claim.payout_reason ?? null;
  return null;
}

/**
 * sp-rep-history (D240): who created, submitted, approved, rejected, returned, paid or reversed the claim, and
 * when, read from the hash-chained audit log (§H-AUDIT). A step repeated (a return and a second submit) shows
 * each time; a reason shows on the latest step of its kind, the one the claim's column holds.
 */
export function claimHistory(ctx: WorkspaceContext, claim: ClaimRow): { action: string; actor: string | null; at: string; reason: string | null }[] {
  const rows = ctx.store.db
    .prepare("SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'expense_claim' AND entity_id = ? ORDER BY at, rowid")
    .all(ctx.workspaceId, claim.id) as { action: string; actor: string | null; at: string }[];
  const lastIndex = new Map<string, number>();
  rows.forEach((r, i) => lastIndex.set(r.action, i));
  return rows.map((r, i) => ({ action: r.action, actor: r.actor, at: r.at, reason: lastIndex.get(r.action) === i ? stepReason(claim, r.action) : null }));
}

// --- warnings (D240 sp-rule-warn: every rule warns on the claim and at approval, none refuses by itself) -

export interface ClaimWarning {
  lineId: string;
  code: string;
  /** `claimed_by_another`: whose claim holds the same expense. */
  otherClaimId?: string;
  otherEmployeeName?: string;
}

/**
 * The same expense on another person's claim: day, amount, currency and merchant agree (`spesen.duplicate_check`). It
 * may be two people who paid the same each, so it only asks. Told to who approves and to nobody else: what a colleague
 * claimed is not the claimant's to know, so the line itself never carries it.
 */
function claimedByAnother(ctx: WorkspaceContext, claim: ClaimRow, lines: LineRow[]): ClaimWarning[] {
  if (!holds(ctx, 'spesen.approve') || getSetting<string>(ctx, 'spesen.duplicate_check') !== 'warn') return [];
  const name = (merchant: string | null | undefined): string => (merchant ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('de-CH');
  const same = ctx.store.db.prepare(
    `SELECT l.merchant AS merchant, c.id AS claimId, e.first_name || ' ' || e.last_name AS person
       FROM expense_line l
       JOIN expense_claim c ON c.id = l.claim_id AND c.workspace_id = l.workspace_id
       JOIN employee e ON e.id = c.employee_id AND e.workspace_id = c.workspace_id
      WHERE l.workspace_id = ? AND c.employee_id <> ? AND c.status NOT IN ('cancelled', 'rejected', 'reversed')
        AND l.expense_date = ? AND l.amount_minor = ? AND l.currency = ?
      ORDER BY l.id`,
  );
  return lines.flatMap((l): ClaimWarning[] => {
    if (name(l.merchant) === '') return [];
    const rows = same.all(ctx.workspaceId, claim.employee_id, l.expense_date, l.amount_minor, l.currency) as { merchant: string | null; claimId: string; person: string }[];
    const hit = rows.find((r) => name(r.merchant) === name(l.merchant));
    return hit === undefined ? [] : [{ lineId: l.id, code: 'claimed_by_another', otherClaimId: hit.claimId, otherEmployeeName: hit.person }];
  });
}

/** The warnings a claim's lines carry, read again at approval so the approver sees them, and the one only an approver sees. */
export function claimWarnings(ctx: WorkspaceContext, claim: ClaimRow, lines: LineRow[]): ClaimWarning[] {
  const out: ClaimWarning[] = [];
  for (const l of lines) for (const code of lineWarnings(ctx, claim, l)) out.push({ lineId: l.id, code });
  out.push(...claimedByAnother(ctx, claim, lines));
  return out;
}

// --- line delete, split, claim duplicate (D240 sp-exp-line-delete, sp-exp-split, sp-exp-duplicate) -----

export interface LineDeleteInput {
  claimId: string;
  lineId: string;
  idempotencyKey: string;
}

/** sp-exp-line-delete: a line of a DRAFT is removed (the storage trigger refuses it once the claim left draft). */
export function deleteLine(ctx: WorkspaceContext, input: LineDeleteInput): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.lineId, 'lineId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['expense_line_delete', input.claimId, input.lineId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_line_delete');
  if (replayed !== undefined) return replayed;
  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined || !mayWriteFor(ctx, claim.employee_id)) return err('not_found', { claimId: input.claimId });
  if (claim.status !== 'draft') return err('invalid_transition', { claimId: claim.id, status: claim.status, reason: 'lines are editable only in draft' });
  const line = ctx.store.db.prepare('SELECT id, receipt_document_id FROM expense_line WHERE workspace_id = ? AND id = ? AND claim_id = ?').get(ctx.workspaceId, input.lineId, claim.id) as { id: string; receipt_document_id: string | null } | undefined;
  if (line === undefined) return err('not_found', { lineId: input.lineId });
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_line_delete', () => {
    const now = ctx.clock.now();
    ctx.store.db.prepare('DELETE FROM expense_line WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, line.id);
    ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'line_delete', actor: ctx.actor, at: now });
    return ok({ claimId: claim.id, lineId: line.id, claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
  });
}

export interface LineSplitInput {
  claimId: string;
  lineId: string;
  /** The part that moves to the new line, in the line's own currency units (minor). */
  splitAmountMinor: number;
  category?: string;
  taxCode?: string | null;
  /** US-E02.14: the new line is the person's own part of a bill the company card paid. */
  private?: boolean;
  idempotencyKey: string;
}

/**
 * sp-exp-split: a line becomes two (a hotel bill with breakfast, a private share). The first keeps the rest,
 * the second takes `splitAmountMinor` and its own category or code; each is re-resolved through
 * `upsertLine`, so the VAT and the FX trio are computed once per line again. Draft only.
 */
export function splitLine(ctx: WorkspaceContext, input: LineSplitInput): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.lineId, 'lineId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined || !mayWriteFor(ctx, claim.employee_id)) return err('not_found', { claimId: input.claimId });
  if (claim.status !== 'draft') return err('invalid_transition', { claimId: claim.id, status: claim.status });
  const l = (ctx.store.db.prepare('SELECT * FROM expense_line WHERE workspace_id = ? AND id = ? AND claim_id = ?').get(ctx.workspaceId, input.lineId, claim.id)) as LineRow | undefined;
  if (l === undefined) return err('not_found', { lineId: input.lineId });
  if (l.quantity_milli !== null && l.quantity_milli !== undefined) return err('invalid_input', { field: 'lineId', reason: 'a km or meal line is changed by its quantity, not split' });
  if (!isPositiveMinor(input.splitAmountMinor) || input.splitAmountMinor >= l.amount_minor) return err('invalid_input', { field: 'splitAmountMinor', maxMinor: l.amount_minor - 1 });
  const scopedKey = JSON.stringify(['expense_line_split', input.claimId, input.lineId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_line_split');
  if (replayed !== undefined) return replayed;
  const base: ClaimLineInput = {
    expenseDate: l.expense_date,
    category: l.category,
    amountMinor: l.amount_minor,
    currency: l.currency,
    ...(l.fx_rate !== null ? { fxRate: l.fx_rate } : {}),
    ...(l.description !== null ? { description: l.description } : {}),
    ...(l.cost_center_id !== null ? { costCenterId: l.cost_center_id } : {}),
    ...(l.project_id !== null ? { projectId: l.project_id } : {}),
    ...(l.merchant ? { merchant: l.merchant } : {}),
    ...(l.own_note ? { ownNote: l.own_note } : {}),
    ...lineSideOf(l),
  };
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_line_split', () => {
      const keep = upsertLine(ctx, {
        claimId: claim.id,
        line: { ...base, lineId: l.id, amountMinor: l.amount_minor - input.splitAmountMinor, taxCode: l.tax_code, ...(l.receipt_document_id !== null ? { receiptDocumentId: l.receipt_document_id } : {}) },
        idempotencyKey: `split-keep-${ctx.ids.next('esk')}`,
      });
      if (!keep.ok) throw new ClaimAbort(keep);
      const moved = upsertLine(ctx, {
        claimId: claim.id,
        line: { ...base, amountMinor: input.splitAmountMinor, category: input.category ?? l.category, ...((input.category ?? l.category) === l.category ? { expenseAccountId: l.expense_account_id } : {}), taxCode: input.taxCode !== undefined ? input.taxCode : input.private === true ? null : l.tax_code, ...(input.private !== undefined ? { private: input.private } : {}), ...(l.receipt_document_id !== null ? { receiptDocumentId: l.receipt_document_id } : {}) },
        idempotencyKey: `split-new-${ctx.ids.next('esn')}`,
      }, l);
      if (!moved.ok) throw new ClaimAbort(moved);
      return ok({ claimId: claim.id, lineIds: [l.id, (moved as unknown as { lineId: string }).lineId], claim: claimEcho(ctx, readClaimRow(ctx, claim.id) as ClaimRow) });
    }),
  );
}

/** Who paid, whether it is billed on, and the invitation: they go with a line that is cut in two or copied. */
function lineSideOf(l: LineRow): Partial<ClaimLineInput> {
  return {
    billable: l.billable === 1,
    ...(l.paid_by === 'company' ? { paidBy: 'company' as const } : {}),
    ...(isPrivatePart(l) ? { private: true } : {}),
    ...(l.merchant_vat_no ? { merchantVatNo: l.merchant_vat_no } : {}),
    ...(l.guests ? { guests: l.guests } : {}),
    ...(l.venue ? { venue: l.venue } : {}),
    ...(l.purpose ? { purpose: l.purpose } : {}),
  };
}

export interface ClaimDuplicateInput {
  claimId: string;
  /** Only these lines (default: all). */
  lineIds?: string[];
  title?: string;
  idempotencyKey: string;
}

/**
 * sp-exp-duplicate and sp-rep-reject-copy: a claim (any status) or some of its lines copied into a NEW draft
 * for the same person. Receipts do not travel (a Beleg books once, N02); every line is re-resolved.
 */
export function duplicateClaim(ctx: WorkspaceContext, input: ClaimDuplicateInput): Result {
  const capable = ctx.capabilities.assert('spesen.submit');
  if (!capable.ok) return capable;
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const claim = readClaimRow(ctx, input.claimId);
  if (claim === undefined || !mayWriteFor(ctx, claim.employee_id)) return err('not_found', { claimId: input.claimId });
  const scopedKey = JSON.stringify(['expense_claim_duplicate', input.claimId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_duplicate');
  if (replayed !== undefined) return replayed;
  const lines = readLineRows(ctx, claim.id).filter((l) => input.lineIds === undefined || input.lineIds.includes(l.id));
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_duplicate', () => {
      const created = createClaim(ctx, { employeeId: claim.employee_id, title: input.title ?? claim.title, ...(claim.period ? { period: claim.period } : {}), idempotencyKey: `dup-claim-${ctx.ids.next('edc')}` });
      if (!created.ok) throw new ClaimAbort(created);
      const newId = (created as unknown as { claimId: string }).claimId;
      lines.forEach((l) => {
        const r = upsertLine(ctx, {
          claimId: newId,
          line: {
            expenseDate: l.expense_date,
            category: l.category,
            amountMinor: l.amount_minor,
            currency: l.currency,
            taxCode: l.tax_code,
            ...(l.fx_rate !== null && l.currency !== baseCurrencyOf(ctx) ? { fxRate: l.fx_rate } : {}),
            ...(l.description !== null ? { description: l.description } : {}),
            ...(l.cost_center_id !== null ? { costCenterId: l.cost_center_id } : {}),
            ...(l.project_id !== null ? { projectId: l.project_id } : {}),
            ...(l.merchant ? { merchant: l.merchant } : {}),
            ...lineSideOf(l),
            // Critic 25.11 P5: a price the person overrode is copied with its reason; any other unit line takes
            // today's category rate, so a duplicate never carries an old rate without a reason.
            ...(l.quantity_milli !== null && l.quantity_milli !== undefined
              ? { quantity: l.quantity_milli / 1000, ...(l.unit_price_reason ? { unitPriceMinor: l.unit_price_minor as number, unitPriceReason: l.unit_price_reason } : {}) }
              : {}),
          },
          idempotencyKey: `dup-line-${ctx.ids.next('edl')}`,
        }, l);
        if (!r.ok) throw new ClaimAbort(r);
      });
      return ok({ claimId: newId, fromClaimId: claim.id, claim: claimEcho(ctx, readClaimRow(ctx, newId) as ClaimRow) });
    }),
  );
}
