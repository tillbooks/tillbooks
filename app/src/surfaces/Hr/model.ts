/**
 * E02 Personal: the row shapes the three tabs read, parsed ONCE from the engine echoes
 * (`src/core/hr/reads.ts` employeeEcho / claimEcho, `expense_category_list`, the D240 additions), so a
 * component never reads a raw `Record<string, unknown>`.
 *
 * Every parser is defensive in the same way: a field the engine has not sent yet (an older build, a
 * verb another agent is still adding) reads as null or the neutral default, never as a crash. Money
 * stays integer minor units; only `formatMoney` turns it into text.
 */
import type { StatusKind } from '../../components/Status';

export const newKey = (): string => crypto.randomUUID();

/**
 * A press of the page head's own tools (the `+` and the download), handed to the list that owns the dialog or the
 * filters. The list acts on it once, mounted or already there, and hands it back as done (`onCommandDone`).
 */
export interface HrCommand {
  kind: 'add' | 'export';
  n: number;
}

/** A VAT rate in basis points as the short label a narrow cell shows: 810 reads «8.1%». */
export function rateShort(rateBp: number): string {
  const pct = rateBp / 100;
  return `${Number.isInteger(pct) ? String(pct) : pct.toFixed(pct * 10 === Math.round(pct * 10) ? 1 : 2)}%`;
}

export interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  employmentPct: number;
  startsOn: string;
  endsOn: string | null;
  archived: boolean;
  ahvNr: string | null;
  ahvRestricted: boolean;
  contactId: string | null;
  contactName: string | null;
  actorRef: string | null;
  approverActor: string | null;
  owedBaseMinor: number | null;
}

export interface Absence {
  id: string;
  employeeId: string;
  kind: string;
  fromDate: string;
  toDate: string | null;
  status: string;
  halfDay: 'am' | 'pm' | null;
  openEnd: boolean;
}

export interface ClaimLine {
  id: string;
  expenseDate: string;
  category: string;
  description: string | null;
  amountMinor: number;
  currency: string;
  amountBaseMinor: number;
  taxCode: string | null;
  receiptDocumentId: string | null;
  projectId: string | null;
  billable: boolean;
  merchant: string | null;
  quantityMilli: number | null;
  unitPriceMinor: number | null;
  ownNote: string | null;
  warnings: string[];
  /** The input VAT the engine reckoned on the line (`taxAmountMinor`), in the book currency; null without a code. */
  taxAmountMinor: number | null;
  /** The rate a foreign receipt was converted at, as the engine stored it; null for a book-currency line. */
  fxRate: number | null;
  costCenterId: string | null;
}

export interface Claim {
  id: string;
  employeeId: string;
  employeeName: string | null;
  title: string;
  number: string | null;
  period: string | null;
  status: string;
  currency: string;
  totalBaseMinor: number | null;
  lineCount: number | null;
  postedEntryId: string | null;
  submittedAt: string | null;
  lines: ClaimLine[];
  /** Why the approver sent the claim back to draft (`expense_claim_return`); null when it never was. */
  returnReason: string | null;
  rejectReason: string | null;
  /** The open advance the engine offset against this claim, in the book currency. */
  advanceOffsetMinor: number | null;
  reversalEntryId: string | null;
}

export interface HistoryRow {
  action: string;
  actor: string | null;
  at: string;
  reason: string | null;
}

export interface Category {
  id: string;
  label: string;
  defaultTaxCode: string | null;
  unit: 'amount' | 'km' | 'meal';
  unitPriceMinor: number | null;
  archived: boolean;
}

export interface Member {
  actorId: string;
  name: string;
}

export interface Option {
  id: string;
  label: string;
  /** A short form for a narrow cell (a VAT code's rate, «8.1%»); the label is its hover. */
  short?: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The list under `key` in a read's body, or null when the body is not that read's shape. */
export function rowsOf(body: unknown, key: string): Record<string, unknown>[] | null {
  if (body === null || typeof body !== 'object') return null;
  const list = (body as Record<string, unknown>)[key];
  return Array.isArray(list) ? (list.filter((r) => r !== null && typeof r === 'object') as Record<string, unknown>[]) : null;
}

export function parseEmployee(r: Record<string, unknown>): Employee {
  return {
    id: str(r.id),
    firstName: str(r.firstName),
    lastName: str(r.lastName),
    employmentPct: typeof r.employmentPct === 'number' ? r.employmentPct : 0,
    startsOn: str(r.startsOn),
    endsOn: strOrNull(r.endsOn),
    archived: r.archived === true,
    ahvNr: strOrNull(r.ahvNr),
    ahvRestricted: r.ahvRestricted === true,
    contactId: strOrNull(r.contactId),
    contactName: strOrNull(r.contactName),
    actorRef: strOrNull(r.actorRef),
    approverActor: strOrNull(r.approverActor),
    owedBaseMinor: numOrNull(r.owedBaseMinor),
  };
}

export function parseAbsence(r: Record<string, unknown>): Absence {
  const toDate = strOrNull(r.toDate);
  return {
    id: str(r.id),
    employeeId: str(r.employeeId),
    kind: str(r.kind) || 'other',
    fromDate: str(r.fromDate),
    toDate,
    status: str(r.status) || 'recorded',
    halfDay: r.halfDay === 'am' || r.halfDay === 'pm' ? r.halfDay : null,
    openEnd: r.openEnd === true || toDate === null,
  };
}

export function parseLine(r: Record<string, unknown>): ClaimLine {
  return {
    id: str(r.id),
    expenseDate: str(r.expenseDate),
    category: str(r.category),
    description: strOrNull(r.description),
    amountMinor: typeof r.amountMinor === 'number' ? r.amountMinor : 0,
    currency: str(r.currency),
    amountBaseMinor: typeof r.amountBaseMinor === 'number' ? r.amountBaseMinor : 0,
    taxCode: strOrNull(r.taxCode),
    receiptDocumentId: strOrNull(r.receiptDocumentId),
    projectId: strOrNull(r.projectId),
    billable: r.billable === true,
    merchant: strOrNull(r.merchant),
    quantityMilli: numOrNull(r.quantityMilli),
    unitPriceMinor: numOrNull(r.unitPriceMinor),
    ownNote: strOrNull(r.ownNote),
    warnings: Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === 'string') : [],
    taxAmountMinor: numOrNull(r.taxAmountMinor),
    fxRate: numOrNull(r.fxRate),
    costCenterId: strOrNull(r.costCenterId),
  };
}

export function parseClaim(r: Record<string, unknown>): Claim {
  const lines = rowsOf(r, 'lines')?.map(parseLine) ?? [];
  return {
    id: str(r.id),
    employeeId: str(r.employeeId),
    employeeName: strOrNull(r.employeeName),
    title: str(r.title),
    number: strOrNull(r.number),
    period: strOrNull(r.period),
    status: str(r.status) || 'draft',
    // sp-pay-currency: the engine labels a claim with the book currency, so this is what the amounts are in.
    currency: str(r.currency),
    totalBaseMinor: numOrNull(r.totalBaseMinor),
    lineCount: numOrNull(r.lineCount) ?? (Array.isArray(r.lines) ? lines.length : null),
    postedEntryId: strOrNull(r.postedEntryId),
    submittedAt: strOrNull(r.submittedAt),
    lines,
    returnReason: strOrNull(r.returnReason),
    rejectReason: strOrNull(r.rejectReason),
    advanceOffsetMinor: numOrNull(r.advanceOffsetMinor),
    reversalEntryId: strOrNull(r.reversalEntryId),
  };
}

export function parseHistory(body: unknown): HistoryRow[] {
  return (rowsOf(body, 'history') ?? []).map((r) => ({
    action: str(r.action),
    actor: strOrNull(r.actor),
    at: str(r.at),
    reason: strOrNull(r.reason),
  }));
}

export function parseCategory(r: Record<string, unknown>): Category {
  return {
    id: str(r.id),
    label: str(r.label) || str(r.id),
    defaultTaxCode: strOrNull(r.defaultTaxCode),
    unit: r.unit === 'km' || r.unit === 'meal' ? r.unit : 'amount',
    unitPriceMinor: numOrNull(r.unitPriceMinor),
    archived: r.archived === true,
  };
}

export function parseMembers(body: unknown): Member[] {
  return (rowsOf(body, 'members') ?? [])
    .filter((m) => typeof m.actorId === 'string' && m.actorId !== '')
    .map((m) => ({
      actorId: m.actorId as string,
      name: strOrNull(m.displayName) ?? strOrNull(m.email) ?? (m.actorId as string),
    }));
}

/**
 * A claim's state as the one `Status` word (K-22): an icon-set glyph beside the word, never a text
 * glyph. A draft has nothing to act on yet, a submitted claim waits, approved and reimbursed are done,
 * rejected is refused, cancelled is out of play, and reversed (D168) is a booking taken back.
 */
export const CLAIM_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  submitted: 'pending',
  approved: 'success',
  reimbursed: 'success',
  rejected: 'danger',
  cancelled: 'inactive',
  reversed: 'inactive',
};

/** The states a claim is still in play in: the «Offen» view of the list (draft, waiting, approved and not paid). */
export const OPEN_CLAIM_STATUSES: readonly string[] = ['draft', 'submitted', 'approved'];

/** A closed claim reads dim in the list: paid, refused, given up or taken back. */
export const CLOSED_CLAIM_STATUSES: readonly string[] = ['reimbursed', 'rejected', 'cancelled', 'reversed'];

export const CLAIM_STATUSES = ['draft', 'submitted', 'approved', 'reimbursed', 'rejected', 'cancelled', 'reversed'] as const;

/** The absence kinds the engine admits (E02 + D240 sp-abs-kinds), in the order the picker offers them. */
export const ABSENCE_KINDS = ['vacation', 'sick', 'accident', 'military_civil_service', 'maternity', 'paternity', 'child_care', 'adoption', 'relative_care', 'training', 'compensation', 'other'] as const;

/** Integer minor units as the text an amount field holds ("12.50"): digits only, never a float. */
export function minorToInput(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

/** A quantity in thousandths ("12.5" km is 12500) as the text a field holds. */
export function milliToInput(milli: number): string {
  const whole = Math.floor(milli / 1000);
  const frac = String(milli % 1000).padStart(3, '0').replace(/0+$/, '');
  return frac === '' ? String(whole) : `${whole}.${frac}`;
}

/** A typed quantity ("12,5", "40") as a number, or null when it is not a positive decimal. */
export function parseQuantity(raw: string): number | null {
  const cleaned = raw.trim().replace(/[\s']/g, '').replace(',', '.');
  if (!/^\d+(?:\.\d{1,3})?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return n > 0 ? n : null;
}

/** The twelve months up to and including the one `today` falls in, newest first, as `YYYY-MM`. */
export function recentMonths(today: string, count = 12): string[] {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const m = month - i;
    const y = year + Math.floor((m - 1) / 12);
    const mm = ((((m - 1) % 12) + 12) % 12) + 1;
    out.push(`${y}-${String(mm).padStart(2, '0')}`);
  }
  return out;
}

/** The amount bands the claim list filters by (sp-list-filters): the engine takes min and max. */
export const AMOUNT_BANDS: Record<string, { min?: number; max?: number }> = {
  upTo100: { max: 10000 },
  from100To500: { min: 10000, max: 50000 },
  over500: { min: 50000 },
};
